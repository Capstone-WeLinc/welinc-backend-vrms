import { ApiProperty } from '@nestjs/swagger';

/**
 * One row of GET /vrms/mechanics/available. `openCount`, `email` and `authUserId` are filled only
 * for a caller who assigns work (`ticket.assign`) or manages the team (`team.manage`); everyone
 * else gets null there, and still sees who is free or on a job.
 */
export class MechanicGarageView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;
}

export class MechanicOptionView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty({
    type: MechanicGarageView,
    nullable: true,
    description: 'The home garage, or null when none is set',
  })
  garage!: MechanicGarageView | null;

  @ApiProperty({ description: 'No assignments on open tickets' })
  isAvailable!: boolean;

  @ApiProperty({
    description: 'Occupied: at least one assigned ticket is In Progress',
  })
  busy!: boolean;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'Assignments on open tickets; null without ticket.assign or team.manage',
  })
  openCount!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Null without ticket.assign or team.manage',
  })
  email!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'The welinc-auth user id the Users page matches on; null without ticket.assign or team.manage',
  })
  authUserId!: string | null;
}

export class VehicleSummaryTypeView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;
}

export class VehicleSummaryDriverView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty()
  licenseNumber!: string;
}

export class VehicleSummaryOpenTicketView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  repairNumber!: string;

  @ApiProperty()
  repairStatus!: string;

  @ApiProperty({ enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] })
  priority!: string;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  dueAt!: string | null;

  @ApiProperty({ type: [String] })
  issues!: string[];

  @ApiProperty({ type: [String] })
  mechanics!: string[];
}

export class VehicleSummaryRecurringMechanicView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  name!: string;
}

export class VehicleSummaryRecurringIssueView {
  @ApiProperty()
  categoryId!: string;

  @ApiProperty()
  categoryName!: string;

  @ApiProperty()
  count!: number;

  @ApiProperty()
  lastTicketId!: string;

  @ApiProperty()
  lastRepairNumber!: string;

  @ApiProperty({ format: 'date-time' })
  lastClosedAt!: Date;

  @ApiProperty({ type: [VehicleSummaryRecurringMechanicView] })
  lastMechanics!: VehicleSummaryRecurringMechanicView[];
}

export class VehicleSummaryRecentRepairView {
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  closedAt!: string | null;

  @ApiProperty()
  repairNumber!: string;

  @ApiProperty()
  work!: string;

  @ApiProperty({ type: [String] })
  categoryIds!: string[];

  @ApiProperty({ type: [String] })
  mechanics!: string[];
}

export class VehicleSummaryCommonIssueView {
  @ApiProperty()
  knowledgeEntryId!: string;

  @ApiProperty()
  name!: string;

  @ApiProperty()
  categoryId!: string;

  @ApiProperty()
  count!: number;
}

export class VehicleSummaryView {
  @ApiProperty()
  id!: string;

  @ApiProperty()
  plateNumber!: string;

  @ApiProperty()
  model!: string;

  @ApiProperty()
  status!: string;

  @ApiProperty({ type: VehicleSummaryTypeView, nullable: true })
  type!: VehicleSummaryTypeView | null;

  @ApiProperty()
  lastOdometer!: number;

  @ApiProperty()
  vmmsOdometer!: number;

  @ApiProperty()
  retirementPending!: boolean;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lastRepairAt!: Date | null;

  @ApiProperty({ type: VehicleSummaryDriverView, nullable: true })
  lastDriver!: VehicleSummaryDriverView | null;

  @ApiProperty({ type: VehicleSummaryOpenTicketView, nullable: true })
  openTicket!: VehicleSummaryOpenTicketView | null;

  @ApiProperty({ type: [VehicleSummaryRecurringIssueView] })
  recurringIssues!: VehicleSummaryRecurringIssueView[];

  @ApiProperty()
  repeatWindowDays!: number;

  @ApiProperty({ type: [VehicleSummaryRecentRepairView] })
  recentRepairs!: VehicleSummaryRecentRepairView[];

  @ApiProperty({ type: [VehicleSummaryCommonIssueView] })
  commonIssues!: VehicleSummaryCommonIssueView[];
}
