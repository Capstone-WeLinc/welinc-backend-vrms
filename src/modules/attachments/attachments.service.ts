import { createHash, randomUUID } from 'crypto';
import { Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { accessibleBy } from '@casl/prisma';
import {
  Attachment,
  AttachmentKind,
  OutsourcedJobState,
  Prisma,
  RepairStatus,
} from '@prisma/client';
import type { AuthUser } from '../../auth/account-check';
import {
  AppAbility,
  canViewCosts,
} from '../../auth/permissions/ability.factory';
import { PrismaService } from '../../shared/prisma.service';
import { SettingsService } from '../../settings/settings.service';
import {
  attachmentAddedEvent,
  attachmentMovedEvent,
  attachmentRemovedEvent,
  auditData,
  type AuditEventData,
  lastReturnAt,
  REJECTION_SCAN_ROWS,
  type RowActor,
  whoName,
} from '../vrms/audit-events';
import { workStarted } from '../vrms/apply-status-move';
import { atGarage, readableTickets } from '../vrms/ticket-access';
import { editNote } from '../vrms/ticket-edits';
import { isFinished, STATUS_LABELS } from '../vrms/ticket-statuses';
import {
  type AddAction,
  DOCUMENT_KINDS,
  isPhotoKind,
  KIND_RULES,
  PHOTO_KINDS,
  PHOTO_RULE,
  photoKindFor,
  photoKindForGroup,
  type JobFileRights,
  visibleAttachmentWhere,
  visibleKinds,
} from './attachment-kinds';
import {
  attachmentNotFound,
  beforePhotoProtected,
  groupNotForDocuments,
  notAPhotoMove,
  photoAlreadyThere,
  fileTooLarge,
  fileEncrypted,
  fileStays,
  fileTypeNotAllowed,
  fileUnreadable,
  pdfTooManyPages,
  pdfUnreadable,
  forbiddenKind,
  jobNotTakingReceipts,
  jobReceiptKept,
  jobReceiptOnly,
  issueNotOnTicket,
  noFile,
  notYourFile,
  documentLimitReached,
  photoLimitReached,
  ticketFinished,
  vmmsPhotoProtected,
  vmmsPhotoReason,
  vmmsPhotoStays,
} from './attachment-errors';
import { UploadAttachmentDto } from './dto/upload-attachment.dto';
import { isImageType, sniffType, TYPE_NAMES } from './file-sniff';
import {
  attachmentKeys,
  FILE_STORE,
  type FileStore,
  linkWindow,
  referralPhotoKeys,
  StorageUnavailableException,
} from './file-store';
import { processImage, UnreadableImageError } from './image-pipeline';
import { SYSTEM_UPLOADER_ID } from './referral-photo-link';
import {
  EncryptedPdfError,
  MAX_PDF_PAGES,
  PdfPageCountError,
  processPdf,
  UnreadablePdfError,
} from './pdf-pipeline';

const MB = 1024 * 1024;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type UploadedFile = { buffer: Buffer; originalname: string };

export type AttachmentView = {
  id: string;
  kind: AttachmentKind;
  issueId: string | null;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  uploadedBy: { id: string; name: string };
  createdAt: Date;
  url: string;
  thumbnailUrl: string | null;
  canRemove: boolean;
  /** Spec 0018, AC-11. */
  canMove: boolean;
  /** Spec 0018, AC-14: an After photo added after the ticket's latest Return to mechanic. */
  returnedAfter: boolean;
  /** Spec 0038, 0003 AC-33: the outside shop job a receipt or job order belongs to. */
  outsourcedJobId: string | null;
  /** Spec 0018, AC-13: verifiers only; the key is absent for everyone else. */
  takenAt?: Date | null;
  /** Spec 0018, AC-13: verifiers only; the key is absent for everyone else. */
  takenBeforeWork?: boolean;
  /** Spec 0024, AC-22: a Before photo uploaded after work started (never protected). */
  addedAfterWorkStarted: boolean;
  /** Spec 0052, AC-32: the VMMS inspection a photo came from, else null. */
  fromVmms: { workOrderNumber: string | null; checklistLabel: string } | null;
};

/** What the evidence signals of a view read, once per request (spec 0018, AC-13 and AC-14). */
type Evidence = {
  /** The caller holds the verify right, ignoring the per ticket "not your own ticket" rule. */
  verifier: boolean;
  workStartedAt: Date | null;
  /** The ticket's latest Return to mechanic (M6), or null. */
  returnedAt: Date | null;
};

const MINUTE = 60_000;
/** AC-12 and AC-13: the clock slack on a phone's recorded time. */
const TAKEN_AT_SLACK_MS = 5 * MINUTE;
const TAKEN_AT_FLOOR = Date.UTC(2000, 0, 1);

/**
 * Spec 0018, AC-12: the phone's recorded time when it parses and lies between 2000-01-01 and five
 * minutes after now; anything else is null. Never throws, so a bad value never fails an upload.
 */
export function parseTakenAt(value: unknown, now: Date): Date | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  if (ms < TAKEN_AT_FLOOR || ms > now.getTime() + TAKEN_AT_SLACK_MS) {
    return null;
  }
  return new Date(ms);
}

/** Spec 0018, AC-13: an After photo the phone took more than five minutes before work started. */
export function isTakenBeforeWork(
  row: Pick<Attachment, 'kind' | 'takenAt'>,
  workStartedAt: Date | null,
): boolean {
  return (
    row.kind === AttachmentKind.PROOF &&
    row.takenAt != null &&
    workStartedAt != null &&
    row.takenAt.getTime() < workStartedAt.getTime() - TAKEN_AT_SLACK_MS
  );
}

/** Spec 0018, AC-14: an After photo uploaded strictly after the latest Return to mechanic. */
export function isReturnedAfter(
  row: Pick<Attachment, 'kind' | 'createdAt'>,
  returnedAt: Date | null,
): boolean {
  return (
    row.kind === AttachmentKind.PROOF &&
    returnedAt != null &&
    row.createdAt.getTime() > returnedAt.getTime()
  );
}

/**
 * Spec 0024, AC-22: a Before photo uploaded after work started, by upload time (both server
 * times). Move never changes `createdAt`, so this holds wherever the photo moved from.
 */
export function isAddedAfterWorkStarted(
  row: Pick<Attachment, 'kind' | 'createdAt'> & FromVmms,
  workStartedAt: Date | null,
): boolean {
  return (
    // Spec 0052, AC-32: a VMMS photo was taken before the repair, whenever its copy arrived
    !row.referralPhotoId &&
    row.kind === AttachmentKind.VEHICLE_PHOTO &&
    workStartedAt != null &&
    row.createdAt.getTime() > workStartedAt.getTime()
  );
}

/** Spec 0052: set on a photo from the VMMS inspection, which has its own remove and move rules. */
type FromVmms = { referralPhotoId?: string | null };

/** What the file rules read from the ticket, before the lock and again under it. */
type TicketState = {
  repairStatus: RepairStatus;
  isUnlocked: boolean;
  workStartedAt: Date | null;
  /** When the current unlock began (its latest UNLOCK audit row); null unless finished and unlocked. */
  unlockedAt: Date | null;
};

/** What decides whether a file may change at all (AC-10). */
type ChangeTicket = Pick<TicketState, 'repairStatus' | 'isUnlocked'> & {
  unlockedAt?: Date | null;
};

type Ticket = TicketState & { id: string; garageId: string };

/** The ticket row as read under its lock. */
type LockedTicket = TicketState & { unlockReason: string | null };

type FileChange = 'add' | 'remove' | 'move';

/**
 * Which files may change on a ticket (spec 0017, AC-10). An open ticket takes every change and a
 * locked finished one takes none. A finished ticket an Admin unlocked takes documents (add and
 * remove) and new After photos, and an After photo added since the current unlock may be removed
 * again (`addedAt` after `unlockedAt`); its Before photos (spec 0018, AC-10), the photos it
 * closed with and its job orders stay as they are.
 */
export function fileMayChange(
  ticket: ChangeTicket,
  kind: AttachmentKind,
  change: FileChange,
  addedAt?: Date,
): boolean {
  if (!isFinished(ticket.repairStatus)) return true;
  if (!ticket.isUnlocked) return false;
  if (DOCUMENT_KINDS.includes(kind)) return true;
  if (kind !== AttachmentKind.PROOF) return false;
  if (change === 'add') return true;
  return change === 'remove' && addedSinceUnlock(ticket, addedAt);
}

/** Closed or Cancelled, and not unlocked by an Admin. */
function isLocked(ticket: ChangeTicket): boolean {
  return isFinished(ticket.repairStatus) && !ticket.isUnlocked;
}

/**
 * Spec 0052, AC-28 and AC-29: the checks of removing a VMMS photo, in their order: the right, the
 * ticket's lock, then the reason, which is always needed. Answers the reason as the audit note.
 */
function vmmsRemoveNote(
  ticket: ChangeTicket,
  mayRemove: boolean,
  reason: string | undefined,
): string {
  if (!mayRemove) throw vmmsPhotoProtected();
  if (isLocked(ticket)) {
    throw ticketFinished(STATUS_LABELS[ticket.repairStatus]);
  }
  const note = reason?.trim() ?? '';
  if (note.length < 5 || note.length > 500) throw vmmsPhotoReason();
  return note;
}

/** An upload strictly after the current unlock began (both server times). */
function addedSinceUnlock(ticket: ChangeTicket, addedAt?: Date): boolean {
  return (
    ticket.unlockedAt != null &&
    addedAt != null &&
    addedAt.getTime() > ticket.unlockedAt.getTime()
  );
}

/**
 * The removal of an After photo from an unlocked finished ticket: it needs its own reason
 * (spec 0019 AC-3 rules), which becomes the audit note in place of the unlock reason.
 */
function needsOwnReason(ticket: ChangeTicket, kind: AttachmentKind): boolean {
  return (
    isFinished(ticket.repairStatus) &&
    ticket.isUnlocked &&
    kind === AttachmentKind.PROOF
  );
}

/** The 409 of a change `fileMayChange` refuses. */
function assertFileMayChange(
  ticket: ChangeTicket,
  kind: AttachmentKind,
  change: FileChange,
  addedAt?: Date,
): void {
  if (fileMayChange(ticket, kind, change, addedAt)) return;
  const label = STATUS_LABELS[ticket.repairStatus];
  throw ticket.isUnlocked
    ? fileStays(label, kind, change)
    : ticketFinished(label);
}

/** An edit on an unlocked finished ticket carries the unlock reason as its note (spec 0021). */
function withUnlockNote(
  event: AuditEventData,
  ticket: LockedTicket,
): AuditEventData {
  return isFinished(ticket.repairStatus) && ticket.isUnlocked
    ? { ...event, note: ticket.unlockReason }
    : event;
}

/** What AC-17's remove rule reads, worked out once per request. */
export type RemoveRights = {
  userId: string;
  /** The ticket's status, lock and unlock time, which decide what may change at all (AC-10). */
  ticket: ChangeTicket;
  removeAny: boolean;
  /** Spec 0052, AC-28: may remove a photo from the VMMS inspection. */
  removeVmms: boolean;
  /** The add right for each add action on this ticket (AC-15), documents including costs. */
  add: Record<AddAction, boolean>;
  /** Spec 0018 and spec 0024, AC-22: when work started on the ticket, or null. */
  workStartedAt: Date | null;
  /** Spec 0018, AC-10: `tickets.protect_before_photos`. */
  protectBefore: boolean;
};

/** The caller's side of RemoveRights; the ticket side comes from the row read (or locked). */
type ChangeRights = Omit<RemoveRights, 'ticket' | 'workStartedAt'>;

/** The full rights against one read of the ticket. */
function rightsOn(rights: ChangeRights, ticket: TicketState): RemoveRights {
  return { ...rights, ticket, workStartedAt: ticket.workStartedAt };
}

/** A row with the state of the shop job it belongs to, when it was read with it. */
type JobLinked = { outsourcedJob?: { state: OutsourcedJobState } | null };
/** A row with the VMMS inspection it came from, when it was read with it (spec 0052). */
type VmmsLinked = {
  referralPhoto?: {
    checklistLabel: string;
    referral: { workOrderNumber: string | null };
  } | null;
};
type ViewRow = Attachment & JobLinked & VmmsLinked;
const forView = {
  outsourcedJob: { select: { state: true } },
  referralPhoto: {
    select: {
      checklistLabel: true,
      referral: { select: { workOrderNumber: true } },
    },
  },
} satisfies Prisma.AttachmentInclude;

/**
 * Spec 0018, AC-10, narrowed by spec 0024, AC-22: a Before photo uploaded at or before the work
 * start, once work has started, while the switch is on.
 */
export function isProtectedBefore(
  row: Pick<Attachment, 'kind' | 'createdAt'>,
  rights: Pick<RemoveRights, 'workStartedAt' | 'protectBefore'>,
): boolean {
  return (
    rights.protectBefore &&
    rights.workStartedAt != null &&
    row.kind === AttachmentKind.VEHICLE_PHOTO &&
    !isAddedAfterWorkStarted(row, rights.workStartedAt)
  );
}

/** The uploader, while they still hold the add right for the file's kind (spec 0017, AC-17). */
function ownsWithRight(
  row: Pick<Attachment, 'kind' | 'uploadedByUserId'>,
  rights: RemoveRights,
): boolean {
  return (
    row.uploadedByUserId === rights.userId &&
    rights.add[KIND_RULES[row.kind].addAction]
  );
}

/**
 * Spec 0017, AC-17: anyone with ticket.files.remove_any removes any file they can see; the
 * uploader removes their own while they still hold the add right for its kind. On a finished
 * ticket only documents and After photos added since the current unlock go, and only while it is
 * unlocked. Spec 0018, AC-10: a protected Before photo needs remove_any.
 */
export function canRemove(
  row: Pick<Attachment, 'kind' | 'uploadedByUserId' | 'createdAt'> &
    JobLinked &
    FromVmms,
  rights: RemoveRights,
): boolean {
  // Spec 0052, AC-28 and AC-29: its own key only, and never on a locked ticket
  if (row.referralPhotoId) return rights.removeVmms && !isLocked(rights.ticket);
  // Spec 0038 (0002 AC-27): a job order is what was handed over, so nobody removes it
  if (row.kind === 'JOB_ORDER') return false;
  if (!fileMayChange(rights.ticket, row.kind, 'remove', row.createdAt)) {
    return false;
  }
  if (rights.removeAny) return true;
  // Spec 0038, 0003 AC-33: a closed shop job keeps its receipts for everyone else
  if (row.outsourcedJob?.state === 'CLOSED') return false;
  return ownsWithRight(row, rights) && !isProtectedBefore(row, rights);
}

/**
 * Spec 0018, AC-9 and AC-10: a photo moves between Before and After for the uploader holding
 * ticket.files.add, or for anyone holding ticket.files.remove_any. Moving out of a protected
 * Before needs remove_any; moving into Before never does.
 */
export function canMove(
  row: Pick<Attachment, 'kind' | 'uploadedByUserId' | 'createdAt'> & FromVmms,
  rights: RemoveRights,
): boolean {
  // Spec 0052, AC-27
  if (row.referralPhotoId) return false;
  if (!isPhotoKind(row.kind)) return false;
  if (!fileMayChange(rights.ticket, row.kind, 'move')) return false;
  if (rights.removeAny) return true;
  return ownsWithRight(row, rights) && !isProtectedBefore(row, rights);
}

function attachmentRef(row: Pick<Attachment, 'id' | 'kind' | 'fileName'>) {
  return {
    id: row.id,
    kind: row.kind,
    kindLabel: KIND_RULES[row.kind].label,
    fileName: row.fileName,
  };
}

/** The bytes ready to store, after the pipeline. */
type Prepared = {
  body: Buffer;
  thumbnail: Buffer | null;
  ext: string;
  mimeType: string;
  width: number | null;
  height: number | null;
  fileName: string;
};

/** The upload's name: path parts and control characters removed, trimmed, cut to 255 (data model). */
export function cleanFileName(original: string, ext: string, forceExt = false) {
  const last = original.split(/[\\/]/).pop() ?? '';
  // eslint-disable-next-line no-control-regex
  let name = last.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (forceExt && name) {
    const dot = name.lastIndexOf('.');
    name = `${dot > 0 ? name.slice(0, dot) : name}.${ext}`;
  }
  if (!name) name = `file.${ext}`;
  if (name.length > 255) {
    const suffix = `.${ext}`;
    name = name.endsWith(suffix)
      ? name.slice(0, 255 - suffix.length) + suffix
      : name.slice(0, 255);
  }
  return name;
}

/**
 * Spec 0038: the rights that widen who sees shop job paperwork. Spec 0046: on this ticket's
 * garage, so a person borrowed onto another garage's ticket sees it as a mechanic does.
 */
export function jobFileRights(
  ability: AppAbility,
  garageId: string,
): JobFileRights {
  return {
    canViewCosts: canViewCosts(ability),
    outsource: atGarage(ability, 'outsource', garageId),
    outsourceCosts: atGarage(ability, 'outsourceCosts', garageId),
    outsourceApprove: atGarage(ability, 'outsourceApprove', garageId),
  };
}

/** Spec 0052, AC-11: a referral photo VRMS would refuse from a person too. The message is a code. */
export class UnusablePhotoError extends Error {}

/** The columns of a stored referral photo copy. */
export type StoredReferralPhoto = {
  storageKey: string;
  thumbnailKey: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
};

export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

// Spec 0017: the rules, the transaction and the links for ticket attachments.
@Injectable()
export class AttachmentsService {
  private readonly logger = new Logger(AttachmentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Inject(FILE_STORE) private readonly store: FileStore,
    private readonly settings: SettingsService,
  ) {}

  /** AC-5 and AC-9 (spec 0018, AC-3): the upload settings, read on every request. */
  limits() {
    return {
      maxFileMb: this.settings.get('uploads.max_file_mb'),
      maxVehiclePhotos: this.settings.get('uploads.max_vehicle_photos'),
      maxAfterPhotos: this.settings.get('uploads.max_after_photos'),
      maxDocuments: this.settings.get('uploads.max_documents'),
    };
  }

  /**
   * VRMS spec 0035, AC-36: each ticket's live After photo count and the newest one's thumbnail
   * link, in one read. The caller has already scoped the ticket ids.
   */
  async afterPhotoSummaries(
    ticketIds: string[],
    now: Date = new Date(),
  ): Promise<Map<string, { count: number; thumbnailUrl: string | null }>> {
    if (ticketIds.length === 0) return new Map();
    const rows = await this.prisma.attachment.findMany({
      where: {
        repairTicketId: { in: ticketIds },
        kind: AttachmentKind.PROOF,
        deletedAt: null,
        purgedAt: null,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { repairTicketId: true, fileName: true, thumbnailKey: true },
    });
    const byTicket = new Map<string, typeof rows>();
    for (const row of rows) {
      const list = byTicket.get(row.repairTicketId) ?? [];
      list.push(row);
      byTicket.set(row.repairTicketId, list);
    }
    return new Map(
      await Promise.all(
        [...byTicket].map(async ([ticketId, list]) => {
          const thumbnailUrl = await this.thumbnailLink(list[0], now).catch(
            // A list never fails because file storage is away
            () => null,
          );
          return [ticketId, { count: list.length, thumbnailUrl }] as const;
        }),
      ),
    );
  }

  private async thumbnailLink(
    row: Pick<Attachment, 'fileName' | 'thumbnailKey'>,
    now: Date,
  ): Promise<string | null> {
    if (!row.thumbnailKey) return null;
    return this.store.readUrl(
      row.thumbnailKey,
      row.fileName.replace(/\.[^.]*$/, '') + '.webp',
      'image/webp',
      now,
    );
  }

  /** AC-16: the ticket when the caller may read it, else 404. */
  async findVisibleTicket(ability: AppAbility, id: string): Promise<Ticket> {
    const scope = readableTickets(ability);
    const ticket =
      scope && UUID.test(id)
        ? await this.prisma.repairTicket.findFirst({
            where: { id, AND: [scope] },
            select: {
              id: true,
              repairStatus: true,
              isUnlocked: true,
              workStartedAt: true,
              garageId: true,
            },
          })
        : null;
    if (!ticket) throw new NotFoundException('Repair ticket not found');
    return {
      ...ticket,
      unlockedAt: await this.unlockedAt(this.prisma, ticket),
    };
  }

  /**
   * When the current unlock began: the ticket's latest UNLOCK audit row, read only while it is
   * finished and unlocked (null otherwise). An unlock always writes that row in its transaction.
   */
  private async unlockedAt(
    db: Prisma.TransactionClient,
    ticket: Pick<TicketState, 'repairStatus' | 'isUnlocked'> & { id: string },
  ): Promise<Date | null> {
    if (!isFinished(ticket.repairStatus) || !ticket.isUnlocked) return null;
    const row = await db.auditLog.findFirst({
      where: { repairTicketId: ticket.id, action: 'UNLOCK' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { createdAt: true },
    });
    return row?.createdAt ?? null;
  }

  /** AC-15: the add right for this kind on this ticket. */
  async canAdd(
    ability: AppAbility,
    ticketId: string,
    kind: AttachmentKind,
  ): Promise<boolean> {
    const rule = KIND_RULES[kind];
    if (rule.costsOnly && !canViewCosts(ability)) return false;
    if (!ability.can(rule.addAction, 'RepairTicket')) return false;
    const found = await this.prisma.repairTicket.count({
      where: {
        id: ticketId,
        AND: [accessibleBy(ability, rule.addAction).ofType('RepairTicket')],
      },
    });
    return found > 0;
  }

  async list(ticketId: string, user: AuthUser, ability: AppAbility) {
    this.requireStore();
    const ticket = await this.findVisibleTicket(ability, ticketId);
    const visible = visibleAttachmentWhere(
      jobFileRights(ability, ticket.garageId),
    );
    const now = new Date();

    const [
      rows,
      vehiclePhotoCount,
      afterPhotoCount,
      documentCount,
      addFiles,
      addDocuments,
      evidence,
    ] = await Promise.all([
      this.prisma.attachment.findMany({
        where: {
          repairTicketId: ticketId,
          AND: [visible],
          deletedAt: null,
          purgedAt: null,
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: forView,
      }),
      this.liveCount(this.prisma, ticketId, ['VEHICLE_PHOTO']),
      this.liveCount(this.prisma, ticketId, ['PROOF']),
      this.liveCount(this.prisma, ticketId, DOCUMENT_KINDS),
      this.canAdd(ability, ticketId, 'VEHICLE_PHOTO'),
      this.canAdd(ability, ticketId, 'OTHER_DOCUMENT'),
      this.evidence(ticketId, ticket.workStartedAt, ticket.garageId, ability),
    ]);

    const mayAdd = (kind: AttachmentKind) => fileMayChange(ticket, kind, 'add');
    const rights: RemoveRights = {
      userId: user.sub,
      ticket,
      removeAny: atGarage(ability, 'removeAny', ticket.garageId),
      removeVmms: atGarage(ability, 'removeVmms', ticket.garageId),
      add: { addFiles, addDocuments },
      workStartedAt: ticket.workStartedAt,
      protectBefore: this.settings.get('tickets.protect_before_photos'),
    };
    const items = await Promise.all(
      rows.map((row) => this.view(row, now, rights, evidence)),
    );

    return {
      items,
      urlsExpireAt: linkWindow(now).expiresOn,
      limits: {
        ...this.limits(),
        vehiclePhotoCount,
        afterPhotoCount,
        documentCount: canViewCosts(ability) ? documentCount : 0,
      },
      // Spec 0018: the web uploads photos as PHOTO, so the two photo kinds show as one entry
      kinds: [
        { kind: 'PHOTO' as const, ...PHOTO_RULE },
        // The kinds one may upload: a job order is server made (spec 0038, 0002 AC-24)
        ...visibleKinds(canViewCosts(ability))
          .filter((kind) => !isPhotoKind(kind) && kind !== 'JOB_ORDER')
          .map((kind) => ({
            kind,
            label: KIND_RULES[kind].label,
            accepts: KIND_RULES[kind].accepts,
            acceptsLabel: KIND_RULES[kind].acceptsLabel,
          })),
      ],
      can: {
        // A photo sent with no group, or with the one work start picks (the web and the phone)
        addFiles: addFiles && mayAdd(photoKindFor(workStarted(ticket))),
        addDocuments: addDocuments && mayAdd('OTHER_DOCUMENT'),
        // Per group: an unlocked finished ticket takes After photos only
        addBeforePhotos: addFiles && mayAdd('VEHICLE_PHOTO'),
        addAfterPhotos: addFiles && mayAdd('PROOF'),
      },
    };
  }

  /** AC-4 to AC-14: one file onto one ticket. Answers the view and whether it was a duplicate. */
  async upload(
    ticketId: string,
    file: UploadedFile | undefined,
    dto: UploadAttachmentDto,
    user: AuthUser,
    ability: AppAbility,
  ): Promise<{ attachment: AttachmentView; duplicate: boolean }> {
    this.requireStore();
    const ticket = await this.findVisibleTicket(ability, ticketId);
    // Spec 0018, AC-1: a photo's kind comes from whether work has started, never from the
    // client's kind. This early kind is checked now; it is derived again under the lock below.
    // Spec 0024, AC-21: a named group (a drop on a zone) overrides that pick for any photo kind.
    const photo = dto.kind === 'PHOTO' || isPhotoKind(dto.kind);
    const photoKind = (started: boolean): AttachmentKind =>
      dto.group ? photoKindForGroup(dto.group) : photoKindFor(started);
    const earlyKind: AttachmentKind = photo
      ? photoKind(workStarted(ticket))
      : (dto.kind as AttachmentKind);
    const rule = photo ? PHOTO_RULE : KIND_RULES[earlyKind];
    const limits = this.limits();

    // Spec 0038, 0003 AC-33: a shop job's receipt, for the job's money right too
    const jobId = dto.outsourcedJobId ?? null;
    if (jobId && dto.kind !== 'RECEIPT') throw jobReceiptOnly();
    const forJob =
      jobId !== null && atGarage(ability, 'outsourceCosts', ticket.garageId);

    // AC-12b: the first failing check wins, in this order
    if (!forJob && !(await this.canAdd(ability, ticketId, earlyKind))) {
      throw forbiddenKind();
    }
    assertFileMayChange(ticket, earlyKind, 'add');
    // Spec 0024, AC-21: a bad value already answered 400 in the DTO; a document never has a group
    if (dto.group && !photo) throw groupNotForDocuments();
    if (file && file.buffer.length > limits.maxFileMb * MB) {
      throw fileTooLarge(
        limits.maxFileMb,
        `${(file.buffer.length / MB).toFixed(1)} MB`,
      );
    }
    if (!file || file.buffer.length === 0) throw noFile();

    const type = sniffType(file.buffer);
    if (!type || !rule.accepts.includes(type)) {
      throw fileTypeNotAllowed(
        rule.label,
        rule.acceptsLabel,
        type ? TYPE_NAMES[type] : 'not a recognised type',
      );
    }
    // Spec 0018: photos no longer carry an issue tag, so a photo's issueId is ignored; a
    // document never took one (spec 0017, AC-11)
    if (dto.issueId && !photo) throw issueNotOnTicket();

    // AC-17 here: the caller just passed the add check for this kind. Spec 0018: the ticket is
    // the one read under the lock once the transaction ran.
    let current: TicketState = ticket;
    const answer = async (row: ViewRow, duplicate: boolean) => ({
      attachment: await this.view(
        row,
        new Date(),
        {
          userId: user.sub,
          ticket: current,
          removeAny: atGarage(ability, 'removeAny', ticket.garageId),
          removeVmms: atGarage(ability, 'removeVmms', ticket.garageId),
          add: { addFiles: photo, addDocuments: !photo || forJob },
          workStartedAt: current.workStartedAt,
          protectBefore: this.settings.get('tickets.protect_before_photos'),
        },
        await this.evidence(
          ticketId,
          current.workStartedAt,
          ticket.garageId,
          ability,
        ),
      ),
      duplicate,
    });
    // Spec 0018, AC-12: photos only; a bad or missing value is dropped, never an error
    const takenAt = photo ? parseTakenAt(dto.takenAt, new Date()) : null;

    const sha256 = sha256Hex(file.buffer);
    const existing = await this.findDuplicate(
      this.prisma,
      ticketId,
      earlyKind,
      sha256,
    );
    if (existing) return answer(existing, true);
    await this.checkCaps(this.prisma, ticketId, earlyKind, limits);

    const prepared = await this.prepare(file, type);
    const id = randomUUID();
    const keys = attachmentKeys(
      ticketId,
      id,
      prepared.ext,
      Boolean(prepared.thumbnail),
    );
    const written: string[] = [];
    let kind = earlyKind;

    try {
      // AC-14: blobs before the insert, so a row never points at nothing
      await this.store.put({
        key: keys.storageKey,
        body: prepared.body,
        contentType: prepared.mimeType,
        fileName: prepared.fileName,
      });
      written.push(keys.storageKey);
      if (keys.thumbnailKey && prepared.thumbnail) {
        await this.store.put({
          key: keys.thumbnailKey,
          body: prepared.thumbnail,
          contentType: 'image/webp',
          fileName: prepared.fileName.replace(/\.[^.]*$/, '') + '.webp',
        });
        written.push(keys.thumbnailKey);
      }

      const result = await this.prisma.$transaction(
        async (tx) => {
          const locked = await this.lockTicket(tx, ticketId);
          // Spec 0018, AC-1: the kind again from the locked row; the checks below run for it
          current = locked;
          kind = photo ? photoKind(workStarted(locked)) : earlyKind;
          // AC-10: again on the locked row, which may have closed or locked again since
          assertFileMayChange(locked, kind, 'add');
          const duplicate = await this.findDuplicate(
            tx,
            ticketId,
            kind,
            sha256,
          );
          if (duplicate) return { row: duplicate, duplicate: true };
          await this.checkCaps(tx, ticketId, kind, limits);
          if (jobId) {
            const job = await tx.outsourcedJob.findFirst({
              where: { id: jobId, repairTicketId: ticketId },
              select: { state: true },
            });
            if (job?.state !== 'AT_SHOP') throw jobNotTakingReceipts();
          }

          const now = new Date();
          const row = await tx.attachment.create({
            data: {
              id,
              createdAt: now,
              repairTicketId: ticketId,
              issueId: null,
              outsourcedJobId: jobId,
              kind,
              storageKey: keys.storageKey,
              thumbnailKey: keys.thumbnailKey,
              fileName: prepared.fileName,
              mimeType: prepared.mimeType,
              sizeBytes: prepared.body.length,
              width: prepared.width,
              height: prepared.height,
              sha256,
              takenAt,
              uploadedByUserId: user.sub,
              uploadedByName: whoName(user),
            },
          });
          // AC-18: the audit row in the same transaction (lock order: ticket, attachment, audit)
          await tx.auditLog.create({
            data: {
              repairTicketId: ticketId,
              ...auditData(
                user,
                withUnlockNote(
                  attachmentAddedEvent(attachmentRef(row)),
                  locked,
                ),
                now,
              ),
            },
          });
          return { row, duplicate: false };
        },
        { timeout: 10_000 },
      );

      if (result.duplicate) await this.deleteBlobs(written);
      return answer(result.row, result.duplicate);
    } catch (error) {
      await this.deleteBlobs(written);
      // AC-8: the partial unique index is only a backstop, caught outside the aborted transaction
      if (isUniqueViolation(error)) {
        const row = await this.findDuplicate(
          this.prisma,
          ticketId,
          kind,
          sha256,
        );
        if (row) return answer(row, true);
      }
      throw error;
    }
  }

  /**
   * Spec 0038 (0002 AC-24, AC-26): a file the server made itself (the job order PDF), stored for a
   * shop job with no multipart upload and no rebuild pipeline. Blob first, then the row and its
   * audit row under the ticket row lock. Idempotent per job and kind: a stored file answers as is,
   * and the blob just written is removed again. Not counted toward uploads.max_documents.
   */
  async storeGeneratedFile(input: {
    ticketId: string;
    kind: Extract<AttachmentKind, 'JOB_ORDER'>;
    outsourcedJobId: string;
    fileName: string;
    mimeType: string;
    body: Buffer;
    actor: RowActor;
    audit: AuditEventData;
  }): Promise<Attachment> {
    this.requireStore();
    const stored = (db: Prisma.TransactionClient) =>
      db.attachment.findFirst({
        where: {
          repairTicketId: input.ticketId,
          outsourcedJobId: input.outsourcedJobId,
          kind: input.kind,
          deletedAt: null,
        },
      });
    const existing = await stored(this.prisma);
    if (existing) return existing;

    const id = randomUUID();
    const { storageKey } = attachmentKeys(input.ticketId, id, 'pdf', false);
    await this.store.put({
      key: storageKey,
      body: input.body,
      contentType: input.mimeType,
      fileName: input.fileName,
    });
    try {
      const result = await this.prisma.$transaction(async (tx) => {
        await this.lockTicket(tx, input.ticketId);
        const raced = await stored(tx);
        if (raced) return { row: raced, duplicate: true };
        const now = new Date();
        const row = await tx.attachment.create({
          data: {
            id,
            createdAt: now,
            repairTicketId: input.ticketId,
            kind: input.kind,
            outsourcedJobId: input.outsourcedJobId,
            storageKey,
            thumbnailKey: null,
            fileName: input.fileName,
            mimeType: input.mimeType,
            sizeBytes: input.body.length,
            sha256: sha256Hex(input.body),
            uploadedByUserId:
              'sub' in input.actor ? input.actor.sub : SYSTEM_UPLOADER_ID,
            uploadedByName:
              'sub' in input.actor ? whoName(input.actor) : 'VRMS',
          },
        });
        // In place of ATTACHMENT_ADDED: the caller's own row (JOB_ORDER_CREATED)
        await tx.auditLog.create({
          data: {
            repairTicketId: input.ticketId,
            ...auditData(input.actor, input.audit, now),
          },
        });
        return { row, duplicate: false };
      });
      if (result.duplicate) await this.deleteBlobs([storageKey]);
      return result.row;
    } catch (error) {
      await this.deleteBlobs([storageKey]);
      throw error;
    }
  }

  /**
   * Spec 0052, AC-10: VRMS's own copy of a photo a VMMS referral listed, through the same checks
   * and rebuild as an upload. Writes the blobs only; the caller writes the row after, and a failed
   * row write leaves them, because the next try writes the same keys and another replica may hold
   * them. `sha256` is of the bytes as fetched, like an upload's.
   */
  async storeReferralPhoto(input: {
    referralId: string;
    photoId: string;
    fileName: string;
    bytes: Buffer;
  }): Promise<StoredReferralPhoto> {
    this.requireStore();
    if (input.bytes.length > this.limits().maxFileMb * MB) {
      throw new UnusablePhotoError('FILE_TOO_LARGE');
    }
    const type = sniffType(input.bytes);
    if (!type || !isImageType(type)) {
      throw new UnusablePhotoError('FILE_TYPE_NOT_ALLOWED');
    }
    const image = await processImage(input.bytes, type).catch(
      (error: unknown) => {
        if (error instanceof UnreadableImageError) {
          throw new UnusablePhotoError('FILE_UNREADABLE');
        }
        throw error;
      },
    );
    const keys = referralPhotoKeys(input.referralId, input.photoId);
    const fileName = cleanFileName(input.fileName, 'jpg', true);
    await this.store.put({
      key: keys.storageKey,
      body: image.display,
      contentType: image.mimeType,
      fileName,
    });
    await this.store.put({
      key: keys.thumbnailKey,
      body: image.thumbnail,
      contentType: 'image/webp',
      fileName: fileName.replace(/\.[^.]*$/, '') + '.webp',
    });
    return {
      ...keys,
      fileName,
      mimeType: image.mimeType,
      sizeBytes: image.display.length,
      width: image.width,
      height: image.height,
      sha256: sha256Hex(input.bytes),
    };
  }

  /**
   * AC-17: soft delete. Error order (AC-12b): 404 ticket or attachment not visible, 204 when
   * already deleted, 403 NOT_YOUR_FILE, 409 TICKET_FINISHED, 400 REASON_REQUIRED for an After
   * photo on an unlocked finished ticket (the 409 again under the row lock). A photo from VMMS
   * (spec 0052) instead: 403 FILE_FROM_VMMS, 409 TICKET_FINISHED while locked, 400 always
   * without a reason.
   */
  async remove(
    ticketId: string,
    attachmentId: string,
    user: AuthUser,
    ability: AppAbility,
    reason?: string,
  ): Promise<void> {
    this.requireStore();
    const ticket = await this.findVisibleTicket(ability, ticketId);
    const row = await this.findVisibleRow(ability, ticket, attachmentId);
    if (row.deletedAt) return;

    // Spec 0018, AC-10: 403 NOT_YOUR_FILE, then 403 BEFORE_PHOTO_PROTECTED, then 409
    let rights = await this.changeRights(user, ability, ticket, row.kind);
    // Spec 0038, 0003 AC-33: a shop job's receipts are the job's paperwork: its money right
    // removes any of them until the job closes, and then they stay
    if (row.kind === 'RECEIPT' && row.outsourcedJobId) {
      const job = await this.prisma.outsourcedJob.findUnique({
        where: { id: row.outsourcedJobId },
        select: { state: true },
      });
      if (job?.state === 'CLOSED' && !rights.removeAny) throw jobReceiptKept();
      if (
        job?.state !== 'CLOSED' &&
        atGarage(ability, 'outsourceCosts', ticket.garageId)
      ) {
        rights = { ...rights, removeAny: true };
      }
    }
    // Spec 0052, AC-28 and AC-29: a VMMS photo has its own right and always needs a reason
    const vmmsNote = row.referralPhotoId
      ? vmmsRemoveNote(ticket, rights.removeVmms, reason)
      : null;
    if (vmmsNote === null) this.checkChange(row, ticket, rights, 'remove');
    // An After photo added since the unlock carries its own reason as its note
    const ownNote = needsOwnReason(ticket, row.kind)
      ? editNote(ticket, reason)
      : null;

    const now = new Date();
    await this.prisma.$transaction(
      async (tx) => {
        const locked = await this.lockTicket(tx, ticketId);
        // Spec 0018, AC-11: the checks again on fresh values; a move may have changed the kind
        const fresh = await tx.attachment.findUnique({ where: { id: row.id } });
        if (!fresh || fresh.deletedAt) return;
        if (vmmsNote === null) {
          this.checkChange(fresh, locked, rights, 'remove');
        } else {
          vmmsRemoveNote(locked, rights.removeVmms, reason);
        }
        // Only a live row changes, so a second remove racing this one writes nothing (idempotent)
        const { count } = await tx.attachment.updateMany({
          where: { id: row.id, deletedAt: null },
          data: {
            deletedAt: now,
            deletedByUserId: user.sub,
            deletedByName: whoName(user),
          },
        });
        if (count === 0) return;
        const event = attachmentRemovedEvent(attachmentRef(fresh));
        await tx.auditLog.create({
          data: {
            repairTicketId: ticketId,
            ...auditData(
              user,
              vmmsNote !== null
                ? { ...event, note: vmmsNote }
                : ownNote !== null && needsOwnReason(locked, fresh.kind)
                  ? { ...event, note: ownNote }
                  : withUnlockNote(event, locked),
              now,
            ),
          },
        });
      },
      { timeout: 10_000 },
    );
  }

  /**
   * Spec 0018, AC-9: moves a photo between Before and After. Error order (first failing check
   * wins): 404 not visible, 409 FILE_FROM_VMMS, 400 not a photo kind, 200 no op when already there, 403
   * NOT_YOUR_FILE, 403 BEFORE_PHOTO_PROTECTED, 409 TICKET_FINISHED, 409 duplicate, 409 limit.
   */
  async move(
    ticketId: string,
    attachmentId: string,
    target: string,
    user: AuthUser,
    ability: AppAbility,
  ): Promise<AttachmentView> {
    this.requireStore();
    const ticket = await this.findVisibleTicket(ability, ticketId);
    const row = await this.findVisibleRow(ability, ticket, attachmentId);
    if (row.deletedAt) throw attachmentNotFound();
    if (row.referralPhotoId) throw vmmsPhotoStays();
    if (
      !isPhotoKind(row.kind) ||
      !PHOTO_KINDS.includes(target as AttachmentKind)
    ) {
      throw notAPhotoMove();
    }
    const to = target as AttachmentKind;
    const rights = await this.changeRights(user, ability, ticket, row.kind);
    if (row.kind === to) {
      return this.view(
        row,
        new Date(),
        rightsOn(rights, ticket),
        await this.evidence(
          ticketId,
          ticket.workStartedAt,
          ticket.garageId,
          ability,
        ),
      );
    }
    this.checkChange(row, ticket, rights, 'move');

    const limits = this.limits();
    try {
      const moved = await this.prisma.$transaction(
        async (tx) => {
          // Lock order as everywhere: ticket, attachment, audit
          const locked = await this.lockTicket(tx, ticketId);
          const fresh = await tx.attachment.findUnique({
            where: { id: row.id },
          });
          if (!fresh || fresh.deletedAt) throw attachmentNotFound();
          if (fresh.kind === to) return { row: fresh, locked };
          this.checkChange(fresh, locked, rights, 'move');
          // AC-21: a move never makes a second live copy in the target group
          const duplicate = await tx.attachment.findFirst({
            where: {
              repairTicketId: ticketId,
              kind: to,
              sha256: fresh.sha256,
              deletedAt: null,
              id: { not: fresh.id },
            },
            select: { id: true },
          });
          if (duplicate) throw photoAlreadyThere(to);
          await this.checkCaps(tx, ticketId, to, limits);

          const now = new Date();
          const updated = await tx.attachment.update({
            where: { id: fresh.id },
            data: { kind: to },
          });
          await tx.auditLog.create({
            data: {
              repairTicketId: ticketId,
              ...auditData(
                user,
                attachmentMovedEvent(
                  attachmentRef(fresh),
                  attachmentRef(updated),
                ),
                now,
              ),
            },
          });
          return { row: updated, locked };
        },
        { timeout: 10_000 },
      );
      return this.view(
        moved.row,
        new Date(),
        rightsOn(rights, moved.locked),
        await this.evidence(
          ticketId,
          moved.locked.workStartedAt,
          ticket.garageId,
          ability,
        ),
      );
    } catch (error) {
      // A race the index caught answers like the duplicate check, never 500
      if (isUniqueViolation(error)) throw photoAlreadyThere(to);
      throw error;
    }
  }

  /** The attachment when the caller may see it, deleted or not; else 404 (AC-16). */
  private async findVisibleRow(
    ability: AppAbility,
    ticket: Ticket,
    attachmentId: string,
  ): Promise<Attachment> {
    const row = await this.prisma.attachment.findFirst({
      where: {
        id: attachmentId,
        repairTicketId: ticket.id,
        // A receipt or other document is 404 without ticket.costs.view (AC-16), shop job
        // paperwork aside (spec 0038, AC-3 and 0002 AC-28)
        AND: [visibleAttachmentWhere(jobFileRights(ability, ticket.garageId))],
      },
    });
    if (!row) throw attachmentNotFound();
    return row;
  }

  /** What a remove or move checks against, worked out once before the lock. */
  private async changeRights(
    user: AuthUser,
    ability: AppAbility,
    ticket: Ticket,
    kind: AttachmentKind,
  ): Promise<ChangeRights> {
    // Spec 0046: remove_any holds on the ticket's garage only
    const removeAny = atGarage(ability, 'removeAny', ticket.garageId);
    // The add right only matters to an uploader without remove_any
    const hasAdd = removeAny
      ? false
      : await this.canAdd(ability, ticket.id, kind);
    const action = KIND_RULES[kind].addAction;
    return {
      userId: user.sub,
      removeAny,
      removeVmms: atGarage(ability, 'removeVmms', ticket.garageId),
      add: { addFiles: false, addDocuments: false, [action]: hasAdd },
      protectBefore: this.settings.get('tickets.protect_before_photos'),
    };
  }

  /** The 403s and the 409 of a remove or move, in their order (spec 0018, AC-10). */
  private checkChange(
    row: Pick<Attachment, 'kind' | 'uploadedByUserId' | 'createdAt'>,
    ticket: TicketState,
    rights: ChangeRights,
    action: 'remove' | 'move',
  ) {
    const full = rightsOn(rights, ticket);
    if (!rights.removeAny) {
      if (!ownsWithRight(row, full)) throw notYourFile(action);
      if (isProtectedBefore(row, full)) throw beforePhotoProtected();
    }
    assertFileMayChange(ticket, row.kind, action, row.createdAt);
  }

  /** AC-6 and AC-7: the bytes that get stored. No uploaded bytes are stored unchanged. */
  private async prepare(
    file: UploadedFile,
    type: NonNullable<ReturnType<typeof sniffType>>,
  ): Promise<Prepared> {
    if (!isImageType(type)) {
      try {
        const pdf = await processPdf(file.buffer);
        return {
          body: pdf.body,
          thumbnail: null,
          ext: 'pdf',
          mimeType: pdf.mimeType,
          width: null,
          height: null,
          fileName: cleanFileName(file.originalname, 'pdf', true),
        };
      } catch (error) {
        if (error instanceof EncryptedPdfError) throw fileEncrypted();
        if (error instanceof PdfPageCountError) {
          throw pdfTooManyPages(MAX_PDF_PAGES, error.pageCount);
        }
        if (error instanceof UnreadablePdfError) throw pdfUnreadable();
        throw error;
      }
    }
    try {
      const image = await processImage(file.buffer, type);
      return {
        body: image.display,
        thumbnail: image.thumbnail,
        ext: 'jpg',
        mimeType: image.mimeType,
        width: image.width,
        height: image.height,
        fileName: cleanFileName(file.originalname, 'jpg', true),
      };
    } catch (error) {
      if (error instanceof UnreadableImageError) throw fileUnreadable();
      throw error;
    }
  }

  /**
   * AC-9 and AC-10: locks the ticket row (never writes it, AC-13) and answers the status, lock
   * and work start every check under the lock reads. The caller checks them in its own error order.
   */
  private async lockTicket(
    tx: Prisma.TransactionClient,
    ticketId: string,
  ): Promise<LockedTicket> {
    const [locked] = await tx.$queryRaw<
      {
        id: string;
        repair_status: RepairStatus;
        work_started_at: Date | null;
        is_unlocked: boolean;
        unlock_reason: string | null;
      }[]
    >`SELECT id, repair_status, work_started_at, is_unlocked, unlock_reason FROM repair_tickets WHERE id = ${ticketId}::uuid FOR NO KEY UPDATE`;
    if (!locked) throw new NotFoundException('Repair ticket not found');
    const state = {
      repairStatus: locked.repair_status,
      workStartedAt: locked.work_started_at,
      isUnlocked: locked.is_unlocked,
      unlockReason: locked.unlock_reason,
    };
    return {
      ...state,
      unlockedAt: await this.unlockedAt(tx, { id: ticketId, ...state }),
    };
  }

  /** AC-8, and spec 0018 AC-21: Before and After are one pool, so a photo matches either kind. */
  private findDuplicate(
    db: Prisma.TransactionClient,
    ticketId: string,
    kind: AttachmentKind,
    sha256: string,
  ) {
    return db.attachment.findFirst({
      where: {
        repairTicketId: ticketId,
        kind: { in: isPhotoKind(kind) ? PHOTO_KINDS : [kind] },
        sha256,
        deletedAt: null,
      },
      include: forView,
    });
  }

  private liveCount(
    db: Prisma.TransactionClient,
    ticketId: string,
    kinds: AttachmentKind[],
  ) {
    return db.attachment.count({
      where: {
        repairTicketId: ticketId,
        kind: { in: kinds },
        deletedAt: null,
        // Spec 0052, AC-25: photos from VMMS never use up a limit
        referralPhotoId: null,
      },
    });
  }

  private async checkCaps(
    db: Prisma.TransactionClient,
    ticketId: string,
    kind: AttachmentKind,
    limits: ReturnType<AttachmentsService['limits']>,
  ) {
    // Spec 0018, AC-3: each photo group has its own limit
    if (isPhotoKind(kind)) {
      const max =
        kind === 'PROOF' ? limits.maxAfterPhotos : limits.maxVehiclePhotos;
      const count = await this.liveCount(db, ticketId, [kind]);
      if (count >= max) throw photoLimitReached(kind, max);
    } else if (DOCUMENT_KINDS.includes(kind)) {
      const count = await this.liveCount(db, ticketId, DOCUMENT_KINDS);
      if (count >= limits.maxDocuments) {
        throw documentLimitReached(limits.maxDocuments);
      }
    }
  }

  /**
   * Spec 0018, AC-13 and AC-14: whether the caller sees the taken time flag, plus the two times the
   * signals compare against. The latest return uses the same newest first window as spec 0014's
   * rejection banner, without stopping at a resend.
   */
  private async evidence(
    ticketId: string,
    workStartedAt: Date | null,
    garageId: string,
    ability: AppAbility,
  ): Promise<Evidence> {
    const rows = await this.prisma.auditLog.findMany({
      where: { repairTicketId: ticketId, action: 'STATUS_CHANGE' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { changes: true, createdAt: true },
      take: REJECTION_SCAN_ROWS,
    });
    return {
      // The role level check: CASL's "not your own ticket" rule needs the ticket's assignments,
      // which this garage level subject leaves out. Spec 0046: at the ticket's garage
      verifier: atGarage(ability, 'verify', garageId),
      workStartedAt,
      returnedAt: lastReturnAt(rows),
    };
  }

  private async view(
    row: ViewRow,
    now: Date,
    rights: RemoveRights,
    evidence: Evidence,
  ): Promise<AttachmentView> {
    const [url, thumbnailUrl] = await Promise.all([
      this.store.readUrl(row.storageKey, row.fileName, row.mimeType, now),
      this.thumbnailLink(row, now),
    ]);
    return {
      id: row.id,
      kind: row.kind,
      issueId: row.issueId,
      fileName: row.fileName,
      mimeType: row.mimeType,
      sizeBytes: row.sizeBytes,
      width: row.width,
      height: row.height,
      uploadedBy: { id: row.uploadedByUserId, name: row.uploadedByName },
      createdAt: row.createdAt,
      url,
      thumbnailUrl,
      canRemove: canRemove(row, rights),
      canMove: canMove(row, rights),
      returnedAfter: isReturnedAfter(row, evidence.returnedAt),
      outsourcedJobId: row.outsourcedJobId,
      fromVmms: row.referralPhoto
        ? {
            workOrderNumber: row.referralPhoto.referral.workOrderNumber,
            checklistLabel: row.referralPhoto.checklistLabel,
          }
        : null,
      // Spec 0024, AC-22: shown to everyone who sees the photo, unlike takenBeforeWork
      addedAfterWorkStarted: isAddedAfterWorkStarted(
        row,
        evidence.workStartedAt,
      ),
      // AC-13: the time and the flag never leave the server for a caller without the verify right
      ...(evidence.verifier && {
        takenAt: row.takenAt,
        takenBeforeWork: isTakenBeforeWork(row, evidence.workStartedAt),
      }),
    };
  }

  private async deleteBlobs(keys: string[]) {
    for (const key of keys) {
      try {
        await this.store.delete(key);
      } catch (error) {
        // The orphan sweep (AC-19) removes it after 24 hours
        this.logger.warn(`Could not delete blob ${key}: ${String(error)}`);
      }
    }
  }

  /**
   * Spec 0052, AC-14: the signed links of a referral's own photo copy, like a ticket file's. Both
   * null while storage is away: the referral itself still opens.
   */
  async referralPhotoLinks(
    photo: {
      storageKey: string;
      thumbnailKey: string | null;
      fileName: string;
      mimeType: string;
    },
    now: Date = new Date(),
  ): Promise<{ url: string | null; thumbnailUrl: string | null }> {
    if (!this.store.configured) return { url: null, thumbnailUrl: null };
    const [url, thumbnailUrl] = await Promise.all([
      this.store.readUrl(photo.storageKey, photo.fileName, photo.mimeType, now),
      this.thumbnailLink(photo, now),
    ]);
    return { url, thumbnailUrl };
  }

  /** AC-3: every attachment route answers 503 while storage is not configured. */
  requireStore() {
    if (!this.store.configured) throw new StorageUnavailableException();
  }
}
