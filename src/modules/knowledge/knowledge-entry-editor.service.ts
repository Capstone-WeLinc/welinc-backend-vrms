import { KnowledgeEntryEvents } from './knowledge-entry-events';
import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import {
  KnowledgeEntryStatus,
  Prisma,
  RepairStatus,
  SuggestionStatus,
} from '@prisma/client';
import { NO_REVIEW } from '../vrms/issue-reviews';
import { PrismaService } from '../../shared/prisma.service';
import { CreateEntryDto } from './dto/create-entry.dto';
import { UpdateEntryDto } from './dto/entry-fields.dto';
import { UpdateEntryStatusDto } from './dto/update-entry-status.dto';
import type { AppAbility } from '../../auth/permissions/ability.factory';
import { assertPublishes, JwtUser } from './knowledge-actor';
import { matchRepeat } from './repeat-matcher';
import { offersOnLink } from './knowledge-offers';
import { SettingsService } from '../../settings/settings.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  checkContent,
  CONTENT_INCLUDE,
  contentFromDto,
  contentFromEntry,
  entryColumns,
  refreshSearch,
  snapshotOf,
  writeChildren,
} from './knowledge-content';
import { publishContent } from './knowledge-publish';
import {
  changeRows,
  diffFields,
  duplicateConflict,
  isUniqueViolation,
  loadedAt,
  nameKey,
  notFound,
  staleConflict,
} from './knowledge-changes';
import { KnowledgeEntriesService } from './knowledge-entries.service';
import {
  auditData,
  knowledgeLinkEvent,
  readChanges,
} from '../vrms/audit-events';
import { LINKABLE_STATUSES } from '../vrms/ticket-knowledge';

const STALE_ENTRY =
  'Someone else changed this guide. Reload to see their changes.';
const CHANGE_LOG_LIMIT = 200;

/** Spec 0007, State transitions. Any other move is 400. */
const ALLOWED_MOVES: Record<KnowledgeEntryStatus, KnowledgeEntryStatus[]> = {
  DRAFT: [KnowledgeEntryStatus.ACTIVE, KnowledgeEntryStatus.INACTIVE],
  ACTIVE: [KnowledgeEntryStatus.INACTIVE],
  INACTIVE: [KnowledgeEntryStatus.ACTIVE],
};

const positioned = <K extends string>(items: string[], key: K) =>
  items.map((value, index) => ({ position: index + 1, [key]: value })) as ({
    position: number;
  } & Record<K, string>)[];

@Injectable()
export class KnowledgeEntryEditorService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly entries: KnowledgeEntriesService,
    private readonly settings: SettingsService,
    private readonly notifications: NotificationsService,
    private readonly events?: KnowledgeEntryEvents,
  ) {}

  /** POST /vrms/knowledge/entries (AC-17 to AC-19). Publishing writes version 1. */
  async create(dto: CreateEntryDto, user: JwtUser, ability: AppAbility) {
    const publish = dto.publish ?? dto.status === 'ACTIVE';
    if (publish) assertPublishes(ability);
    const content = contentFromDto(dto, null);
    await checkContent(this.prisma, content, null);
    await this.assertNameFree(dto.name);

    let id: string;
    let linked = 0;
    let skipped = 0;
    try {
      id = await this.prisma.$transaction(async (tx) => {
        const status = publish
          ? KnowledgeEntryStatus.ACTIVE
          : KnowledgeEntryStatus.DRAFT;
        const entry = await tx.knowledgeEntry.create({
          data: {
            ...entryColumns(content),
            status,
            createdByEmail: user.email,
            updatedByEmail: user.email,
          },
        });
        if (publish) {
          await publishContent(tx, this.notifications, {
            entryId: entry.id,
            content,
            currentVersion: null,
            note: 'First version',
            fixesFlagIds: [],
            reviewMonths: this.settings.get('knowledge.review_months'),
            user,
          });
        } else {
          await writeChildren(tx, entry.id, content);
          await refreshSearch(tx, [entry.id]);
        }
        await tx.knowledgeEntryChange.createMany({
          data: changeRows(user, 'ENTRY_CREATED', { entryId: entry.id }, [
            { field: 'status', before: null, after: status },
          ]),
        });
        ({ linked, skipped } = await this.linkGroup(
          tx,
          { ...entry, version: publish ? 1 : null },
          dto,
          user,
        ));
        if (dto.suggestionId) {
          await tx.knowledgeSuggestion.updateMany({
            where: { id: dto.suggestionId, status: SuggestionStatus.OPEN },
            data: {
              status: SuggestionStatus.ACCEPTED,
              resolvedByEmail: user.email,
              resolvedAt: new Date(),
            },
          });
        }
        return entry.id;
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw this.duplicate(dto.name);
      throw err;
    }

    return {
      entry: await this.entries.findOne(id, ability),
      linked,
      skipped,
    };
  }

  /**
   * Spec 0023: takes the issue's row lock, the one a checklist save takes first, then says whether
   * it has no steps. An issue with its own checklist keeps it; only an empty one gets the entry's.
   */
  private async hasNoSteps(tx: Prisma.TransactionClient, issueId: string) {
    await tx.$queryRaw`SELECT id FROM repair_issues WHERE id = ${issueId}::uuid FOR UPDATE`;
    const count = await tx.repairIssueStep.count({
      where: { repairIssueId: issueId },
    });
    return count === 0;
  }

  /**
   * AC-33: links every still eligible issue of a suggestion group to the new entry. An issue already
   * linked, dismissed or on a cancelled ticket is skipped. Steps are copied only to Pending or In
   * progress tickets, and no ticket's updatedAt moves. Linking here records history, so it happens
   * for a draft too; only the picker and the ticket link are limited to Active entries.
   */
  private async linkGroup(
    tx: Prisma.TransactionClient,
    entry: {
      id: string;
      name: string;
      categoryId: string;
      version?: number | null;
    },
    dto: CreateEntryDto,
    user: JwtUser,
  ) {
    const ids = [...new Set(dto.linkIssueIds ?? [])];
    if (ids.length === 0) return { linked: 0, skipped: 0 };
    const issues = await tx.repairIssue.findMany({
      where: { id: { in: ids } },
      include: { repairTicket: { select: { repairStatus: true } } },
    });
    const eligible = issues.filter(
      (i) =>
        !i.knowledgeEntryId &&
        !i.suggestionDismissedAt &&
        i.repairTicket.repairStatus !== RepairStatus.CANCELLED,
    );
    for (const issue of eligible) {
      const copies =
        LINKABLE_STATUSES.includes(issue.repairTicket.repairStatus) &&
        dto.steps.length > 0 &&
        (await this.hasNoSteps(tx, issue.id));
      await tx.repairIssue.update({
        where: { id: issue.id },
        data: {
          knowledgeEntryId: entry.id,
          // Spec 0044: the version the copy came from
          ...(copies && entry.version
            ? { knowledgeVersion: entry.version }
            : {}),
          categoryId: issue.categoryId ?? entry.categoryId,
          // Spec 0035 child 0002: a newly linked fix is checked again
          ...NO_REVIEW,
          // Spec 0023, AC-14: the checklist lock moves with the copy, so an open Edit steps
          // dialog on this issue gets 409
          ...(copies
            ? {
                checklistVersion: { increment: 1 },
                steps: { create: positioned(dto.steps, 'text') },
              }
            : {}),
        },
      });
    }
    // Spec 0044 AC-49: a link change re-checks the repeat link, closed tickets included
    for (const issue of eligible) {
      await offersOnLink(tx, issue.id, entry.id, null);
      await matchRepeat(
        tx,
        issue.id,
        this.settings.get('tickets.repeat_repair_days'),
        'link',
      );
    }
    // A person's audited action, so each linked ticket's lastActivityAt moves with it (spec 0010, AC-10)
    const now = new Date();
    await tx.auditLog.createMany({
      data: eligible.map((issue) => ({
        repairTicketId: issue.repairTicketId,
        ...auditData(user, knowledgeLinkEvent(issue.id, null, entry.name), now),
      })),
    });
    await tx.repairTicket.updateMany({
      where: {
        id: { in: [...new Set(eligible.map((i) => i.repairTicketId))] },
      },
      data: { lastActivityAt: now },
    });
    return { linked: eligible.length, skipped: ids.length - eligible.length };
  }

  /**
   * PATCH /vrms/knowledge/entries/:id: edits a never published guide in place. A published one is
   * edited through its draft (spec 0044, AC-25).
   */
  async update(
    id: string,
    dto: UpdateEntryDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    const existing = await this.prisma.knowledgeEntry.findUnique({
      where: { id },
      include: { ...CONTENT_INCLUDE, category: true, component: true },
    });
    if (!existing) throw notFound('guide');
    if (existing.version !== null) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'PUBLISHED',
        message: 'This guide is published. Edit its draft.',
      });
    }

    const held = contentFromEntry(existing);
    const content = contentFromDto(dto, held);
    const names = await checkContent(this.prisma, content, held);
    await this.assertNameFree(dto.name, id);

    const heldTrucks = held.vehicleIds.length
      ? await this.prisma.vehicle.findMany({
          where: { id: { in: held.vehicleIds } },
          select: { plateNumber: true },
        })
      : [];
    const changes = diffFields(
      snapshotOf(held, {
        categoryName: existing.category.name,
        componentName: existing.component?.name ?? null,
        plates: heldTrucks.map((v) => v.plateNumber).sort(),
      }),
      snapshotOf(content, names),
    );

    try {
      await this.prisma.$transaction(async (tx) => {
        const { count } = await tx.knowledgeEntry.updateMany({
          where: { id, updatedAt: loadedAt(dto.lastUpdatedAt), version: null },
          data: { ...entryColumns(content), updatedByEmail: user.email },
        });
        if (count === 0) throw staleConflict(STALE_ENTRY);
        await writeChildren(tx, id, content);
        await refreshSearch(tx, [id]);
        await tx.knowledgeEntryChange.createMany({
          data: changeRows(user, 'ENTRY_UPDATED', { entryId: id }, changes),
        });
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw this.duplicate(dto.name);
      throw err;
    }

    return this.entries.findOne(id, ability);
  }

  /** PATCH /vrms/knowledge/entries/:id/status: Publish, Deactivate, Reactivate (AC-16). */
  async setStatus(
    id: string,
    dto: UpdateEntryStatusDto,
    user: JwtUser,
    ability: AppAbility,
  ) {
    assertPublishes(ability);
    const existing = await this.prisma.knowledgeEntry.findUnique({
      where: { id },
      include: { ...CONTENT_INCLUDE, category: true },
    });
    if (!existing) throw notFound('guide');
    if (!ALLOWED_MOVES[existing.status].includes(dto.status)) {
      throw new BadRequestException(
        `A guide can't move from ${existing.status.toLowerCase()} to ${dto.status.toLowerCase()}.`,
      );
    }
    // Keeps the invariant that an inactive category holds no Active or Draft entry.
    if (
      dto.status === KnowledgeEntryStatus.ACTIVE &&
      !existing.category.isActive
    ) {
      throw new BadRequestException(
        `Its category ${existing.category.name} is inactive. Reactivate the category or move the entry first.`,
      );
    }

    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.knowledgeEntry.updateMany({
        where: { id, updatedAt: loadedAt(dto.lastUpdatedAt) },
        data: { status: dto.status, updatedByEmail: user.email },
      });
      if (count === 0) throw staleConflict(STALE_ENTRY);
      // Spec 0044: the first move to Active is the first publish
      if (
        dto.status === KnowledgeEntryStatus.ACTIVE &&
        existing.version === null
      ) {
        const content = contentFromEntry(existing);
        await checkContent(tx, content, { vehicleIds: content.vehicleIds });
        await publishContent(tx, this.notifications, {
          entryId: id,
          content,
          currentVersion: null,
          note: 'First version',
          fixesFlagIds: [],
          reviewMonths: this.settings.get('knowledge.review_months'),
          user,
        });
      }
      await tx.knowledgeEntryChange.createMany({
        data: changeRows(user, 'ENTRY_STATUS', { entryId: id }, [
          {
            field: 'status',
            before: existing.status,
            after: dto.status,
          },
        ]),
      });
      await this.events?.changed(id, tx);
    });

    return this.entries.findOne(id, ability);
  }

  /** GET /vrms/knowledge/entries/:id/changes, newest first (AC-16). */
  async changes(id: string) {
    const exists = await this.prisma.knowledgeEntry.count({ where: { id } });
    if (!exists) throw notFound('entry');
    const rows = await this.prisma.knowledgeEntryChange.findMany({
      where: { entryId: id },
      orderBy: { createdAt: 'desc' },
      take: CHANGE_LOG_LIMIT,
      select: {
        id: true,
        actorUserId: true,
        actorName: true,
        actorEmail: true,
        actorRole: true,
        action: true,
        changes: true,
        note: true,
        createdAt: true,
      },
    });
    return rows.map((row) => ({ ...row, changes: readChanges(row.changes) }));
  }

  private async assertNameFree(name: string, exceptId?: string) {
    const clash = await this.prisma.knowledgeEntry.findUnique({
      where: { nameKey: nameKey(name) },
      select: { id: true },
    });
    if (clash && clash.id !== exceptId) throw this.duplicate(name);
  }

  private duplicate(name: string) {
    return duplicateConflict(`A guide named '${name}' already exists.`);
  }
}
