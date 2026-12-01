import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDate } from 'class-validator';

// Spec 0037, API surface: PUT /vrms/repairs/:id/seen
export class TicketSeenDto {
  @ApiProperty({
    description:
      'The time of the newest timeline entry the page has loaded. More than 5 s ahead of the server clock answers 400.',
  })
  @Type(() => Date)
  @IsDate()
  upTo: Date;
}
