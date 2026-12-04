import { ApiProperty } from '@nestjs/swagger';
import { RepairStatus } from '@prisma/client';
import { RELEASABLE_STATUSES } from '../../vrms/ticket-statuses';

/** One repair job the person still holds (suite spec 0021, AC-8). */
export class OpenJobView {
  @ApiProperty({
    format: 'uuid',
    description: "The ticket's id, for the VRMS link",
  })
  id!: string;

  @ApiProperty({ example: 'REP-20261127-0007' })
  number!: string;

  @ApiProperty({ example: 'NAB 1234' })
  plate!: string;

  @ApiProperty({ enum: RELEASABLE_STATUSES, enumName: 'OpenJobStatus' })
  status!: RepairStatus;
}

export class OpenWorkResponse {
  @ApiProperty({
    description: 'How many jobs they hold; 0 for someone VRMS does not know',
  })
  total!: number;

  @ApiProperty({
    type: OpenJobView,
    isArray: true,
    description: 'Oldest first',
  })
  jobs!: OpenJobView[];
}
