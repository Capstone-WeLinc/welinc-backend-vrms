import { ConflictException, Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../shared/prisma.service';
import type { AuthUser } from '../auth/account-check';
import {
  decodeCursor,
  encodeCursor,
  whoName,
} from '../modules/vrms/audit-events';
import {
  LOOKUP_LISTS,
  isLookupList,
} from '../modules/vrms/lookups/lookup-lists';
import { SETTINGS_CATALOG, settingEntry } from './catalog';
import {
  KNOWLEDGE_LOOKUP_ACTIONS,
  KNOWLEDGE_LOOKUP_KEYS,
  knowledgeLookupRow,
} from './knowledge-lookup-changes';
import { parseKeys, type ListChangesQueryDto } from './dto/list-changes.dto';
import type { UpdateSettingsDto } from './dto/update-settings.dto';
import { effectiveValue, planSave } from './settings-rules';

export const STALE_SETTINGS =
  'Settings changed since you loaded them. Reload and try again.';

const CHANGES_PAGE_SIZE = 20;

/** "Vehicle types: 6 wheeler" for a lookup row, from the list's title and the value's name (spec 0016, AC-20). */
function lookupLabel(key: string, before: unknown, after: unknown): string {
  const list = key.replace(/^lookup\./, '');
  const title = isLookupList(list) ? LOOKUP_LISTS[list].title : list;
  const name = (value: unknown) =>
    value && typeof value === 'object' && 'name' in value
      ? String(value.name)
      : null;
  return `${title}: ${name(after) ?? name(before) ?? ''}`.trimEnd();
}

type ChangeRow = {
  kind: 'setting' | 'lookup';
  /** The table: issue category, component and search word rows come from the knowledge log. */
  source: 'setting' | 'lookup' | 'knowledge';
  id: string;
  key: string;
  role: string | null;
  before: unknown;
  after: unknown;
  action: string | null;
  actor_name: string | null;
  actor_email: string | null;
  note: string | null;
  created_at: Date;
  category_name: string | null;
};

/**
 * The settings API (spec 0012, AC-5 to AC-9). It reads and writes the stored rows directly; each
 * replica's cache follows through settings_state.version (SettingsService, AC-4).
 */
@Injectable()
export class SettingsAdminService {
  private readonly logger = new Logger(SettingsAdminService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Every catalog entry with its effective value and its last change (Value sourcing). */
  async view() {
    const [state, rows, latest] = await Promise.all([
      this.prisma.settingsState.findUniqueOrThrow({
        where: { id: 1 },
        select: { version: true },
      }),
      this.prisma.appSetting.findMany({ select: { key: true, value: true } }),
      this.prisma.settingChange.findMany({
        distinct: ['key'],
        orderBy: [{ key: 'asc' }, { createdAt: 'desc' }, { id: 'desc' }],
        select: {
          key: true,
          createdAt: true,
          actorName: true,
          actorEmail: true,
        },
      }),
    ]);
    const stored = new Map(rows.map((r) => [r.key, r.value as unknown]));
    const lastChange = new Map(latest.map((c) => [c.key, c]));

    const settings = SETTINGS_CATALOG.map((entry) => {
      const raw = stored.get(entry.key);
      const { value, valid } = effectiveValue(entry, raw);
      const change = lastChange.get(entry.key);
      return {
        key: entry.key,
        kind: entry.kind,
        group: entry.group,
        label: entry.label,
        description: entry.description,
        type: entry.type,
        unit: entry.type === 'int' ? entry.unit : null,
        min: 'min' in entry ? entry.min : null,
        max: 'max' in entry ? entry.max : null,
        step: entry.type === 'time' ? entry.step : null,
        default: entry.default,
        value,
        isDefault: raw === undefined || !valid,
        hides: entry.kind === 'module' ? entry.hides : [],
        requires:
          entry.kind === 'module' && 'requires' in entry ? entry.requires : [],
        module: 'module' in entry ? entry.module : null,
        updatedAt: change?.createdAt ?? null,
        updatedBy:
          change && (change.actorName || change.actorEmail)
            ? { name: change.actorName, email: change.actorEmail }
            : null,
      };
    });

    return { version: state.version, settings };
  }

  /**
   * All or nothing, under a row lock on the version (AC-5). The order is the spec's: the DTO
   * shape, then the version (409), then the catalog rules (400).
   */
  async update(dto: UpdateSettingsDto, actor: AuthUser) {
    const applied = await this.prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ version: number }[]>`
        SELECT version FROM settings_state WHERE id = 1 FOR UPDATE
      `;
      if (!locked || locked.version !== dto.version) {
        throw new ConflictException({
          statusCode: 409,
          message: STALE_SETTINGS,
          version: locked?.version ?? null,
        });
      }

      // `before` comes from the stored rows read under the lock, never a replica's cache
      const rows = await tx.appSetting.findMany({
        select: { key: true, value: true },
      });
      const plan = planSave(
        dto.changes,
        dto.note,
        new Map(rows.map((r) => [r.key, r.value as unknown])),
      );

      for (const change of plan.changes) {
        if (change.write === 'delete') {
          await tx.appSetting.delete({ where: { key: change.key } });
        } else {
          const value = change.write.value as Prisma.InputJsonValue;
          await tx.appSetting.upsert({
            where: { key: change.key },
            create: { key: change.key, value, updatedByUserId: actor.sub },
            update: { value, updatedByUserId: actor.sub },
          });
        }
      }

      const logged = plan.changes.filter((c) => c.logged);
      if (plan.changes.length === 0) return 0;

      // The actor comes from the token, never the body (Value sourcing)
      if (logged.length > 0) {
        await tx.settingChange.createMany({
          data: logged.map((c) => ({
            key: c.key,
            before: c.before,
            after: c.after,
            action: c.action,
            actorUserId: actor.sub,
            actorName: whoName(actor),
            actorEmail: actor.email.slice(0, 255),
            note: plan.note,
          })),
        });
      }
      await tx.settingsState.update({
        where: { id: 1 },
        data: { version: { increment: 1 } },
      });
      return logged.length;
    });

    if (applied > 0) {
      this.logger.log(`Settings: ${applied} values changed by ${actor.email}`);
    }
    return this.view();
  }
  /**
   * Setting and lookup changes merged, newest first (spec 0012, AC-26). One UNION ALL projects
   * the same columns from the setting and lookup tables and from the knowledge log's issue
   * category, component and search word rows (shown as lookup changes), filters by kind and by keys (AC-31) before the limit and
   * pages on (createdAt, id). Permission changes left with the matrix editor (suite spec 0013,
   * AC-30): their history is in the portal's Permissions view.
   */
  async changes(query: ListChangesQueryDto) {
    const limit = query.limit ?? CHANGES_PAGE_SIZE;
    const kind = query.kind ?? 'all';
    const cursor = query.cursor ? decodeCursor(query.cursor) : null;
    const keys = query.keys === undefined ? null : parseKeys(query.keys);

    const kinds: ('setting' | 'lookup')[] = [];
    if (kind === 'all' || kind === 'setting') kinds.push('setting');
    if (kind === 'all' || kind === 'lookup') kinds.push('lookup');

    const rows = await this.prisma.$queryRaw<ChangeRow[]>`
      SELECT * FROM (
        SELECT 'setting'::text AS kind, 'setting'::text AS source, id, key, NULL::text AS role,
               before, after, action::text AS action, actor_name, actor_email, note, created_at,
               NULL::text AS category_name
        FROM setting_changes
        UNION ALL
        SELECT 'lookup'::text, 'lookup'::text, l.id, 'lookup.' || v.list, NULL::text, l.before,
               l.after, l.action, l.actor_name, l.actor_email, NULL::text, l.created_at, NULL::text
        FROM lookup_value_changes l
        JOIN lookup_values v ON v.id = l.lookup_value_id
        UNION ALL
        SELECT 'lookup'::text, 'knowledge'::text, k.id,
               CASE
                 WHEN k.action LIKE 'CATEGORY%' THEN ${KNOWLEDGE_LOOKUP_KEYS.CATEGORY}
                 WHEN k.action LIKE 'COMPONENT%' THEN ${KNOWLEDGE_LOOKUP_KEYS.COMPONENT}
                 ELSE ${KNOWLEDGE_LOOKUP_KEYS.SYNONYMS}
               END,
               NULL::text, k.changes, NULL::jsonb, k.action::text, k.actor_name, k.actor_email,
               k.note, k.created_at, ic.name::text
        FROM knowledge_entry_changes k
        LEFT JOIN issue_categories ic ON ic.id = k.category_id
        WHERE k.action IN (${Prisma.join([...KNOWLEDGE_LOOKUP_ACTIONS])})
      ) c
      WHERE c.kind IN (${Prisma.join(kinds)})
      ${keys ? Prisma.sql`AND c.key IN (${Prisma.join(keys)})` : Prisma.empty}
      ${
        cursor
          ? Prisma.sql`AND (c.created_at, c.id) < (${cursor.createdAt}, ${cursor.id}::uuid)`
          : Prisma.empty
      }
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT ${limit + 1}
    `;

    const page = rows.slice(0, limit);
    return {
      data: page.map((row) => {
        const base = {
          id: row.id,
          kind: row.kind,
          key: row.key,
          role: row.role,
          roleLabel: null,
          actor:
            row.actor_name || row.actor_email
              ? { name: row.actor_name, email: row.actor_email }
              : null,
          note: row.note,
          createdAt: row.created_at,
        };
        if (row.source === 'knowledge') {
          // Issue categories, components and search words: label, action, sides and each field
          const shaped = knowledgeLookupRow({
            key: row.key,
            action: row.action ?? '',
            changes: row.before,
            categoryName: row.category_name,
          });
          return { ...base, ...shaped };
        }
        return {
          ...base,
          // The label from the catalog the key belongs to, else the raw key (Value sourcing)
          label:
            row.kind === 'lookup'
              ? lookupLabel(row.key, row.before, row.after)
              : (settingEntry(row.key)?.label ?? row.key),
          before: row.before,
          after: row.after,
          action: row.action,
          changes: null,
        };
      }),
      nextCursor:
        rows.length > limit
          ? encodeCursor({
              createdAt: page[page.length - 1].created_at,
              id: page[page.length - 1].id,
            })
          : null,
    };
  }
}
