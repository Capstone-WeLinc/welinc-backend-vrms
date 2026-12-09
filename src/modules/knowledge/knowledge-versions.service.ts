import { KnowledgeEntryEvents } from './knowledge-entry-events';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'crypto';
import { KnowledgeEntryStatus, Prisma, RepairStatus } from '@prisma/client';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { limitedTicketRows } from '../vrms/ticket-access';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';
import { NotificationsService } from '../notifications/notifications.service';
import { readChanges } from '../vrms/audit-events';
import {
  PublishEntryDto,
  RestoreVersionDto,
  SaveDraftDto,
} from './dto/versions.dto';
import {
  assertPublishes,
  JwtUser,
  publishesKnowledge,
  seesPartCosts,
} from './knowledge-actor';
import {
  changeRows,
  ChangeAction,
  diffFields,
  duplicateConflict,
  EntrySnapshot,
  isUniqueViolation,
  nameKey,
  notFound,
  staleConflict,
} from './knowledge-changes';
import {
  checkContent,
  CONTENT_INCLUDE,
  contentFromDto,
  contentFromEntry,
  EntryContent,
  snapshotOf,
} from './knowledge-content';
import { describeContent } from './knowledge-describe';
import { diffContent } from './knowledge-diff';
import { publishContent } from './knowledge-publish';

export const STALE_DRAFT =
  'Someone else changed this guide. Reload to see their changes.';

type Tx = Prisma.TransactionClient;

const json = <T>(value: Prisma.JsonValue) => value as unknown as T;

/** Field changes between two contents, as the change log writes them. */
function fieldChanges(before: EntrySnapshot | null, after: EntrySnapshot) {
  const empty = Object.fromEntries(
    Object.keys(after).map((k) => [k, null]),
  ) as unknown as EntrySnapshot;
  return diffFields(before ?? empty, after);
}

@Injectable()
export class KnowledgeVersionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly events?: KnowledgeEntryEvents,
  ) {}

  private async load(db: Tx, id: string) {
    const entry = await db.knowledgeEntry.findUnique({
      where: { id },
      include: { ...CONTENT_INCLUDE, draft: true, category: true },
    });
    if (!entry) throw notFound('guide');
    return entry;
  }

  private async assertNameFree(db: Tx, name: string, exceptId: string) {
    const clash = await db.knowledgeEntry.findUnique({
      where: { nameKey: nameKey(name) },
      select: { id: true },
    });
    if (clash && clash.id !== exceptId) {
      throw duplicateConflict(`A guide named '${name}' already exists.`);
    }
  }

  /** GET entries/:id/draft: what the editor opens. */
  async draft(id: string, ability: AppAbility) {
    const entry = await this.load(this.prisma, id);
    if (!entry.draft) throw new NotFoundException('This guide has no draft.');
    return this.draftView(this.prisma, entry.draft, ability);
  }

  private async draftView(
    db: Tx,
    draft: {
      entryId: string;
      baseVersion: number;
      content: Prisma.JsonValue;
      highlightStep: number | null;
      authorId: string | null;
      updatedByName: string | null;
      updatedByEmail: string;
      updatedAt: Date;
    },
    ability: AppAbility,
  ) {
    return {
      entryId: draft.entryId,
      baseVersion: draft.baseVersion,
      highlightStep: draft.highlightStep,
      authorId: draft.authorId,
      updatedByName: draft.updatedByName,
      updatedByEmail: draft.updatedByEmail,
      updatedAt: draft.updatedAt,
      content: await describeContent(db, json<EntryContent>(draft.content), {
        costs: seesPartCosts(ability),
        retiredPins: true,
      }),
    };
  }

  /** PUT entries/:id/draft (AC-25): the one draft of a published guide's next version. */
  async saveDraft(
    id: string,
    dto: SaveDraftDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    const saved = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM knowledge_entries WHERE id = ${id}::uuid FOR UPDATE`;
      const entry = await this.load(tx, id);
      if (entry.version === null) {
        throw new ConflictException(
          'This guide was never published. Save it directly.',
        );
      }
      const { draft } = entry;
      const loaded = draft?.updatedAt.toISOString() ?? null;
      const sent = dto.lastUpdatedAt
        ? new Date(dto.lastUpdatedAt).toISOString()
        : null;
      if (dto.baseVersion !== entry.version || loaded !== sent) {
        throw staleConflict(STALE_DRAFT);
      }
      const live = contentFromEntry(entry);
      const content = contentFromDto(
        dto,
        draft ? json<EntryContent>(draft.content) : live,
      );
      await this.assertNameFree(tx, content.name, id);
      await checkContent(tx, content, live);
      const data = {
        content,
        baseVersion: entry.version,
        highlightStep: null,
        updatedByName: user.name || null,
        updatedByEmail: user.email,
      };
      return tx.knowledgeEntryDraft.upsert({
        where: { entryId: id },
        create: { entryId: id, authorId: user.sub, ...data },
        update: data,
      });
    });
    return this.draftView(this.prisma, saved, ability);
  }

  /** DELETE entries/:id/draft: a publisher, or whoever started it. */
  async discardDraft(id: string, user: JwtUser, ability: AppAbility) {
    const draft = await this.prisma.knowledgeEntryDraft.findUnique({
      where: { entryId: id },
    });
    if (!draft) throw new NotFoundException('This guide has no draft.');
    if (!publishesKnowledge(ability) && draft.authorId !== user.sub) {
      throw new ForbiddenException("You can't discard someone else's draft.");
    }
    await this.prisma.knowledgeEntryDraft.deleteMany({
      where: { entryId: id },
    });
  }

  /** POST entries/:id/publish (AC-26): the draft, or a never published guide's own content. */
  async publish(
    id: string,
    dto: PublishEntryDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    assertPublishes(ability);
    return this.run(id, async (tx) => {
      const entry = await this.load(tx, id);
      const first = entry.version === null;
      if (!first && !entry.draft) {
        throw new BadRequestException('There is no draft to publish.');
      }
      const lock = first ? entry.updatedAt : entry.draft!.updatedAt;
      if (
        lock.toISOString() !== new Date(dto.lastUpdatedAt).toISOString() ||
        (!first && entry.draft!.baseVersion !== entry.version)
      ) {
        throw staleConflict(STALE_DRAFT);
      }
      const live = contentFromEntry(entry);
      const content = first ? live : json<EntryContent>(entry.draft!.content);
      return this.apply(tx, entry, content, {
        action: 'ENTRY_PUBLISHED',
        note: dto.note ?? null,
        fixesFlagIds: dto.fixesFlagIds ?? [],
        // A never published guide becomes Active; an Inactive one stays Inactive
        status:
          entry.status === KnowledgeEntryStatus.DRAFT
            ? KnowledgeEntryStatus.ACTIVE
            : entry.status,
        user,
      });
    });
  }

  /** POST entries/:id/restore (AC-18): a new version copying an old one. */
  async restore(
    id: string,
    dto: RestoreVersionDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    assertPublishes(ability);
    return this.run(id, async (tx) => {
      const entry = await this.load(tx, id);
      if (entry.draft) {
        throw new ConflictException({
          statusCode: 409,
          code: 'DRAFT_EXISTS',
          message: 'Discard the draft first.',
        });
      }
      const version = await tx.knowledgeEntryVersion.findUnique({
        where: { entryId_number: { entryId: id, number: dto.number } },
      });
      if (!version) throw notFound('version');
      const old = json<EntryContent>(version.content);
      // A line deleted since then comes back with a new id (AC-22)
      const lines = new Set(entry.parts.map((p) => p.id));
      const content: EntryContent = {
        ...old,
        parts: old.parts.map((p) =>
          lines.has(p.id) ? p : { ...p, id: randomUUID() },
        ),
      };
      return this.apply(tx, entry, content, {
        action: 'ENTRY_RESTORED',
        note: dto.note,
        fixesFlagIds: [],
        status: entry.status,
        user,
      });
    });
  }

  /** One transaction under the entry's row lock; a name race reads as the 409 it is. */
  private async run<T>(id: string, work: (tx: Tx) => Promise<T>) {
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM knowledge_entries WHERE id = ${id}::uuid FOR UPDATE`;
          return work(tx);
        },
        { timeout: 20_000 },
      );
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw duplicateConflict('A guide with this name already exists.');
      }
      throw err;
    }
  }

  private async apply(
    tx: Tx,
    entry: Awaited<ReturnType<KnowledgeVersionsService['load']>>,
    content: EntryContent,
    how: {
      action: ChangeAction;
      note: string | null;
      fixesFlagIds: string[];
      status: KnowledgeEntryStatus;
      user: JwtUser;
    },
  ) {
    const live = contentFromEntry(entry);
    await this.assertNameFree(tx, content.name, entry.id);
    // Publishing re-validates: only retired pins are carried over (AC-26, AC-43)
    const names = await checkContent(tx, content, {
      vehicleIds: content.vehicleIds,
    });
    const before =
      entry.version === null
        ? null
        : snapshotOf(live, await this.namesOf(this.prisma, live));

    const result = await publishContent(tx, this.notifications, {
      entryId: entry.id,
      content,
      currentVersion: entry.version,
      note: how.note,
      fixesFlagIds: how.fixesFlagIds,
      reviewMonths: this.settings.get('knowledge.review_months'),
      user: how.user,
    });
    if (how.status !== entry.status) {
      await tx.knowledgeEntry.update({
        where: { id: entry.id },
        data: { status: how.status },
      });
    }
    await tx.knowledgeEntryChange.createMany({
      data: changeRows(how.user, how.action, { entryId: entry.id }, [
        {
          field: 'version',
          before: entry.version === null ? null : String(entry.version),
          after: String(result.version),
        },
        ...(how.status !== entry.status
          ? [{ field: 'status', before: entry.status, after: how.status }]
          : []),
        ...(before ? fieldChanges(before, snapshotOf(content, names)) : []),
      ]),
    });
    await this.events?.changed(entry.id, tx);
    return { id: entry.id, ...result };
  }

  private async namesOf(db: Tx, content: EntryContent) {
    const view = await describeContent(db, content, {
      costs: false,
      retiredPins: true,
    });
    return {
      categoryName: view.category?.name ?? '',
      componentName: view.component?.name ?? null,
      plates: view.appliesTo.trucks.map((t) => t.plate),
    };
  }

  /** GET entries/:id/versions (AC-18). */
  async versions(id: string, ability: AppAbility) {
    // Spec 0046, AC-24: a limited caller's older tickets are the ones they may read
    const readable = limitedTicketRows(ability) ?? { id: { in: [] } };
    const entry = await this.prisma.knowledgeEntry.findUnique({
      where: { id },
      select: { version: true },
    });
    if (!entry) throw notFound('guide');
    const [versions, changes, older] = await Promise.all([
      this.prisma.knowledgeEntryVersion.findMany({
        where: { entryId: id },
        orderBy: { number: 'desc' },
        select: {
          number: true,
          note: true,
          publishedByName: true,
          publishedByEmail: true,
          publishedAt: true,
        },
      }),
      this.prisma.knowledgeEntryChange.findMany({
        where: {
          entryId: id,
          action: { in: ['ENTRY_STATUS', 'ENTRY_PUBLISHED', 'ENTRY_REVIEWED'] },
        },
        orderBy: { createdAt: 'desc' },
        take: 100,
      }),
      this.prisma.repairIssue.findMany({
        where: {
          knowledgeEntryId: id,
          knowledgeVersion: { lt: entry.version ?? 0 },
          repairTicket: {
            AND: [
              readable,
              {
                repairStatus: {
                  notIn: [RepairStatus.CLOSED, RepairStatus.CANCELLED],
                },
              },
            ],
          },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          knowledgeVersion: true,
          repairTicket: {
            select: { id: true, repairNumber: true, repairStatus: true },
          },
        },
      }),
    ]);
    return {
      current: entry.version,
      versions: versions.map((v) => ({
        ...v,
        current: v.number === entry.version,
      })),
      statusChanges: changes.flatMap((c) => {
        const status = readChanges(c.changes).find((f) => f.field === 'status');
        const reviewed = c.action === 'ENTRY_REVIEWED';
        if (!status && !reviewed) return [];
        return [
          {
            id: c.id,
            from: status?.before ?? null,
            to: reviewed ? 'REVIEWED' : (status?.after ?? null),
            actorName: c.actorName,
            actorEmail: c.actorEmail,
            createdAt: c.createdAt,
          },
        ];
      }),
      olderTickets: older.map((i) => ({
        issueId: i.id,
        ticketId: i.repairTicket.id,
        repairNumber: i.repairTicket.repairNumber,
        status: i.repairTicket.repairStatus,
        version: i.knowledgeVersion,
      })),
    };
  }

  /** GET entries/:id/versions/:number, with the diff against the live guide when asked. */
  async version(
    id: string,
    number: number,
    compare: boolean,
    ability: AppAbility,
  ) {
    const row = await this.prisma.knowledgeEntryVersion.findUnique({
      where: { entryId_number: { entryId: id, number } },
    });
    if (!row) throw notFound('version');
    const options = { costs: seesPartCosts(ability), retiredPins: true };
    const old = json<EntryContent>(row.content);
    const base = {
      number: row.number,
      note: row.note,
      publishedByName: row.publishedByName,
      publishedByEmail: row.publishedByEmail,
      publishedAt: row.publishedAt,
      content: await describeContent(this.prisma, old, options),
    };
    if (!compare) return base;

    const live = contentFromEntry(await this.load(this.prisma, id));
    const before = snapshotOf(old, await this.namesOf(this.prisma, old));
    const after = snapshotOf(live, await this.namesOf(this.prisma, live));
    return {
      ...base,
      diff: {
        fields: diffFields(before, after).filter(
          (f) => f.field !== 'steps' && f.field !== 'parts',
        ),
        ...diffContent(old, live),
      },
    };
  }
}
