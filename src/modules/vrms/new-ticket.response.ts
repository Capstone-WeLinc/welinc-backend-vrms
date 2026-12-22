import { ApiProperty } from '@nestjs/swagger';

// Spec 0048: Swagger response shapes for GET /vrms/repairs/new/*.

export class PriorityHoursView {
  @ApiProperty()
  CRITICAL!: number;

  @ApiProperty()
  HIGH!: number;

  @ApiProperty()
  MEDIUM!: number;

  @ApiProperty()
  LOW!: number;
}

export class NewTicketOptionsResponse {
  @ApiProperty({ type: PriorityHoursView })
  priorityHours!: PriorityHoursView;

  @ApiProperty({ description: 'Maximum issue hours sum (2160 h / 90 days)' })
  maxIssueHours!: number;

  @ApiProperty({
    description: 'Garage shift end in minutes after midnight, Asia/Manila',
  })
  shiftEnd!: number;

  @ApiProperty({ description: 'Caller holds ticket.due_date.edit' })
  canSetDueDate!: boolean;

  @ApiProperty({ description: 'Caller holds ticket.assign' })
  canAssign!: boolean;
}

export class NewTicketTruckGarageView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;
}

export class NewTicketTruckOpenTicketView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  repairNumber!: string;

  @ApiProperty()
  repairStatus!: string;
}

export class NewTicketTruckView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  plateNumber!: string;

  @ApiProperty({ type: String, nullable: true })
  make!: string | null;

  @ApiProperty()
  model!: string;

  @ApiProperty({ type: NewTicketTruckGarageView, nullable: true })
  homeGarage!: NewTicketTruckGarageView | null;

  @ApiProperty({ type: Number, nullable: true })
  lastOdometer!: number | null;

  @ApiProperty({ type: NewTicketTruckOpenTicketView, nullable: true })
  openTicket!: NewTicketTruckOpenTicketView | null;
}

export class NewTicketTripNextView {
  @ApiProperty()
  bookingNumber!: string;

  @ApiProperty({ type: String, nullable: true })
  jobOrderNumber!: string | null;

  @ApiProperty({ description: 'YYYY-MM-DD, Asia/Manila' })
  serviceDate!: string;

  @ApiProperty({ type: String, nullable: true, description: 'HH:MM or null' })
  dispatchTime!: string | null;

  @ApiProperty()
  status!: string;
}

export class NewTicketTruckTripsView {
  @ApiProperty({ format: 'uuid' })
  vehicleId!: string;

  @ApiProperty()
  available!: boolean;

  @ApiProperty({ type: NewTicketTripNextView, nullable: true })
  next!: NewTicketTripNextView | null;

  @ApiProperty({ description: 'Upcoming active trips in the next 7 days' })
  countThisWeek!: number;
}

export class NewTicketAssigneeRightNowView {
  @ApiProperty({ enum: ['AVAILABLE', 'ON_TICKET'] })
  state!: 'AVAILABLE' | 'ON_TICKET';

  @ApiProperty({ type: String, nullable: true })
  plate!: string | null;

  @ApiProperty({ type: String, nullable: true })
  repairNumber!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  dueAt!: string | null;
}

export class NewTicketAssigneeOpenJobView {
  @ApiProperty()
  repairNumber!: string;

  @ApiProperty()
  plate!: string;

  @ApiProperty()
  work!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  dueAt!: string | null;
}

export class NewTicketAssigneeFixes90View {
  @ApiProperty({ format: 'uuid' })
  categoryId!: string;

  @ApiProperty()
  count!: number;
}

export class NewTicketAssigneeLatestFixView {
  @ApiProperty()
  work!: string;

  @ApiProperty({ format: 'date-time' })
  closedAt!: string;

  @ApiProperty({ format: 'uuid' })
  categoryId!: string;
}

export class NewTicketAssigneeLastOnTruckView {
  @ApiProperty({ format: 'date-time' })
  closedAt!: string;

  @ApiProperty()
  work!: string;
}

export class NewTicketAssigneeGarageView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;
}

export class NewTicketAssigneeView {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Lowercased; null with no login',
  })
  email!: string | null;

  @ApiProperty({
    type: () => NewTicketAssigneeGarageView,
    nullable: true,
    description: "The mechanic's own garage, null with none",
  })
  homeGarage!: NewTicketAssigneeGarageView | null;

  @ApiProperty({ type: NewTicketAssigneeRightNowView })
  rightNow!: NewTicketAssigneeRightNowView;

  @ApiProperty({ type: [NewTicketAssigneeOpenJobView] })
  openJobs!: NewTicketAssigneeOpenJobView[];

  @ApiProperty({ type: [NewTicketAssigneeFixes90View] })
  fixes90!: NewTicketAssigneeFixes90View[];

  @ApiProperty({ type: [NewTicketAssigneeLatestFixView] })
  latestFixes!: NewTicketAssigneeLatestFixView[];

  @ApiProperty({ type: NewTicketAssigneeLastOnTruckView, nullable: true })
  lastOnTruck!: NewTicketAssigneeLastOnTruckView | null;
}

export class LastDriverTripView {
  @ApiProperty({ format: 'uuid', nullable: true, type: String })
  driverId!: string | null;

  @ApiProperty()
  name!: string;

  @ApiProperty({ nullable: true, type: String })
  licenseNumber!: string | null;

  @ApiProperty({ format: 'date-time' })
  endedAt!: string;

  @ApiProperty()
  bookingNumber!: string;
}

export class LastDriverTicketView {
  @ApiProperty({ format: 'uuid' })
  driverId!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty()
  licenseNumber!: string;

  @ApiProperty({ format: 'date-time' })
  at!: string;

  @ApiProperty()
  repairNumber!: string;
}

// Spec 0052, AC-37: GET /vrms/new-ticket/last-driver
export class LastDriverView {
  @ApiProperty({ enum: ['OK', 'UNAVAILABLE', 'NOT_LINKED'] })
  bms!: 'OK' | 'UNAVAILABLE' | 'NOT_LINKED';

  @ApiProperty({ type: LastDriverTripView, nullable: true })
  lastTrip!: LastDriverTripView | null;

  @ApiProperty({ type: LastDriverTicketView, nullable: true })
  lastTicket!: LastDriverTicketView | null;

  @ApiProperty({
    enum: ['LAST_TRIP', 'LAST_TICKET'],
    nullable: true,
    type: String,
  })
  prefill!: 'LAST_TRIP' | 'LAST_TICKET' | null;
}
