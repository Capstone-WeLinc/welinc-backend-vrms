import {
  DeliveryKind,
  DeliveryTarget,
  Prisma,
  PrismaClient,
  RepairPriority,
  RepairStatus,
} from '@prisma/client';
import {
  type FindingDetails,
  payloadHash,
  type ReferralDetails,
  type StoredFuel,
  type StoredInspection,
} from '../../src/modules/integrations/referrals/referral-intake';
import {
  type AuditEventData,
  auditData,
  dueDateEvent,
  expediteDecidedEvent,
  expediteRequestedEvent,
  referralRejectedEvent,
  systemActor,
} from '../../src/modules/vrms/audit-events';
import type { FleetTruck } from './fleet';
import { seedActor, VRMS_ADMIN } from './shared-ids';
import {
  addWorkHours,
  between,
  DAY,
  duringShopHours,
  HOUR,
  manilaDateKey,
  uuid,
} from './random';

// Spec 0032, AC-16: VMMS referrals and BMS expedite requests on VRMS's side, with the fixed ids of
// docs/integration/demo-data.md (section B), whether or not VMMS and BMS seed the same rows.
// Decided rows carry one delivery already sent, so the worker sends nothing for them; waiting
// rows carry none until someone decides.

export const seedId = (n: number) =>
  `5eed0032-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const findingId = (referral: number, n: number) =>
  seedId(40000 + (referral % 100) * 100 + n);

type Finding = { label: string; note: string } & FindingDetails;

export type ReferralSpec = {
  n: number;
  woSuffix: string;
  plate: string;
  daysAgo: number;
  /** Received this many hours before the story's now, in place of a shop hour `daysAgo` back. */
  hoursAgo?: number;
  outcome: 'OPENED_TICKET' | 'REJECTED' | 'WAITING';
  findings: Finding[];
  remarks: string | null;
  /** The catalog problems the opened ticket's issues come from (AC-16, matching the findings). */
  problems: string[];
  rejectionReason?: string;
  /** Spec 0029 (child 0005), AC-30: a fuel anomaly referral has a fuel transaction, no schedule. */
  source?: 'FUEL_ANOMALY';
  /** Spec 0052, AC-36: what the inspection says; the garage and the time come from the truck. */
  inspection?: Omit<StoredInspection, 'garageId' | 'inspectedAt'>;
  fuel?: Omit<StoredFuel, 'entryDate'>;
  /**
   * Spec 0052, AC-36: photos of a finding (its place in `findings`), from the seed's library. The
   * first file not on the ticket yet is used. Written by `seedReferralPhotos`.
   */
  photos?: { finding: number; files: string[] }[];
};

export const REFERRALS: ReferralSpec[] = [
  {
    n: 101,
    woSuffix: '9001',
    plate: 'NRE 471',
    daysAgo: 300,
    outcome: 'OPENED_TICKET',
    findings: [
      {
        label: 'Air brake chamber',
        note: 'Leaking at the left rear chamber, audible hiss with the engine off',
      },
      { label: 'Brake lining', note: 'Rear lining at 3 mm' },
    ],
    remarks: 'Refer to repair before the next long haul.',
    problems: ['brake-leak', 'brake-pads'],
  },
  {
    n: 102,
    woSuffix: '9002',
    plate: 'CAK 9043',
    daysAgo: 190,
    outcome: 'OPENED_TICKET',
    findings: [
      {
        label: 'Clutch',
        note: 'Slips in 4th gear under load going up the SLEX ramp',
      },
    ],
    remarks: 'Driver reports it got worse this week.',
    problems: ['clutch-disc'],
  },
  {
    n: 103,
    woSuffix: '9003',
    plate: 'TGD 908',
    daysAgo: 95,
    outcome: 'OPENED_TICKET',
    findings: [
      {
        label: 'Front leaf spring',
        note: 'Second leaf cracked near the center bolt',
      },
    ],
    remarks: null,
    problems: ['leaf-spring'],
  },
  {
    n: 104,
    woSuffix: '9004',
    plate: 'NDG 5821',
    daysAgo: 40,
    outcome: 'REJECTED',
    findings: [{ label: 'Aircon', note: 'Blowing warm at idle' }],
    remarks: 'Check if it needs more than a refill.',
    problems: [],
    rejectionReason:
      'Refrigerant was topped up during the PMS; no repair needed',
  },
  {
    n: 105,
    woSuffix: '9005',
    plate: 'WOB 2947',
    daysAgo: 1,
    outcome: 'WAITING',
    findings: [
      { label: 'Headlights', note: 'Left low beam out' },
      { label: 'Wiper blades', note: 'Torn, streaking the windshield' },
    ],
    remarks: null,
    problems: [],
  },
  {
    // Child 0005, AC-30: VMMS flagged a refuel far above the truck's usual litres per 100 km
    n: 106,
    woSuffix: '9006',
    plate: 'PXW 382',
    daysAgo: 0,
    outcome: 'WAITING',
    source: 'FUEL_ANOMALY',
    findings: [
      {
        label: 'Fuel use 38% above its 90 day average',
        note: '212 L at Petron Calamba for a 410 km run; check for a leak at the injector lines or the return hose',
      },
    ],
    remarks: null,
    problems: [],
    fuel: {
      liters: 212,
      stationName: 'Petron Calamba',
      efficiencyKmPerL: 1.93,
      rollingAverageKmPerL: 2.67,
      thresholdPercent: 20,
      filledBy: 'Rodel Manalo',
    },
  },
  // A real looking inbox (Referrals page): waiting referrals over the three garages, from a few
  // hours old to past the web app's 24 hour late mark, with one to four findings each
  {
    n: 107,
    woSuffix: '9007',
    plate: 'NKP 4027',
    daysAgo: 0,
    hoursAgo: 3,
    outcome: 'WAITING',
    findings: [
      {
        label: 'Front brake pads',
        note: 'Left pad down to 2 mm, squeals braking down the Sta. Rosa exit',
        mechanicNote:
          'Left pad worn more than the right. The caliper slide pin on that side is dry and sticks.',
        expectedResult: 'At least 3 mm of lining on every pad',
        measurement: {
          label: 'Lining thickness',
          unit: 'mm',
          value: 2,
          min: 3,
          max: 12,
        },
      },
      {
        label: 'Brake fluid',
        note: 'Reservoir below MIN; damp around the rear left wheel cylinder',
        mechanicNote: 'Topped up to MAX, so watch if it drops again.',
        expectedResult: 'Level between MIN and MAX, no leaks',
        partsUsed: 'DOT 3 brake fluid',
        quantity: '0.5 L',
      },
      {
        label: 'Front tires',
        note: 'Left front tread at 2 mm with a bulge on the outer sidewall',
        expectedResult: 'Tread of 3 mm or more, no cuts or bulges',
        measurement: {
          label: 'Tread depth',
          unit: 'mm',
          value: 2,
          min: 3,
          max: null,
        },
      },
    ],
    remarks: 'Hold it off the long hauls until the brakes are done.',
    problems: [],
    inspection: {
      scheduleTitle: 'Monthly brake and tire check',
      checklistType: 'Brakes and tires',
      checklistVersion: 3,
      priority: 'HIGH',
      mechanicName: 'Nestor Villaflor',
      chiefMechanicName: 'Arturo Salonga',
      outsourcedProvider: null,
      mechanicRemarks:
        'Road tested after the top up. It still pulls to the left when braking.',
    },
    photos: [
      { finding: 0, files: ['brakes-02'] },
      { finding: 2, files: ['general-04'] },
    ],
  },
  {
    n: 108,
    woSuffix: '9008',
    plate: 'NCX 3359',
    daysAgo: 3,
    outcome: 'WAITING',
    findings: [
      {
        label: 'Aircon',
        note: 'Compressor clutch not engaging; cabin hot by noon on the EDSA run',
      },
      { label: 'Aircon blower', note: 'Works on speed 4 only' },
    ],
    remarks: 'Driver asked twice this week.',
    problems: [],
  },
  {
    n: 109,
    woSuffix: '9009',
    plate: 'DFL 7790',
    daysAgo: 4,
    outcome: 'WAITING',
    findings: [
      {
        label: 'Engine oil leak',
        note: 'Seeping at the rear main seal, drops under the truck overnight',
      },
      {
        label: 'Rear shock absorbers',
        note: 'Both leaking; the body keeps bouncing after the NLEX expansion joints',
      },
      { label: 'Brake lights', note: 'Right brake light out' },
      {
        label: 'Side marker lights',
        note: 'Two right side markers cracked and full of water',
      },
    ],
    remarks: 'Oil level dropped about 1 L since the last PMS.',
    problems: [],
  },
  {
    n: 110,
    woSuffix: '9010',
    plate: 'NLT 2054',
    daysAgo: 1,
    outcome: 'WAITING',
    findings: [
      {
        label: 'Rear U-bolts',
        note: 'Two rear right U-bolts loose; the axle sits forward on that side',
      },
    ],
    remarks: null,
    problems: [],
  },
  {
    n: 111,
    woSuffix: '9011',
    plate: 'NJA 9468',
    daysAgo: 0,
    hoursAgo: 6,
    outcome: 'WAITING',
    findings: [
      { label: 'Headlights', note: 'Both low beams dim, lenses yellowed' },
      {
        label: 'Wiper motor',
        note: 'Slow on high and stops in heavy rain',
      },
    ],
    remarks: 'Rainy season; needs it before the night trips.',
    problems: [],
  },
  {
    n: 112,
    woSuffix: '9012',
    plate: 'NMS 3384',
    daysAgo: 2,
    outcome: 'WAITING',
    findings: [
      {
        label: 'Power steering',
        note: 'Fluid weeping at the pump pressure hose; heavy steering when parking',
      },
      {
        label: 'Front tires',
        note: 'Uneven wear on the inner edges of both fronts',
      },
    ],
    remarks: null,
    problems: [],
  },
  // More decided ones, so the Accepted and Declined filters have content
  {
    n: 113,
    woSuffix: '9013',
    plate: 'NHC 8820',
    daysAgo: 150,
    outcome: 'OPENED_TICKET',
    findings: [
      {
        label: 'Rear tires',
        note: 'Inner dual on the rear left worn to the wear bars',
        mechanicNote: 'Outer dual still good. Inner one is worn evenly.',
        expectedResult: 'Tread of 3 mm or more on every tire',
        measurement: {
          label: 'Tread depth',
          unit: 'mm',
          value: 1.5,
          min: 3,
          max: null,
        },
      },
      {
        label: 'Rear shock absorbers',
        note: 'Left shock leaking oil down the body',
      },
    ],
    remarks: 'Swap before the Batangas run.',
    problems: ['tire', 'shocks'],
    inspection: {
      scheduleTitle: '10,000 km preventive maintenance',
      checklistType: 'Preventive maintenance',
      checklistVersion: 2,
      priority: 'MEDIUM',
      mechanicName: 'Nestor Villaflor',
      chiefMechanicName: 'Arturo Salonga',
      outsourcedProvider: null,
      mechanicRemarks: null,
    },
    photos: [
      { finding: 0, files: ['general-04', 'general-05'] },
      { finding: 1, files: ['suspension-01', 'suspension-02'] },
    ],
  },
  {
    n: 114,
    woSuffix: '9014',
    plate: 'NPW 5213',
    daysAgo: 65,
    outcome: 'OPENED_TICKET',
    findings: [
      {
        label: 'Engine oil leak',
        note: 'Valve cover gasket leaking onto the exhaust manifold, smells of burnt oil',
      },
    ],
    remarks: null,
    problems: ['oil-leak'],
  },
  {
    n: 115,
    woSuffix: '9015',
    plate: 'NBQ 1175',
    daysAgo: 18,
    outcome: 'REJECTED',
    findings: [{ label: 'Tail lights', note: 'Left tail light flickering' }],
    remarks: null,
    problems: [],
    rejectionReason:
      'Loose connector at the tail light; tightened at the gate during the inspection',
  },
];

/** A referral the repair seed opens a ticket for: the truck, and from when. */
export type ReferralPlan = {
  spec: ReferralSpec;
  vehicleId: string;
  at: number;
};

/** Where a referral's ticket landed, filled by the repair seed. */
export type OpenedReferral = {
  ticketId: string;
  repairNumber: string;
  receivedAt: number;
  createdAt: number;
  odometer: number;
  workOrderNumber: string;
};

/**
 * Each referral's truck: its plate when linked, else the next linked truck in plate order not
 * used yet, so the referrals stay on different trucks while there are enough linked trucks.
 */
export function referralTrucks(trucks: FleetTruck[]) {
  const byPlate = new Map(trucks.map((t) => [t.vehicle.plateNumber, t]));
  const used = new Set<string>();
  const out = new Map<number, FleetTruck>();
  for (const spec of REFERRALS) {
    const own = byPlate.get(spec.plate);
    if (own && !used.has(own.vehicle.id)) {
      out.set(spec.n, own);
      used.add(own.vehicle.id);
    }
  }
  for (const spec of REFERRALS) {
    if (out.has(spec.n)) continue;
    const other =
      trucks.find((t) => !used.has(t.vehicle.id)) ??
      trucks[spec.n % trucks.length];
    if (!other) continue;
    out.set(spec.n, other);
    used.add(other.vehicle.id);
  }
  return out;
}

export function referralPlans(trucks: FleetTruck[], now: number) {
  const where = referralTrucks(trucks);
  return REFERRALS.filter(
    (r) => r.outcome === 'OPENED_TICKET' && where.has(r.n),
  ).map((spec): ReferralPlan => ({
    spec,
    vehicleId: where.get(spec.n)!.vehicle.id,
    at: now - spec.daysAgo * DAY,
  }));
}

/** The work order number: VMMS's format, the Manila date received, the 9000 range. */
export const workOrderNumber = (spec: ReferralSpec, receivedAt: number) =>
  `WO-${manilaDateKey(receivedAt)}-${spec.woSuffix}`;

/** A delivery the other system already took: one attempt, answered 200. */
export function sentDelivery(
  target: DeliveryTarget,
  kind: DeliveryKind,
  payload: Record<string, unknown>,
  at: number,
  links: {
    repairTicketId?: string;
    referralId?: string;
    expediteRequestId?: string;
    retirementRequestId?: string;
    registerRequestId?: string;
  },
): Prisma.DeliveryCreateManyInput {
  const id = uuid();
  const sentAt = new Date(at + between(2, 20) * 1000);
  return {
    id,
    target,
    kind,
    payload: { ...payload, eventId: id, eventVersion: 1 },
    status: 'SENT',
    attempts: 1,
    firstAttemptAt: sentAt,
    lastAttemptAt: sentAt,
    lastStatusCode: 200,
    sentAt,
    nextAttemptAt: new Date(at),
    createdAt: new Date(at),
    ...links,
  };
}

/** An audit row by a seed person, as the API writes it (spec 0010 shape). */
export const byPerson = (
  repairTicketId: string | null,
  email: string,
  event: AuditEventData,
  at: number,
): Prisma.AuditLogCreateManyInput => ({
  id: uuid(),
  repairTicketId,
  ...seedActor(email),
  action: event.action,
  changes: event.changes,
  note: event.note,
  createdAt: new Date(at),
});

/** Spec 0052, AC-36: `Referral.details` as the intake stores it, null when the spec has none. */
function detailsOf(
  spec: ReferralSpec,
  inspectedAt: number,
  vmmsGarages: Map<string, string | null>,
  truck: FleetTruck,
): ReferralDetails | null {
  if (spec.fuel) {
    const key = manilaDateKey(inspectedAt);
    const entryDate = `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6)}`;
    return { fuel: { entryDate, ...spec.fuel } };
  }
  if (!spec.inspection) return null;
  const garageId = truck.vehicle.garageId;
  return {
    ...spec.inspection,
    garageId: (garageId && vmmsGarages.get(garageId)) || null,
    inspectedAt: new Date(inspectedAt).toISOString(),
  };
}

export async function seedReferrals(
  prisma: PrismaClient,
  now: number,
  trucks: FleetTruck[],
  opened: Map<number, OpenedReferral>,
) {
  const where = referralTrucks(trucks);
  const admin = VRMS_ADMIN;
  const rows: Prisma.ReferralCreateManyInput[] = [];
  const deliveries: Prisma.DeliveryCreateManyInput[] = [];
  const audits: Prisma.AuditLogCreateManyInput[] = [];
  const vmmsGarages = new Map(
    (
      await prisma.garage.findMany({ select: { id: true, vmmsGarageId: true } })
    ).map((g) => [g.id, g.vmmsGarageId]),
  );
  for (const spec of REFERRALS) {
    const truck = where.get(spec.n);
    if (!truck) continue;
    const done = opened.get(spec.n);
    if (spec.outcome === 'OPENED_TICKET' && !done) {
      console.log(
        `  Referral ${spec.n} skipped: no ticket on ${truck.vehicle.plateNumber} in the window`,
      );
      continue;
    }
    const receivedAt =
      done?.receivedAt ??
      (spec.hoursAgo != null
        ? now - spec.hoursAgo * HOUR
        : duringShopHours(now - spec.daysAgo * DAY));
    const wo = done?.workOrderNumber ?? workOrderNumber(spec, receivedAt);
    // Below today's reading: the history's odometer on that day, else a little under today's
    const odometer =
      done?.odometer ??
      Math.max(
        0,
        truck.vehicle.odometer -
          Math.round(truck.kmPerDay * spec.daysAgo * 0.8) -
          1,
      );
    const id = seedId(spec.n);
    const fuel = spec.source === 'FUEL_ANOMALY';
    const inspectedAt = receivedAt - 4 * 60_000;
    const details = detailsOf(spec, inspectedAt, vmmsGarages, truck);
    const { fuel: fillUp, ...inspection } = details ?? {};
    const body = {
      referralId: id,
      vmmsVehicleId: truck.vehicle.vmmsVehicleId,
      vehiclePlate: truck.vehicle.plateNumber,
      ...(fuel
        ? { source: 'FUEL_ANOMALY', fuelTransactionId: seedId(spec.n + 200) }
        : {
            maintenanceScheduleId: seedId(spec.n + 100),
            workOrderNumber: wo,
          }),
      odometerReading: odometer,
      findings: spec.findings.map((f, i) => ({
        checklistItemId: findingId(spec.n, i + 1),
        ...f,
      })),
      chiefMechanicRemarks: spec.remarks,
      ...(fillUp && { fuel: fillUp }),
      ...(spec.inspection && { inspection }),
    };
    const decidedAt =
      spec.outcome === 'OPENED_TICKET'
        ? done!.createdAt
        : spec.outcome === 'REJECTED'
          ? receivedAt + between(1, 6) * HOUR
          : null;
    rows.push({
      id,
      vehicleId: truck.vehicle.id,
      vmmsVehicleId: truck.vehicle.vmmsVehicleId!,
      vehiclePlate: body.vehiclePlate,
      source: fuel ? 'FUEL_ANOMALY' : 'INSPECTION',
      fuelTransactionId: fuel ? seedId(spec.n + 200) : null,
      maintenanceScheduleId: fuel ? null : seedId(spec.n + 100),
      workOrderNumber: fuel ? null : wo,
      odometerReading: odometer,
      findings: body.findings,
      chiefMechanicRemarks: spec.remarks,
      status: spec.outcome,
      rejectionReason: spec.rejectionReason ?? null,
      decidedByUserId: decidedAt ? admin.id : null,
      decidedByName: decidedAt ? admin.name : null,
      decidedAt: decidedAt ? new Date(decidedAt) : null,
      repairTicketId: done?.ticketId ?? null,
      receivedAt: new Date(receivedAt),
      payloadHash: payloadHash(body),
      details: details ?? undefined,
    });
    if (spec.outcome === 'OPENED_TICKET') {
      // The ticket's OPENED event to VMMS, carrying this referral's schedule and id
      deliveries.push(
        sentDelivery(
          'VMMS',
          'REPAIR_EVENT',
          {
            repairTicketId: done!.ticketId,
            repairTicketNumber: done!.repairNumber,
            eventType: 'OPENED',
            repairStatus: 'OPEN',
            vmmsVehicleId: truck.vehicle.vmmsVehicleId,
            maintenanceScheduleIds: [seedId(spec.n + 100)],
            acceptedReferralIds: [id],
            occurredAt: new Date(decidedAt!).toISOString(),
          },
          decidedAt!,
          { repairTicketId: done!.ticketId },
        ),
      );
    } else if (spec.outcome === 'REJECTED') {
      audits.push(
        byPerson(
          null,
          admin.email,
          referralRejectedEvent(wo, spec.rejectionReason!),
          decidedAt!,
        ),
      );
      deliveries.push(
        sentDelivery(
          'VMMS',
          'REFERRAL_REJECTED',
          {
            referralId: id,
            eventType: 'REJECTED',
            reason: spec.rejectionReason,
            occurredAt: new Date(decidedAt!).toISOString(),
          },
          decidedAt!,
          { referralId: id },
        ),
      );
    }
  }
  await prisma.referral.createMany({ data: rows });
  await prisma.auditLog.createMany({ data: audits });
  await prisma.delivery.createMany({ data: deliveries });
  console.log(
    `  Referrals: ${rows.length} (${rows.filter((r) => r.status === 'WAITING').length} waiting), ${deliveries.length} sent deliveries`,
  );
}

// ── Expedite requests (BMS to VRMS) ─────────────────────────────────────────

type ExpediteSpec = {
  n: number;
  joSuffix: string;
  reason: string;
  outcome: 'ACCEPTED' | 'DECLINED' | 'WAITING';
  responseReason?: string;
};

const EXPEDITES: ExpediteSpec[] = [
  {
    n: 303,
    joSuffix: '0903',
    reason: 'Booked for a Monday morning move in Sta. Rosa',
    outcome: 'WAITING',
  },
  {
    n: 301,
    joSuffix: '0901',
    reason: 'Customer moved the delivery to Friday; the truck is booked for it',
    outcome: 'ACCEPTED',
  },
  {
    n: 302,
    joSuffix: '0902',
    reason: 'Two bookings this weekend need this truck',
    outcome: 'DECLINED',
    responseReason: "Parts arrive Thursday; it can't be finished sooner",
  },
];

const OPEN_ORDER: RepairStatus[] = [
  'IN_PROGRESS',
  'ON_HOLD',
  'FOR_VERIFICATION',
  'ASSIGNED',
  'OPEN',
];
const RANK: Record<RepairPriority, number> = {
  LOW: 0,
  MEDIUM: 1,
  HIGH: 2,
  CRITICAL: 3,
};

/**
 * AC-16: the waiting request goes on an open ticket; the decided ones on the newest other
 * tickets (open first, then the most recently closed), each received while its ticket was open.
 */
export async function seedExpedites(prisma: PrismaClient, now: number) {
  const tickets = await prisma.repairTicket.findMany({
    where: { repairStatus: { not: 'CANCELLED' } },
    select: {
      id: true,
      repairNumber: true,
      repairStatus: true,
      priority: true,
      dueAt: true,
      editedAt: true,
      createdAt: true,
      closedAt: true,
      workStartedAt: true,
      lastActivityAt: true,
      updatedAt: true,
      vehicle: { select: { vmmsVehicleId: true } },
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
  });
  const open = tickets
    .filter((t) => OPEN_ORDER.includes(t.repairStatus))
    .sort(
      (a, b) =>
        OPEN_ORDER.indexOf(a.repairStatus) - OPEN_ORDER.indexOf(b.repairStatus),
    );
  const closed = tickets
    .filter((t) => t.repairStatus === 'CLOSED' && t.closedAt)
    .sort((a, b) => +b.closedAt! - +a.closedAt!);
  const queue = [...open, ...closed].filter((t) => t.vehicle.vmmsVehicleId);
  const admin = VRMS_ADMIN;
  const bms = systemActor('BMS');

  const requests: Prisma.ExpediteRequestCreateManyInput[] = [];
  const audits: Prisma.AuditLogCreateManyInput[] = [];
  const deliveries: Prisma.DeliveryCreateManyInput[] = [];
  for (const spec of EXPEDITES) {
    const pool = spec.outcome === 'WAITING' ? open : queue;
    const t = pool.find(
      (x) => !requests.some((r) => r.repairTicketId === x.id),
    );
    if (!t) continue;
    // While the ticket was open, after it was logged, leaving room for the decision
    const from = +t.createdAt + 0.5 * HOUR;
    const to = Math.min(+(t.closedAt ?? now), now) - HOUR;
    if (to <= from) continue;
    // In shop hours: the Admin answers during the day
    const candidate = from + between(0.2, 0.6) * (to - from);
    const inHours = addWorkHours(candidate, 0.05);
    const receivedAt = inHours < to ? inHours : candidate;
    const answer = addWorkHours(receivedAt, between(0.3, 2));
    const decidedAt =
      spec.outcome === 'WAITING'
        ? null
        : answer < to
          ? answer
          : receivedAt + (to - receivedAt) / 2;
    const id = seedId(spec.n);
    const jo = `JO-${manilaDateKey(receivedAt).slice(0, 4)}-${spec.joSuffix}`;
    const neededBy = new Date(
      Date.parse(
        `${manilaDateKey(receivedAt + between(2, 4) * DAY).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3')}T00:00:00Z`,
      ),
    );
    const body = {
      requestId: id,
      vmmsVehicleId: t.vehicle.vmmsVehicleId,
      jobOrderNumber: jo,
      reason: spec.reason,
      neededBy: neededBy.toISOString().slice(0, 10),
    };
    audits.push({
      id: uuid(),
      repairTicketId: t.id,
      ...auditData(
        bms,
        expediteRequestedEvent(jo, spec.reason),
        new Date(receivedAt),
      ),
    });

    let newPriority: RepairPriority | null = null;
    let newDueAt: Date | null = null;
    if (spec.outcome === 'ACCEPTED') {
      // Raised to High (Critical when it was High already), the date moved earlier by hand
      newPriority = RANK[t.priority] < RANK.HIGH ? 'HIGH' : 'CRITICAL';
      const note = `Expedite ${jo}`;
      const at = decidedAt!;
      audits.push(
        byPerson(
          t.id,
          admin.email,
          expediteDecidedEvent('ACCEPTED', jo, null),
          at,
        ),
      );
      if (newPriority !== t.priority) {
        audits.push(
          byPerson(
            t.id,
            admin.email,
            {
              action: 'TICKET_EDITED',
              changes: [
                { field: 'priority', before: t.priority, after: newPriority },
              ],
              note,
            },
            at + 1,
          ),
        );
      }
      if (t.dueAt) {
        newDueAt = new Date(
          Math.round(
            Math.max(+t.dueAt - between(4, 24) * HOUR, at + 2 * HOUR) / 60_000,
          ) * 60_000,
        );
        audits.push(
          byPerson(
            t.id,
            admin.email,
            dueDateEvent(t.dueAt, newDueAt, note),
            at + 2,
          ),
        );
      }
      const editedAt = new Date(at + 2);
      await prisma.repairTicket.update({
        where: { id: t.id },
        data: {
          priority: newPriority,
          ...(newDueAt && { dueAt: newDueAt, dueAtSource: 'MANUAL' }),
          ...((!t.editedAt || +t.editedAt < +editedAt) && {
            editedAt,
            editedByUserId: admin.id,
            editedByName: admin.name,
          }),
          lastActivityAt: new Date(Math.max(+t.lastActivityAt, +editedAt)),
          updatedAt: new Date(Math.max(+t.updatedAt, +editedAt)),
        },
      });
    } else if (spec.outcome === 'DECLINED') {
      audits.push(
        byPerson(
          t.id,
          admin.email,
          expediteDecidedEvent('DECLINED', jo, spec.responseReason!),
          decidedAt!,
        ),
      );
    }
    if (spec.outcome === 'WAITING') {
      // The intake row is the newest thing on the ticket only when nothing came after it
      await prisma.repairTicket.update({
        where: { id: t.id },
        data: {
          lastActivityAt: new Date(Math.max(+t.lastActivityAt, receivedAt)),
        },
      });
    } else {
      deliveries.push(
        sentDelivery(
          'BMS',
          'EXPEDITE_ANSWER',
          {
            requestId: id,
            repairTicketNumber: t.repairNumber,
            decision: spec.outcome,
            reason: spec.responseReason ?? null,
            priority: newPriority,
            expectedReturnAt: newDueAt?.toISOString() ?? null,
            occurredAt: new Date(decidedAt!).toISOString(),
          },
          decidedAt!,
          { repairTicketId: t.id, expediteRequestId: id },
        ),
      );
      if (spec.outcome === 'DECLINED') {
        await prisma.repairTicket.update({
          where: { id: t.id },
          data: {
            lastActivityAt: new Date(Math.max(+t.lastActivityAt, decidedAt!)),
          },
        });
      }
    }
    requests.push({
      id,
      repairTicketId: t.id,
      jobOrderNumber: jo,
      reason: spec.reason,
      neededBy,
      status: spec.outcome,
      responseReason: spec.responseReason ?? null,
      newPriority,
      newDueAt,
      decidedByUserId: decidedAt ? admin.id : null,
      decidedByName: decidedAt ? admin.name : null,
      decidedAt: decidedAt ? new Date(decidedAt) : null,
      receivedAt: new Date(receivedAt),
      payloadHash: payloadHash(body),
    });
  }
  await prisma.expediteRequest.createMany({ data: requests });
  await prisma.auditLog.createMany({ data: audits });
  await prisma.delivery.createMany({ data: deliveries });
  console.log(
    `  Expedite requests: ${requests.length} (${requests.filter((r) => r.status === 'WAITING').length} waiting), ${deliveries.length} sent deliveries\n`,
  );
}
