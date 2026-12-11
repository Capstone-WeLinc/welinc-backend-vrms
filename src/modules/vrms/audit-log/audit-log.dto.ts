import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { AUDIT_ROLE_RE } from '../audit-events';

/** A comma list (or a repeated parameter) as a list: trimmed, no empty items, no duplicates. */
function commaList({ value }: { value: unknown }): string[] | undefined {
  if (value == null) return undefined;
  const raw = (Array.isArray(value) ? value : [value]).flatMap((v) =>
    String(v).split(','),
  );
  return [...new Set(raw.map((v) => v.trim()).filter(Boolean))];
}

const PERSON_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|SYSTEM|VMMS|BMS)$/i;
const CODE_RE = /^[A-Z][A-Z0-9_]{1,49}$/;

/**
 * Spec 0045, Filters. A well formed value the server doesn't know matches nothing; only a badly
 * formed one is refused.
 */
export class AuditFiltersDto {
  @IsString()
  from: string;

  @IsString()
  to: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;

  @IsOptional()
  @Transform(commaList)
  @ArrayMaxSize(50)
  @Matches(PERSON_RE, {
    each: true,
    message: 'people takes user ids, SYSTEM, VMMS or BMS',
  })
  people?: string[];

  @IsOptional()
  @Transform(commaList)
  @ArrayMaxSize(80)
  @Matches(CODE_RE, {
    each: true,
    message: 'change takes category or action codes',
  })
  change?: string[];

  @IsOptional()
  @Matches(AUDIT_ROLE_RE, { message: 'role must be a VRMS role code' })
  role?: string;

  @IsOptional()
  @IsUUID()
  garageId?: string;

  @IsOptional()
  @IsUUID()
  vehicleId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  ticket?: string;

  @IsOptional()
  @Matches(/^[a-z]{1,20}$/, { message: 'field must be a field key' })
  field?: string;

  @IsOptional()
  @IsIn(['yes', 'no'])
  reason?: 'yes' | 'no';
}

/** QA: the export's file kind; CSV when absent. */
export class AuditExportQueryDto extends AuditFiltersDto {
  @IsOptional()
  @IsIn(['csv', 'pdf'], { message: 'format is csv or pdf.' })
  format?: 'csv' | 'pdf';
}

export class AuditListQueryDto extends AuditFiltersDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class AuditChoicesQueryDto {
  @IsOptional()
  @IsUUID()
  garageId?: string;
}
