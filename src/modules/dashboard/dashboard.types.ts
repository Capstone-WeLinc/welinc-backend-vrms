import type { RepairStatus } from '@prisma/client';

export type DashboardGarage = {
  id: string;
  name: string;
};

export type SectionError = {
  error: true;
};

export type SectionResult<T> = T | SectionError;

export type PulseStatus =
  | 'OPEN'
  | 'ASSIGNED'
  | 'IN_PROGRESS'
  | 'ON_HOLD'
  | 'FOR_VERIFICATION'
  | 'OUTSOURCED';

export type PulseGarageBreakdown = {
  late: Record<PulseStatus, number>;
  waiting: {
    OPEN: number;
    ASSIGNED: number;
  };
  working: {
    IN_PROGRESS: number;
    ON_HOLD: number;
    OUTSOURCED: number;
  };
  signoff: {
    FOR_VERIFICATION: number;
  };
};

export type PulseGarageBar = {
  id: string;
  name: string;
  free: number;
  size: number;
  parts: {
    late: number;
    waiting: number;
    working: number;
    signoff: number;
  };
  breakdown: PulseGarageBreakdown;
  oldestSignoffAt: string | null;
};

export type PulseGaragesSection = {
  mode: 'garages';
  total: number;
  garages: PulseGarageBar[];
};

export type PulseYoursPart = 'noMechanic' | 'signoff';

export type PulseGarageSection = {
  mode: 'garage';
  total: number;
  late: number;
  parts: {
    noMechanic: number;
    notStarted: number;
    inRepair: number;
    onHold: number;
    signoff: number;
    outside: number;
  };
  yours: PulseYoursPart[];
};

export type PulseSection = PulseGaragesSection | PulseGarageSection;

export type ChartDay = {
  day: string;
  cameIn: number;
  finished: number;
};

export type ChartSection = {
  days: ChartDay[];
};

export type NeedYouKind =
  | 'late'
  // Spec 0049, AC-21
  | 'partsLate'
  | 'bms'
  | 'vmms'
  | 'shopQuote'
  | 'approval'
  | 'holdTooLong'
  | 'costs'
  | 'signoff'
  | 'holdToConfirm'
  | 'handoff'
  | 'noMechanic';

export type NeedYouRow = {
  ticketId: string | null;
  referralId: string | null;
  plate: string;
  garageName: string;
  kind: NeedYouKind;
  text: string;
  since: string;
  /** Spec 0049, AC-21: a Hold to confirm older than `tickets.hold_confirm_hours` shows amber. */
  amber?: boolean;
};

export type NeedYouSection = {
  total: number;
  rows: NeedYouRow[];
};

export type TeamPersonState = 'on' | 'trucks' | 'free';

export type TeamPerson = {
  userId: string;
  mechanicId: string;
  name: string;
  initials: string;
  fromGarage: string | null;
  you: boolean;
  state: TeamPersonState;
  onPlate: string | null;
  more: number;
  trucks: number;
};

export type TeamSection = {
  people: TeamPerson[];
};

export type MyWorkOnNow = {
  ticketId: string;
  repairNumber: string;
  plate: string;
  model: string;
  issue: string;
  status: RepairStatus;
  dueAt: string | null;
  late: boolean;
  stepsDone: number;
  stepsTotal: number;
  running: boolean;
  entryId: string | null;
  startedAt: string | null;
  sentBackReason: string | null;
  lastUpdatedAt: string;
};

export type MyWorkOpenGroup =
  'sentBack' | 'inProgress' | 'onHold' | 'notStarted';

export type MyWorkOpenTruck = {
  ticketId: string;
  repairNumber: string;
  plate: string;
  model: string;
  issue: string;
  status: RepairStatus;
  group: MyWorkOpenGroup;
  sentBackReason: string | null;
  stepsDone: number;
  stepsTotal: number;
  dueAt: string | null;
  late: boolean;
};

export type MyWorkWithChiefTruck = {
  ticketId: string;
  repairNumber: string;
  plate: string;
  model: string;
  issue: string;
  since: string;
};

export type MyWorkSignedOffTruck = {
  ticketId: string;
  repairNumber: string;
  plate: string;
  model: string;
  issue: string;
  verifiedAt: string;
};

export type MyWorkWeekDay = {
  day: string;
  minutes: number;
};

export type MyWorkGuide = {
  id: string;
  name: string;
  plate: string;
  used: number;
};

export type MyWorkSection = {
  onNow: MyWorkOnNow | null;
  otherTrucks: {
    open: MyWorkOpenTruck[];
    withChief: MyWorkWithChiefTruck[];
    signedOff: MyWorkSignedOffTruck[];
    signedOffMore: number;
    monthCount: number;
  };
  week: {
    totalMinutes: number;
    days: MyWorkWeekDay[];
  };
  guides: MyWorkGuide[];
  appUrl: string | null;
};

export type DashboardSections = {
  pulse?: SectionResult<PulseSection>;
  chart?: SectionResult<ChartSection>;
  needYou?: SectionResult<NeedYouSection>;
  team?: SectionResult<TeamSection>;
  myWork?: SectionResult<MyWorkSection>;
};

export type DashboardResponse = {
  generatedAt: string;
  garage: DashboardGarage | null;
  sections: DashboardSections;
};
