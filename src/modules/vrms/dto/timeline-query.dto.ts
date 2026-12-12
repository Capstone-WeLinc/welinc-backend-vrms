import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { AUDIT_CATEGORIES, type AuditCategory } from '../audit-events';

/** A comma list or a repeated parameter as a trimmed, de-duplicated list. */
export function commaList({ value }: { value: unknown }): string[] | undefined {
  if (value == null) return undefined;
  const raw = (Array.isArray(value) ? value : [value]).flatMap((v) =>
    String(v).split(','),
  );
  return [...new Set(raw.map((v) => v.trim()).filter(Boolean))];
}

/** Spec 0036: one ticket's timeline, filtered by the seven audit categories. */
export class TimelineQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  // Opaque position from the previous page's nextCursor
  @IsOptional()
  @IsString()
  @MaxLength(200)
  cursor?: string;

  @IsOptional()
  @Transform(commaList)
  @ArrayMaxSize(AUDIT_CATEGORIES.length, {
    message: `categories accepts at most ${AUDIT_CATEGORIES.length} values`,
  })
  @IsIn(AUDIT_CATEGORIES, {
    each: true,
    message: `categories must be one of: ${AUDIT_CATEGORIES.join(', ')}`,
  })
  categories?: AuditCategory[];
}
