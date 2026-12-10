/**
 * The model as people read it, in TypeScript: the same rule as `MAKE_MODEL` in
 * `reports/report-definitions/ticket-sql.ts`. Some models already start with the make
 * ("Isuzu Forward FRR"), so the make is added only when missing.
 */
export function makeModel(make: string | null, model: string): string {
  if (make && model.toLowerCase().startsWith(make.toLowerCase())) return model;
  return [make, model].filter((part) => !!part).join(' ');
}
