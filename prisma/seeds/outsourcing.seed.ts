import { createHash, randomUUID } from 'crypto';
import {
  Prisma,
  PrismaClient,
  RepairPriority,
  RepairStatus,
} from '@prisma/client';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { BlobFileStore } from '../../src/modules/attachments/blob-file-store';
import { attachmentKeys } from '../../src/modules/attachments/file-store';
import { KIND_RULES } from '../../src/modules/attachments/attachment-kinds';
import {
  type AuditEventData,
  attachmentAddedEvent,
  costEvent,
  type CostValues,
  createdEvent,
  dueDateEvent,
  mechanicsChangedEvent,
  outsourceEvent,
  statusEvent,
} from '../../src/modules/vrms/audit-events';
import {
  buildJobOrderPdf,
  pesoText,
  winAnsi,
} from '../../src/modules/vrms/outsourcing/job-order-pdf';
import {
  type ApprovalRule,
  approvalRuleFor,
  jobOrderNumber,
  workRequestedDraft,
} from '../../src/modules/vrms/outsourcing/outsource-rules';
import { ticketTotal } from '../../src/modules/vrms/ticket-total';
import { SETTINGS_CATALOG } from '../../src/settings/catalog';
import { storageEnv } from './photos.seed';
import { DAY, HOUR, manilaDateKey, SEED } from './random';
import { chiefOf, seedActor, VRMS_ADMIN } from './shared-ids';
import {
  inShopHours,
  type JobIntent,
  jobCounts,
  OTHER_REASONS,
  AIRCON,
  BODY,
  ENGINE,
  INJECTION,
  kindRotation,
  shopFor,
  type SeedShop,
  shopPeso,
  type Specialty,
  specialtyFor,
  SPECIALTIES,
  WARRANTY_KM,
  streamFrom,
} from './outsourcing-plan';

// Spec 0038, AC-8: outsourced history on top of the repair story, worked out from the tickets
// already written, like slice2.seed.ts. About 12% of tickets went to a shop (the big jobs; the counts
// are reasoned in outsourcing-plan.ts), with a job in every
// state. History jobs take the tail of a finished ticket: the in house rows after the send go and
// the shop's rows take their place. Today's trucks at a shop are new tickets on trucks with no
// open ticket, so the in house work on the dashboard stays as it was. The seed draws from its own
// stream, so nothing written before it changes. Every job gets its job order PDF, and every
// closed job its receipts, in blob storage at fixed ids (a reseed overwrites the same blobs).

const MINUTE = 60_000;
const OPEN_STATUSES: RepairStatus[] = [
  'OPEN',
  'ASSIGNED',
  'IN_PROGRESS',
  'ON_HOLD',
  'FOR_VERIFICATION',
  'OUTSOURCED',
  'PENDING_APPROVAL',
];

type Actor = {
  actorUserId: string | null;
  actorName: string;
  actorEmail: string | null;
  actorRole: string | null;
};

const fixedId = (kind: number, n: number) =>
  `5eed0038-000${kind}-4000-8000-${String(n).padStart(12, '0')}`;

function settingInt(key: string): number {
  const entry = SETTINGS_CATALOG.find((e) => e.key === key);
  if (!entry || typeof entry.default !== 'number') {
    throw new Error(`No int setting ${key}`);
  }
  return entry.default;
}

type AuditRow = {
  id: string;
  repairTicketId: string | null;
  action: string;
  changes: Prisma.JsonValue;
  note: string | null;
  createdAt: Date;
  actorUserId: string | null;
  actorName: string;
  actorEmail: string | null;
  actorRole: string | null;
};

/** The repairStatus a row moved the ticket to, if it moved it. */
function statusMove(row: AuditRow): { from: string; to: string } | null {
  const changes = Array.isArray(row.changes) ? row.changes : [];
  for (const c of changes) {
    const change = c as { field?: string; before?: string; after?: string };
    if (change.field === 'repairStatus' && change.after) {
      return { from: change.before ?? '', to: change.after };
    }
  }
  return null;
}

const actorOf = (row: AuditRow): Actor => ({
  actorUserId: row.actorUserId,
  actorName: row.actorName,
  actorEmail: row.actorEmail,
  actorRole: row.actorRole,
});

type File = {
  id: string;
  ticketId: string;
  jobId: string;
  kind: 'JOB_ORDER' | 'RECEIPT';
  fileName: string;
  body: Buffer;
  at: number;
  by: Actor;
};

/** A shop's official receipt, one page: what a closer scans or gets as a PDF from the shop. */
async function receiptPdf(input: {
  shop: SeedShop;
  number: string;
  issuedAt: number;
  jobOrder: string;
  plate: string;
  lines: [string, number][];
}): Promise<Buffer> {
  const doc = await PDFDocument.create();
  doc.setTitle(`Receipt ${input.number}`);
  doc.setCreator(input.shop.name);
  const page = doc.addPage([420, 595]);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.1, 0.1, 0.12);
  let y = 550;
  const text = (s: string, x: number, size = 10, f = font) =>
    page.drawText(winAnsi(s), { x, y, size, font: f, color: ink });
  text(input.shop.name, 32, 14, bold);
  y -= 16;
  if (input.shop.address) text(input.shop.address, 32, 9);
  y -= 12;
  if (input.shop.phone) text(`Tel. ${input.shop.phone}`, 32, 9);
  y -= 30;
  text('OFFICIAL RECEIPT', 32, 12, bold);
  text(`No. ${input.number}`, 280, 11, bold);
  y -= 18;
  const date = new Date(input.issuedAt + 8 * HOUR).toISOString().slice(0, 10);
  text(`Date: ${date}`, 32);
  y -= 14;
  text('Received from: WeLinc Logistics', 32);
  y -= 14;
  text(`Job order: ${input.jobOrder}    Plate: ${input.plate}`, 32);
  y -= 26;
  text('Description', 32, 10, bold);
  text('Amount', 320, 10, bold);
  y -= 6;
  page.drawLine({
    start: { x: 32, y },
    end: { x: 388, y },
    thickness: 0.6,
    color: ink,
  });
  y -= 16;
  for (const [label, amount] of input.lines) {
    text(label, 32);
    text(pesoText(amount), 320);
    y -= 16;
  }
  y -= 4;
  page.drawLine({
    start: { x: 32, y },
    end: { x: 388, y },
    thickness: 0.6,
    color: ink,
  });
  y -= 18;
  const total = input.lines.reduce((sum, [, a]) => sum + a, 0);
  text('Total', 32, 11, bold);
  text(pesoText(total), 320, 11, bold);
  y -= 50;
  text('Received by: ______________________', 32, 9);
  // Fixed dates, so a reseed writes the same bytes
  doc.setCreationDate(new Date(input.issuedAt));
  doc.setModificationDate(new Date(input.issuedAt));
  return Buffer.from(await doc.save());
}

export async function seedOutsourcing(
  prisma: PrismaClient,
  now: number,
  shops: SeedShop[],
) {
  const rnd = streamFrom(SEED ^ 0x0038_0038);
  const span = (a: number, b: number) => a + (b - a) * rnd();
  const intIn = (a: number, b: number) => Math.floor(span(a, b + 1));
  const policy = {
    threshold: settingInt('outsource.approvalThreshold'),
    overAuthorizedPercent: settingInt('outsource.overAuthorizedPercent'),
  };
  const admin = seedActor(VRMS_ADMIN.email);

  const reasons = await prisma.lookupValue.findMany({
    where: { list: 'outsource_reason', isActive: true },
    orderBy: { sortOrder: 'asc' },
  });
  if (!reasons.length) {
    console.log('  No outsource_reason values: run the migrations first\n');
    return;
  }
  const reasonNamed = (name: string) =>
    reasons.find((r) => r.name === name) ?? reasons[0];

  const tickets = await prisma.repairTicket.findMany({
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: {
      garage: { select: { name: true } },
      vehicle: {
        select: {
          plateNumber: true,
          model: true,
          odometer: true,
          vehicleType: { select: { name: true } },
        },
      },
      issues: {
        orderBy: { createdAt: 'asc' },
        select: {
          description: true,
          categoryId: true,
          category: { select: { name: true } },
        },
      },
      assignments: {
        orderBy: { assignedAt: 'asc' },
        select: { id: true, mechanic: { select: { name: true } } },
      },
      retirementRequest: { select: { id: true } },
      _count: {
        select: {
          referrals: true,
          deliveries: true,
          expediteRequests: true,
          transferRequests: true,
          followUpTickets: true,
        },
      },
    },
  });
  const audits = (await prisma.auditLog.findMany({
    where: { repairTicketId: { not: null } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      repairTicketId: true,
      action: true,
      changes: true,
      note: true,
      createdAt: true,
      actorUserId: true,
      actorName: true,
      actorEmail: true,
      actorRole: true,
    },
  })) as AuditRow[];
  const trail = new Map<string, AuditRow[]>();
  for (const a of audits) {
    const list = trail.get(a.repairTicketId!) ?? [];
    list.push(a);
    trail.set(a.repairTicketId!, list);
  }
  const numbers = new Set(tickets.map((t) => t.repairNumber));

  // When the truck's next ticket opened: a shop trip must end before it (tickets never overlap)
  const nextOnTruck = new Map<string, number>();
  const byTruck = new Map<string, typeof tickets>();
  for (const t of tickets) {
    const list = byTruck.get(t.vehicleId) ?? [];
    list.push(t);
    byTruck.set(t.vehicleId, list);
  }
  for (const list of byTruck.values()) {
    list.forEach((t, i) => {
      nextOnTruck.set(t.id, i + 1 < list.length ? +list[i + 1].createdAt : now);
    });
  }

  // Tickets other seeds build on (referrals, deliveries, repeats, handoffs, retirements) stay as
  // they are, so their stories still add up
  const plain = (t: (typeof tickets)[number]) =>
    !t.isRepeatRepair &&
    !t.previousTicketId &&
    !t.retirementRequest &&
    t.closeOutcome === 'REPAIRED' &&
    Object.values(t._count).every((n) => n === 0) &&
    (trail.get(t.id)?.length ?? 0) > 0;

  const freeTrucks = [...byTruck.entries()]
    .filter(
      ([, list]) => !list.some((t) => OPEN_STATUSES.includes(t.repairStatus)),
    )
    .map(([vehicleId, list]) => ({ vehicleId, last: list[list.length - 1] }))
    .filter((x) => x.last.driverId && x.last.closedAt)
    .sort((a, b) => +a.last.closedAt! - +b.last.closedAt!);

  const counts = jobCounts(tickets.length, freeTrucks.length);

  const jobs: Prisma.OutsourcedJobCreateManyInput[] = [];
  const rows: Prisma.AuditLogCreateManyInput[] = [];
  const files: File[] = [];
  const newTickets: Prisma.RepairTicketCreateManyInput[] = [];
  const newIssues: Prisma.RepairIssueCreateManyInput[] = [];
  const ticketUpdates: { id: string; data: Prisma.RepairTicketUpdateInput }[] =
    [];
  const cutAfter: { ticketId: string; at: number; dropParts: boolean }[] = [];
  const auditEdits: {
    id: string;
    changes: Prisma.InputJsonValue;
    note: string;
  }[] = [];
  const assignmentMoves: { ticketId: string; at: number }[] = [];
  const unassign: string[] = [];
  let jobN = 0;
  let fileN = 0;
  let receiptNo = 4100 + intIn(0, 800);

  const push = (
    ticketId: string,
    by: Actor,
    event: AuditEventData,
    at: number,
  ) =>
    rows.push({
      id: randomUUID(),
      repairTicketId: ticketId,
      ...by,
      action: event.action,
      changes: event.changes,
      note: event.note,
      createdAt: new Date(at),
    });

  type Ticket = (typeof tickets)[number];
  /** The kind of outside work a ticket calls for, at its odometer (dealer warranty by km). */
  const kindOf = (t: {
    odometer: number;
    issues: { description: string; category: { name: string } | null }[];
  }) =>
    specialtyFor(
      t.issues.map((i) => ({
        description: i.description,
        category: i.category?.name ?? null,
      })),
      t.odometer,
    );

  /**
   * The shop, reason and money of one job. `overAuthorized`: a small job that came back more than
   * the allowed share over its authorized amount, so it needs approval below the threshold.
   */
  function terms(
    spec: Specialty,
    intent: JobIntent,
    index: number,
    overAuthorized = false,
  ) {
    const shop = shopFor(spec, shops);
    // Now and then a job went out because the garage was full, not for the shop's specialty
    const other =
      intent === 'closed' &&
      !spec.big &&
      spec.key !== 'dealer' &&
      index % 4 === 3
        ? OTHER_REASONS[index % 2]
        : null;
    const reason = reasonNamed(other?.reason ?? spec.reason);
    const reasonNote = other?.note ?? spec.reasonNote;
    const freeMechanics = reason.name === 'No mechanic free' ? 0 : intIn(1, 3);
    let cost: number;
    let authorized: number | null;
    if (overAuthorized) {
      cost = shopPeso(span(16500, 19000));
      authorized = shopPeso(cost / 1.18);
    } else if (intent === 'awaiting') {
      // Over the threshold and over its authorized amount (rule BOTH)
      cost = shopPeso(span(...spec.cost));
      authorized = shopPeso(cost / 1.14);
    } else {
      cost = shopPeso(span(...spec.cost));
      // A warranty job and one in five others had no amount agreed up front
      authorized =
        spec.key === 'dealer' || rnd() < 0.2
          ? null
          : shopPeso(cost * span(1, 1.08));
    }
    let rule: ApprovalRule | null = approvalRuleFor(cost, authorized, policy);
    if (!spec.big && !overAuthorized && rule) {
      // Keep a small job plain even with other settings
      cost = Math.max(500, Math.min(cost, policy.threshold - 500));
      authorized = null;
      rule = approvalRuleFor(cost, authorized, policy);
    }
    return { shop, reason, reasonNote, freeMechanics, cost, authorized, rule };
  }

  /** The send's rows and the job order file. */
  function send(
    t: { id: string; repairNumber: string; dueAt: Date | null },
    by: Actor,
    from: string,
    at: number,
    job: {
      id: string;
      shop: SeedShop;
      reason: string;
      note: string;
      expectedAt: number;
    },
    mechanics: string[],
  ) {
    const number = jobOrderNumber(t.repairNumber, 1);
    if (mechanics.length)
      push(t.id, by, mechanicsChangedEvent('removed', mechanics), at);
    push(
      t.id,
      by,
      outsourceEvent(
        'OUTSOURCE_SENT',
        { from, to: 'OUTSOURCED' },
        [
          ['shop', job.shop.name],
          ['outsourceReason', job.reason],
          ['sentAt', new Date(at).toISOString()],
          ['expectedAt', new Date(job.expectedAt).toISOString()],
          ['jobOrder', number],
          ['outsourcedJobId', job.id],
        ],
        job.note,
      ),
      at + 1,
    );
    push(
      t.id,
      by,
      dueDateEvent(
        t.dueAt,
        new Date(job.expectedAt),
        `Sent to ${job.shop.name}`,
      ),
      at + 2,
    );
    return number;
  }

  /** The receipts a closer attaches: one, or the parts and the service invoices on a big job. */
  function receipts(
    at: number,
    cost: number,
  ): { label: string; lines: [string, number][]; at: number }[] {
    if (cost < 25000) {
      const labor = shopPeso(cost * 0.35);
      return [
        {
          label: 'receipt',
          lines: [
            ['Parts and materials', cost - labor],
            ['Labor', labor],
          ],
          at,
        },
      ];
    }
    const parts = shopPeso(cost * 0.62);
    return [
      {
        label: 'parts-invoice',
        lines: [['Parts and materials', parts]],
        at: at - 2 * MINUTE,
      },
      {
        label: 'service-invoice',
        lines: [['Labor and shop supplies', cost - parts]],
        at,
      },
    ];
  }

  const pending: Promise<void>[] = [];
  function addReceipts(
    t: { id: string; repairNumber: string; vehicle: { plateNumber: string } },
    jobId: string,
    shop: SeedShop,
    by: Actor,
    at: number,
    cost: number,
  ) {
    for (const r of receipts(at, cost)) {
      const id = fixedId(2, ++fileN);
      const number = `${receiptNo++}`;
      const fileName = `${shop.name.split(' ')[0].toLowerCase()}-${r.label}-${number}.pdf`;
      pending.push(
        receiptPdf({
          shop,
          number,
          issuedAt: at - 3 * HOUR,
          jobOrder: jobOrderNumber(t.repairNumber, 1),
          plate: t.vehicle.plateNumber,
          lines: r.lines,
        }).then((body) => {
          files.push({
            id,
            ticketId: t.id,
            jobId,
            kind: 'RECEIPT',
            fileName,
            body,
            at: r.at,
            by,
          });
        }),
      );
      push(
        t.id,
        by,
        attachmentAddedEvent({
          id,
          kind: 'RECEIPT',
          kindLabel: KIND_RULES.RECEIPT.label,
          fileName,
        }),
        r.at,
      );
    }
  }

  function addJobOrder(
    t: Ticket | NewTicket,
    job: Prisma.OutsourcedJobCreateManyInput,
    shop: SeedShop,
    by: Actor,
    at: number,
  ) {
    const id = fixedId(2, ++fileN);
    const number = jobOrderNumber(t.repairNumber, 1);
    pending.push(
      buildJobOrderPdf({
        number,
        sentAt: new Date(job.sentAt as Date),
        garageName: t.garage.name,
        shop: {
          name: shop.name,
          contactPerson: shop.contactPerson,
          phone: shop.phone,
          address: shop.address,
        },
        truck: {
          plate: t.vehicle.plateNumber,
          model: t.vehicle.model,
          type: t.vehicle.vehicleType?.name ?? null,
          odometerKm: t.odometer,
        },
        repairNumber: t.repairNumber,
        workRequested: job.workRequested,
        expectedAt: new Date(job.expectedAt as Date),
        authorizedAmount:
          job.authorizedAmount == null ? null : Number(job.authorizedAmount),
        sentByName: job.sentByName,
      }).then((body) => {
        files.push({
          id,
          ticketId: t.id,
          jobId: job.id!,
          kind: 'JOB_ORDER',
          fileName: `${number}.pdf`,
          body,
          at,
          by,
        });
      }),
    );
    push(
      t.id,
      by,
      outsourceEvent('JOB_ORDER_CREATED', null, [
        ['jobOrder', number],
        ['outsourcedJobId', job.id!],
      ]),
      at,
    );
  }

  const costsOf = (
    t: { partsCost: Prisma.Decimal | null; laborCost: Prisma.Decimal | null },
    keep: boolean,
  ): CostValues => {
    const parts = keep && t.partsCost != null ? Number(t.partsCost) : null;
    const labor = keep && t.laborCost != null ? Number(t.laborCost) : null;
    return {
      partsCost: parts,
      laborCost: labor,
      outsourcedCost: null,
      totalCost: ticketTotal(parts, labor, null),
      isLumpSum: false,
    };
  };

  /** The close rows; returns the cost rows' "before" for a later approval. */
  function closeRows(
    t: { id: string; repairNumber: string },
    by: Actor,
    at: number,
    job: {
      id: string;
      shopName: string;
      returnedAt: number;
      rule: ApprovalRule | null;
      inspection: string | null;
    },
    cost: number,
    priorCost: number | null,
    before: CostValues,
  ) {
    const number = jobOrderNumber(t.repairNumber, 1);
    const to = job.rule ? 'PENDING_APPROVAL' : 'CLOSED';
    push(
      t.id,
      by,
      outsourceEvent(
        'OUTSOURCE_CLOSE_SUBMITTED',
        { from: 'OUTSOURCED', to },
        [
          ['shop', job.shopName],
          ['jobOrder', number],
          ['returnedAt', new Date(job.returnedAt).toISOString()],
          ['approvalRule', job.rule],
          ['outsourcedJobId', job.id],
        ],
        job.inspection,
      ),
      at,
    );
    const after: CostValues = job.rule
      ? before
      : {
          ...before,
          outsourcedCost: cost,
          totalCost: ticketTotal(before.partsCost, before.laborCost, cost),
        };
    const costs = costEvent(before, after, number);
    push(
      t.id,
      by,
      {
        ...costs,
        changes: [
          {
            field: 'shopFinalCost',
            before: priorCost == null ? null : priorCost.toFixed(2),
            after: cost.toFixed(2),
          },
          ...costs.changes,
        ],
      },
      at + 2,
    );
    return after;
  }

  // ── History: the closed tickets a shop trip can take the tail of ───────────────────────────
  const closedPool = tickets.filter(
    (t) => t.repairStatus === 'CLOSED' && plain(t) && t.issues.length > 0,
  );
  // The last two months first, so Analytics' In house vs outsourced has numbers, then the year
  const recentFrom = now - 60 * DAY;
  const rank = new Map(
    closedPool.map((t) => [t.id, rnd() - (+t.closedAt! >= recentFrom ? 1 : 0)]),
  );
  const order = [...closedPool].sort(
    (a, b) => rank.get(a.id)! - rank.get(b.id)!,
  );
  const used = new Set<string>();
  const made: Record<string, number> = {};
  /** Tickets in preference order: the wanted kinds first, then any shop job kind. */
  const byKind = (wanted: Specialty[]) => {
    const fits = order.filter((t) => kindOf(t));
    return [
      ...wanted.flatMap((k) => fits.filter((t) => kindOf(t)!.key === k.key)),
      ...fits.filter((t) => !wanted.some((k) => k.key === kindOf(t)!.key)),
    ];
  };

  // ── History: pulled back (the shop couldn't take it), then fixed in house ───────────────────
  // Body shops book their paint booth weeks ahead, so they are the ones that turn a truck away
  for (const t of byKind([BODY])) {
    if (used.has(t.id)) continue;
    const list = trail.get(t.id)!;
    const assignedIdx = list.findIndex(
      (r) =>
        r.action === 'MECHANIC_ASSIGNED' && statusMove(r)?.to === 'ASSIGNED',
    );
    if (assignedIdx < 0) continue;
    const assigned = list[assignedIdx];
    const next = list[assignedIdx + 1];
    if (!next || statusMove(next)?.to !== 'IN_PROGRESS') continue;
    if (+next.createdAt - +assigned.createdAt < 5 * HOUR) continue;
    used.add(t.id);
    const spec = kindOf(t)!;
    const money = terms(spec, 'pulledBack', 0);
    const sentAt = +assigned.createdAt + 40 * MINUTE;
    const backAt = +next.createdAt - 100 * MINUTE;
    const reassignAt = backAt + 20 * MINUTE;
    const expectedAt = inShopHours(sentAt + intIn(...spec.promisedDays) * DAY);
    const sender = actorOf(assigned);
    const id = fixedId(1, ++jobN);
    const reason = `${money.shop.name} has no free slot until next week. We'll do it here.`;
    const job: Prisma.OutsourcedJobCreateManyInput = {
      id,
      repairTicketId: t.id,
      sequence: 1,
      vmmsProviderId: money.shop.id,
      shopName: money.shop.name.slice(0, 150),
      reasonId: money.reason.id,
      reasonName: money.reason.name,
      reasonNote: money.reasonNote,
      freeMechanicsAtSend: money.freeMechanics,
      workRequested: workRequestedDraft(t.issues),
      sentAt: new Date(sentAt),
      expectedAt: new Date(expectedAt),
      authorizedAmount: money.authorized,
      state: 'PULLED_BACK',
      sentByUserId: sender.actorUserId!,
      sentByName: sender.actorName,
      endedAt: new Date(backAt),
      endReason: reason,
      createdAt: new Date(sentAt),
      updatedAt: new Date(backAt),
    };
    jobs.push(job);
    const names = t.assignments.map((a) => a.mechanic.name);
    send(
      t,
      sender,
      'ASSIGNED',
      sentAt,
      {
        id,
        shop: money.shop,
        reason: money.reason.name,
        note: money.reasonNote,
        expectedAt,
      },
      names,
    );
    addJobOrder(t, job, money.shop, sender, sentAt + 30_000);
    push(
      t.id,
      sender,
      outsourceEvent(
        'OUTSOURCE_BROUGHT_BACK',
        { from: 'OUTSOURCED', to: 'OPEN' },
        [
          ['shop', money.shop.name],
          ['jobOrder', jobOrderNumber(t.repairNumber, 1)],
          ['outsourcedJobId', id],
        ],
        reason,
      ),
      backAt,
    );
    push(
      t.id,
      sender,
      dueDateEvent(new Date(expectedAt), t.dueAt, 'Brought back in house'),
      backAt + 1,
    );
    push(
      t.id,
      sender,
      {
        action: assigned.action as AuditEventData['action'],
        changes: assigned.changes as AuditEventData['changes'],
        note: assigned.note,
      },
      reassignAt,
    );
    assignmentMoves.push({ ticketId: t.id, at: reassignAt });
    ticketUpdates.push({ id: t.id, data: { workStartedAt: new Date(sentAt) } });
    made.pulledBack = 1;
    break;
  }

  // ── History: cancelled while at the shop ───────────────────────────────────────────────────
  // A finished ticket's tail becomes the trip: the shop's quote came back too high and the ticket
  // was cancelled. Built on a closed ticket, since few cancelled ones have the days for a trip
  for (const t of byKind([ENGINE, INJECTION, BODY])) {
    if (used.has(t.id)) continue;
    const list = trail.get(t.id)!;
    const start = list.find((r) => statusMove(r)?.to === 'IN_PROGRESS');
    if (!start) continue;
    const sentAt = inShopHours(+start.createdAt + span(1.5, 4) * HOUR);
    const cancelAt = inShopHours(sentAt + span(2, 3) * DAY);
    if (cancelAt >= Math.min(nextOnTruck.get(t.id)!, now) - HOUR) continue;
    used.add(t.id);
    const spec = kindOf(t)!;
    const money = terms(spec, 'cancelled', 0);
    const expectedAt = inShopHours(sentAt + spec.promisedDays[1] * DAY);
    const assigned = list.find((r) => r.action === 'MECHANIC_ASSIGNED');
    // Spec 0046: the ticket's own garage chief, never another garage's
    const sender = assigned
      ? actorOf(assigned)
      : seedActor(chiefOf(t.garage.name));
    const keepCosts = list.some(
      (r) => r.action === 'COST_UPDATE' && +r.createdAt <= sentAt,
    );
    const quote = shopPeso(span(140000, 165000));
    const note = `The shop quoted ${pesoText(quote)} for the rebuild, more than the truck is worth. Stopped the job; operations asked for a replacement unit.`;
    const id = fixedId(1, ++jobN);
    const job: Prisma.OutsourcedJobCreateManyInput = {
      id,
      repairTicketId: t.id,
      sequence: 1,
      vmmsProviderId: money.shop.id,
      shopName: money.shop.name.slice(0, 150),
      reasonId: money.reason.id,
      reasonName: money.reason.name,
      reasonNote: money.reasonNote,
      freeMechanicsAtSend: money.freeMechanics,
      workRequested: workRequestedDraft(t.issues),
      sentAt: new Date(sentAt),
      expectedAt: new Date(expectedAt),
      authorizedAmount: money.authorized,
      state: 'CANCELLED',
      sentByUserId: sender.actorUserId!,
      sentByName: sender.actorName,
      endedAt: new Date(cancelAt),
      endReason: 'Ticket cancelled',
      createdAt: new Date(sentAt),
      updatedAt: new Date(cancelAt),
    };
    jobs.push(job);
    cutAfter.push({ ticketId: t.id, at: sentAt, dropParts: !keepCosts });
    unassign.push(t.id);
    send(
      t,
      sender,
      'IN_PROGRESS',
      sentAt,
      {
        id,
        shop: money.shop,
        reason: money.reason.name,
        note: money.reasonNote,
        expectedAt,
      },
      t.assignments.map((a) => a.mechanic.name),
    );
    addJobOrder(t, job, money.shop, sender, sentAt + 30_000);
    push(t.id, sender, statusEvent('OUTSOURCED', 'CANCELLED', note), cancelAt);
    const costs = costsOf(t, keepCosts);
    ticketUpdates.push({
      id: t.id,
      data: {
        repairStatus: 'CANCELLED',
        cancellationReason: note,
        statusChangedAt: new Date(cancelAt),
        closedAt: new Date(cancelAt),
        verifiedByUserId: null,
        verifiedByName: null,
        verifiedAt: null,
        closingOdometer: null,
        partsCost: costs.partsCost,
        laborCost: costs.laborCost,
        totalCost: costs.totalCost,
        outsourcedCost: null,
        isLumpSum: false,
        sentBackAt: null,
        vmmsProviderId: money.shop.id,
        outsideShopName: money.shop.name,
        dueAt: new Date(expectedAt),
        dueAtSource: 'OUTSOURCE',
        lastActivityAt: new Date(cancelAt),
        updatedAt: new Date(cancelAt),
      },
    });
    made.cancelled = 1;
    break;
  }

  // ── History: closed jobs (plain, approved, and returned once then approved) ────────────────
  const historyIntents: JobIntent[] = [
    'returnedApproved',
    ...Array<JobIntent>(counts.closedApproved).fill('closedApproved'),
    ...Array<JobIntent>(counts.closed).fill('closed'),
  ];
  let closedIndex = 0;
  let approvedIndex = 0;
  const bigKinds = kindRotation(true);
  const smallKinds = kindRotation(false);

  for (const intent of historyIntents) {
    const index = intent === 'closed' ? closedIndex : approvedIndex;
    // The first approved close is a small aircon job over its authorized amount (rule
    // OVER_AUTHORIZED); the rest of the approved ones are the big kinds, the plain ones the small
    const overAuthorized = intent === 'closedApproved' && index === 0;
    const wanted: Specialty =
      intent === 'returnedApproved'
        ? INJECTION
        : overAuthorized
          ? AIRCON
          : intent === 'closedApproved'
            ? bigKinds[index % bigKinds.length]
            : smallKinds[index % smallKinds.length];
    const tiers = [
      wanted,
      // An overhaul only ever fills its own 5% slot, never another job's place: on a small fleet
      // a few of them would swamp the spend comparison
      ...SPECIALTIES.filter(
        (k) => k.big === wanted.big && k !== wanted && k !== ENGINE,
      ),
      ENGINE,
    ];
    for (const t of byKind(tiers)) {
      if (used.has(t.id)) continue;
      const own = kindOf(t)!;
      // A plain close stays a small kind and an approved one a big kind (or the aircon exception)
      if (own.big !== wanted.big) continue;
      // ...except for the returned job, which every fleet must show, on whatever big job it finds
      if (
        own === ENGINE &&
        wanted !== ENGINE &&
        intent !== 'returnedApproved'
      ) {
        continue;
      }
      const list = trail.get(t.id)!;
      const start = list.find((r) => statusMove(r)?.to === 'IN_PROGRESS');
      if (!start) continue;
      const spec = own;
      const sentAt = inShopHours(+start.createdAt + span(1.5, 4) * HOUR);
      const late = rnd() < 0.3;
      const limit = Math.min(nextOnTruck.get(t.id)!, now) - HOUR;
      let promised = intIn(...spec.promisedDays);
      let plan: {
        expectedAt: number;
        returnedAt: number;
        closeAt: number;
        returnAt: number | null;
        reCloseAt: number | null;
        end: number;
      } | null = null;
      for (let tries = 0; tries < 2 && !plan; tries++) {
        const expectedAt = inShopHours(sentAt + promised * DAY);
        const returnedAt =
          late && tries === 0
            ? inShopHours(expectedAt + intIn(1, 3) * DAY)
            : Math.max(
                sentAt + DAY,
                inShopHours(expectedAt - span(0, 0.8) * DAY),
              );
        const closeAt = inShopHours(returnedAt + span(1.5, 4) * HOUR);
        let returnAt: number | null = null;
        let reCloseAt: number | null = null;
        let end = closeAt;
        if (intent === 'returnedApproved') {
          returnAt = inShopHours(closeAt + span(2, 5) * HOUR);
          reCloseAt = inShopHours(returnAt + span(18, 26) * HOUR);
          end = inShopHours(reCloseAt + span(2, 6) * HOUR);
        } else if (intent === 'closedApproved') {
          end = inShopHours(closeAt + span(3, 20) * HOUR);
        }
        if (end < limit)
          plan = { expectedAt, returnedAt, closeAt, returnAt, reCloseAt, end };
        promised = spec.promisedDays[0];
      }
      if (!plan) continue;
      used.add(t.id);
      if (intent === 'closed') closedIndex++;
      else if (intent === 'closedApproved') approvedIndex++;

      const sender = (() => {
        const assigned = list.find((r) => r.action === 'MECHANIC_ASSIGNED');
        return assigned ? actorOf(assigned) : seedActor(chiefOf(t.garage.name));
      })();
      const keepCosts = list.some(
        (r) => r.action === 'COST_UPDATE' && +r.createdAt <= sentAt,
      );
      const before = costsOf(t, keepCosts);
      const money = terms(spec, intent, index, overAuthorized);
      const cost = money.cost;
      let firstCost: number | null = null;
      if (intent === 'returnedApproved') {
        // The first close typed the figures wrong; the approver sent it back to match the receipts
        firstCost = shopPeso(cost * 0.9);
        if (approvalRuleFor(firstCost, money.authorized, policy) == null)
          firstCost = cost;
      }
      const rule = approvalRuleFor(cost, money.authorized, policy);
      const id = fixedId(1, ++jobN);
      const job: Prisma.OutsourcedJobCreateManyInput = {
        id,
        repairTicketId: t.id,
        sequence: 1,
        vmmsProviderId: money.shop.id,
        shopName: money.shop.name.slice(0, 150),
        reasonId: money.reason.id,
        reasonName: money.reason.name,
        reasonNote: money.reasonNote,
        freeMechanicsAtSend: money.freeMechanics,
        workRequested: workRequestedDraft(t.issues),
        sentAt: new Date(sentAt),
        expectedAt: new Date(plan.expectedAt),
        authorizedAmount: money.authorized,
        state: 'CLOSED',
        sentByUserId: sender.actorUserId!,
        sentByName: sender.actorName,
        returnedAt: new Date(plan.returnedAt),
        finalCost: cost,
        inspectionNote: spec.inspection,
        closedByUserId: sender.actorUserId,
        closedByName: sender.actorName,
        closeSubmittedAt: new Date(plan.reCloseAt ?? plan.closeAt),
        approvalRule: rule,
        approvedByUserId: rule ? admin.actorUserId : null,
        approvedByName: rule ? admin.actorName : null,
        approvedAt: rule ? new Date(plan.end) : null,
        returnedCount: intent === 'returnedApproved' ? 1 : 0,
        lastReturnReason:
          intent === 'returnedApproved'
            ? `The final cost doesn't match the receipts. They add up to ${pesoText(cost)}.`
            : null,
        endedAt: new Date(plan.end),
        endReason: rule ? 'Approved' : 'Closed',
        createdAt: new Date(sentAt),
        updatedAt: new Date(plan.end),
      };
      jobs.push(job);
      cutAfter.push({ ticketId: t.id, at: sentAt, dropParts: !keepCosts });
      unassign.push(t.id);

      const fromStatus = (() => {
        let s = 'OPEN';
        for (const r of list) {
          if (+r.createdAt > sentAt) break;
          const m = statusMove(r);
          if (m) s = m.to;
        }
        return s;
      })();
      send(
        t,
        sender,
        fromStatus,
        sentAt,
        {
          id,
          shop: money.shop,
          reason: money.reason.name,
          note: money.reasonNote,
          expectedAt: plan.expectedAt,
        },
        t.assignments.map((a) => a.mechanic.name),
      );
      addJobOrder(t, job, money.shop, sender, sentAt + 30_000);
      addReceipts(t, id, money.shop, sender, plan.closeAt - 10 * MINUTE, cost);

      let after: CostValues;
      if (intent === 'returnedApproved') {
        const firstRule = approvalRuleFor(firstCost!, money.authorized, policy);
        closeRows(
          t,
          sender,
          plan.closeAt,
          {
            id,
            shopName: money.shop.name,
            returnedAt: plan.returnedAt,
            rule: firstRule,
            inspection: spec.inspection,
          },
          firstCost!,
          null,
          before,
        );
        push(
          t.id,
          admin,
          outsourceEvent(
            'OUTSOURCE_RETURNED',
            { from: 'PENDING_APPROVAL', to: 'OUTSOURCED' },
            [
              ['shop', money.shop.name],
              ['jobOrder', jobOrderNumber(t.repairNumber, 1)],
              ['outsourcedJobId', id],
            ],
            job.lastReturnReason,
          ),
          plan.returnAt!,
        );
        after = closeRows(
          t,
          sender,
          plan.reCloseAt!,
          {
            id,
            shopName: money.shop.name,
            returnedAt: plan.returnedAt,
            rule,
            inspection: spec.inspection,
          },
          cost,
          firstCost,
          before,
        );
      } else {
        after = closeRows(
          t,
          sender,
          plan.closeAt,
          {
            id,
            shopName: money.shop.name,
            returnedAt: plan.returnedAt,
            rule,
            inspection: spec.inspection,
          },
          cost,
          null,
          before,
        );
      }
      if (rule) {
        const number = jobOrderNumber(t.repairNumber, 1);
        push(
          t.id,
          admin,
          outsourceEvent(
            'OUTSOURCE_APPROVED',
            { from: 'PENDING_APPROVAL', to: 'CLOSED' },
            [
              ['shop', money.shop.name],
              ['jobOrder', number],
              ['approvalRule', rule],
              ['outsourcedJobId', id],
            ],
          ),
          plan.end,
        );
        after = {
          ...before,
          outsourcedCost: cost,
          totalCost: ticketTotal(before.partsCost, before.laborCost, cost),
        };
        push(t.id, admin, costEvent(before, after, number), plan.end + 2);
      }
      const verifier = rule ? admin : sender;
      ticketUpdates.push({
        id: t.id,
        data: {
          repairStatus: 'CLOSED',
          statusChangedAt: new Date(plan.end),
          closedAt: new Date(plan.end),
          verifiedByUserId: verifier.actorUserId,
          verifiedByName: verifier.actorName,
          verifiedAt: new Date(plan.end),
          partsCost: after.partsCost,
          laborCost: after.laborCost,
          outsourcedCost: cost,
          totalCost: after.totalCost,
          isLumpSum: false,
          sentBackAt: null,
          dueAt: new Date(plan.expectedAt),
          dueAtSource: 'OUTSOURCE',
          vmmsProviderId: money.shop.id,
          outsideShopName: money.shop.name,
          lastActivityAt: new Date(plan.end + 2),
          updatedAt: new Date(plan.end + 2),
        },
      });
      made[intent] = (made[intent] ?? 0) + 1;
      break;
    }
  }

  // ── Today: trucks at a shop, on new tickets ────────────────────────────────────────────────
  type NewTicket = {
    id: string;
    repairNumber: string;
    dueAt: Date | null;
    odometer: number;
    garage: { name: string };
    vehicle: {
      plateNumber: string;
      model: string;
      vehicleType: { name: string } | null;
    };
    issues: {
      description: string;
      categoryId: string | null;
      category: { name: string } | null;
    }[];
  };
  const issueBank = tickets.flatMap((t) => t.issues);
  // Today: a pump on the test bench waiting for approval, an overhaul running late at the machine
  // shop (they often do), and an aircon job due back in a couple of days
  const wanted: Record<
    string,
    { spec: Specialty; fallback: string; priority: RepairPriority }
  > = {
    awaiting: {
      spec: INJECTION,
      fallback:
        'Black smoke when accelerating and fuel use is up by about a fifth.',
      priority: 'HIGH',
    },
    atShopLate: {
      spec: ENGINE,
      fallback:
        'Oil level drops about a liter a week, wet engine block on the right side.',
      priority: 'HIGH',
    },
    atShopOnTime: {
      spec: AIRCON,
      fallback: 'Aircon not cooling, blows warm air.',
      priority: 'MEDIUM',
    },
  };
  const trucks = [...freeTrucks];
  for (const intent of counts.open) {
    const want = wanted[intent];
    let placed = false;
    while (trucks.length && !placed) {
      const truck = trucks.shift()!;
      const last = truck.last;
      // Spec 0046: the ticket's garage chief sends and closes its outside job
      const chief = seedActor(chiefOf(last.garage.name));
      let sentAt: number;
      let expectedAt: number;
      if (intent === 'awaiting') {
        sentAt = now - span(5, 7) * DAY;
        expectedAt = now - span(1, 1.5) * DAY;
      } else if (intent === 'atShopLate') {
        sentAt = now - span(6, 8) * DAY;
        expectedAt = now - span(1.5, 2.5) * DAY;
      } else {
        sentAt = now - span(1, 2) * DAY;
        expectedAt = now + span(1.5, 3) * DAY;
      }
      sentAt = Math.min(inShopHours(sentAt), now - DAY / 2);
      expectedAt = inShopHours(expectedAt);
      const createdAt = Math.min(
        inShopHours(sentAt - span(3, 20) * HOUR),
        sentAt - HOUR,
      );
      if (createdAt <= +last.closedAt! + HOUR) continue;
      placed = true;

      const borrowed = issueBank.find(
        (i) =>
          specialtyFor(
            [
              {
                description: i.description,
                category: i.category?.name ?? null,
              },
            ],
            WARRANTY_KM,
          )?.key === want.spec.key,
      );
      const issue = borrowed
        ? {
            description: borrowed.description,
            categoryId: borrowed.categoryId,
            category: borrowed.category,
          }
        : { description: want.fallback, categoryId: null, category: null };
      const spec = want.spec;
      const money = terms(spec, intent, 0);
      let repairNumber: string;
      do {
        repairNumber = `REP-${manilaDateKey(createdAt)}-${Math.floor(
          rnd() * 36 ** 4,
        )
          .toString(36)
          .toUpperCase()
          .padStart(4, '0')}`;
      } while (numbers.has(repairNumber));
      numbers.add(repairNumber);
      const ticketId = fixedId(3, newTickets.length + 1);
      const lastKm = last.closingOdometer ?? last.odometer;
      const vehicle = tickets.find(
        (x) => x.vehicleId === truck.vehicleId,
      )!.vehicle;
      const odometer = Math.max(
        lastKm + 1,
        Math.min(vehicle.odometer - 20, lastKm + intIn(600, 2200)),
      );
      const firstDue = new Date(
        createdAt +
          settingInt(`tickets.due_hours_${want.priority.toLowerCase()}`) * HOUR,
      );
      const t: NewTicket = {
        id: ticketId,
        repairNumber,
        dueAt: firstDue,
        odometer,
        garage: last.garage,
        vehicle,
        issues: [issue],
      };
      push(ticketId, admin, createdEvent(), createdAt);
      const id = fixedId(1, ++jobN);
      const awaiting = intent === 'awaiting';
      const returnedAt = awaiting
        ? Math.min(inShopHours(now - span(20, 28) * HOUR), now - 4 * HOUR)
        : null;
      const closeAt = awaiting
        ? Math.min(inShopHours(returnedAt! + span(2, 3) * HOUR), now - HOUR)
        : null;
      const rule = awaiting
        ? approvalRuleFor(money.cost, money.authorized, policy)
        : null;
      const job: Prisma.OutsourcedJobCreateManyInput = {
        id,
        repairTicketId: ticketId,
        sequence: 1,
        vmmsProviderId: money.shop.id,
        shopName: money.shop.name.slice(0, 150),
        reasonId: money.reason.id,
        reasonName: money.reason.name,
        reasonNote: money.reasonNote,
        freeMechanicsAtSend: money.freeMechanics,
        workRequested: workRequestedDraft(t.issues),
        sentAt: new Date(sentAt),
        expectedAt: new Date(expectedAt),
        authorizedAmount: money.authorized,
        state: awaiting ? 'AWAITING_APPROVAL' : 'AT_SHOP',
        sentByUserId: chief.actorUserId!,
        sentByName: chief.actorName,
        returnedAt: awaiting ? new Date(returnedAt!) : null,
        finalCost: awaiting ? money.cost : null,
        inspectionNote: awaiting ? spec.inspection : null,
        closedByUserId: awaiting ? chief.actorUserId : null,
        closedByName: awaiting ? chief.actorName : null,
        closeSubmittedAt: awaiting ? new Date(closeAt!) : null,
        approvalRule: rule,
        createdAt: new Date(sentAt),
        updatedAt: new Date(closeAt ?? sentAt),
      };
      jobs.push(job);
      send(
        t,
        chief,
        'OPEN',
        sentAt,
        {
          id,
          shop: money.shop,
          reason: money.reason.name,
          note: money.reasonNote,
          expectedAt,
        },
        [],
      );
      addJobOrder(t, job, money.shop, chief, sentAt + 30_000);
      if (awaiting) {
        addReceipts(
          t,
          id,
          money.shop,
          chief,
          closeAt! - 10 * MINUTE,
          money.cost,
        );
        closeRows(
          t,
          chief,
          closeAt!,
          {
            id,
            shopName: money.shop.name,
            returnedAt: returnedAt!,
            rule,
            inspection: spec.inspection,
          },
          money.cost,
          null,
          costsOf({ partsCost: null, laborCost: null }, false),
        );
      }
      const lastAt = (closeAt ?? sentAt) + 2;
      newTickets.push({
        id: ticketId,
        repairNumber,
        repairStatus: awaiting ? 'PENDING_APPROVAL' : 'OUTSOURCED',
        priority: want.priority,
        vehicleId: truck.vehicleId,
        driverId: last.driverId,
        garageId: last.garageId,
        odometer,
        dueAt: new Date(expectedAt),
        dueAtSource: 'OUTSOURCE',
        reportedByUserId: VRMS_ADMIN.id,
        reportedByName: VRMS_ADMIN.name,
        accountType: last.accountType,
        corporation: last.corporation,
        workStartedAt: new Date(sentAt),
        vmmsProviderId: money.shop.id,
        outsideShopName: money.shop.name,
        statusChangedAt: new Date(closeAt ?? sentAt),
        lastActivityAt: new Date(lastAt),
        createdAt: new Date(createdAt),
        updatedAt: new Date(lastAt),
      });
      newIssues.push({
        id: fixedId(4, newIssues.length + 1),
        repairTicketId: ticketId,
        description: issue.description,
        categoryId: issue.categoryId,
        createdAt: new Date(createdAt),
        updatedAt: new Date(createdAt),
      });
      made[intent] = 1;
    }
  }

  await Promise.all(pending);

  // Blobs first, then the rows (spec 0017: a row never points at nothing)
  const store = new BlobFileStore(storageEnv());
  const attachments: Prisma.AttachmentCreateManyInput[] = [];
  for (const f of files) {
    const { storageKey } = attachmentKeys(f.ticketId, f.id, 'pdf', false);
    await store.put({
      key: storageKey,
      body: f.body,
      contentType: 'application/pdf',
      fileName: f.fileName,
    });
    attachments.push({
      id: f.id,
      repairTicketId: f.ticketId,
      outsourcedJobId: f.jobId,
      kind: f.kind,
      storageKey,
      thumbnailKey: null,
      fileName: f.fileName,
      mimeType: 'application/pdf',
      sizeBytes: f.body.length,
      sha256: createHash('sha256').update(f.body).digest('hex'),
      uploadedByUserId: f.by.actorUserId!,
      uploadedByName: f.by.actorName,
      createdAt: new Date(f.at),
    });
  }

  // audit_logs is append only (spec 0021, AC-14): the tails the shop trips replace go with the
  // triggers off for this seed only, as cleanDatabase does, and always back on
  await prisma.$executeRawUnsafe('ALTER TABLE audit_logs DISABLE TRIGGER USER');
  try {
    for (const c of cutAfter) {
      await prisma.auditLog.deleteMany({
        where: {
          repairTicketId: c.ticketId,
          createdAt: { gt: new Date(c.at) },
        },
      });
      await prisma.attachment.deleteMany({
        where: {
          repairTicketId: c.ticketId,
          createdAt: { gt: new Date(c.at) },
        },
      });
      if (c.dropParts)
        await prisma.repairPart.deleteMany({
          where: { repairTicketId: c.ticketId },
        });
    }
    for (const e of auditEdits) {
      await prisma.auditLog.update({
        where: { id: e.id },
        data: { changes: e.changes, note: e.note },
      });
    }
  } finally {
    await prisma.$executeRawUnsafe(
      'ALTER TABLE audit_logs ENABLE TRIGGER USER',
    );
  }
  await prisma.ticketAssignment.deleteMany({
    where: { repairTicketId: { in: unassign } },
  });
  for (const m of assignmentMoves) {
    await prisma.ticketAssignment.updateMany({
      where: { repairTicketId: m.ticketId },
      data: { assignedAt: new Date(m.at) },
    });
  }
  await prisma.repairTicket.createMany({ data: newTickets });
  await prisma.repairIssue.createMany({ data: newIssues });
  for (const u of ticketUpdates) {
    await prisma.repairTicket.update({ where: { id: u.id }, data: u.data });
  }
  await prisma.outsourcedJob.createMany({ data: jobs });
  await prisma.attachment.createMany({ data: attachments });
  await prisma.auditLog.createMany({ data: rows });

  const share = (
    (jobs.length / (tickets.length + newTickets.length)) *
    100
  ).toFixed(1);
  const missing = [
    'awaiting',
    'atShopLate',
    'atShopOnTime',
    'returnedApproved',
    'pulledBack',
    'cancelled',
    'closedApproved',
    'closed',
  ].filter((s) => !made[s]);
  console.log(
    `  ${jobs.length} outside shop jobs (${share}% of tickets): ${Object.entries(
      made,
    )
      .map(([k, v]) => `${v} ${k}`)
      .join(', ')}; ` +
      `${files.length} PDFs${missing.length ? `. Not made (no fitting ticket or free truck): ${missing.join(', ')}` : ''}\n`,
  );
}
