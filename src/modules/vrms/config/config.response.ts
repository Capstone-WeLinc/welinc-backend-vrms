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
