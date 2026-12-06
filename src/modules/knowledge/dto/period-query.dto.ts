import { IsIn, IsOptional } from 'class-validator';

// Spec 0044 AC-17: 90 days, 12 months (default) or all time
export class PeriodQueryDto {
  @IsOptional()
  @IsIn(['90d', '12m', 'all'])
  period?: '90d' | '12m' | 'all';
}
