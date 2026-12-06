import { IsIn, IsOptional, Matches } from 'class-validator';

// Spec 0044 AC-17: a preset (12 months by default) or a custom range of Asia/Manila days.
export const PERIODS = ['30d', '90d', '3m', '12m', 'ytd', 'all'] as const;

export class PeriodQueryDto {
  @IsOptional()
  @IsIn(PERIODS)
  period?: (typeof PERIODS)[number];
}

export class UsageQueryDto extends PeriodQueryDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from must be YYYY-MM-DD' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to must be YYYY-MM-DD' })
  to?: string;
}
