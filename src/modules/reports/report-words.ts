import type { PrismaService } from '../../shared/prisma.service';
import type { ReportContext, ReportDefinition } from './report-types';
import { MAKE_MODEL, MODEL_KEY } from './report-definitions/ticket-sql';
import { codeLabel, manilaDate } from './writers/format';

// Spec 0041, AC-20, AC-23 and AC-25: the filters in words (About sheet, PDF header, audit row)
// and the file name.

const DAY_MS = 86_400_000;

const lastDay = (to: Date) =>
  manilaDate(new Date(to.getTime() - DAY_MS).toISOString());

export function fileName(
  def: ReportDefinition,
  ctx: ReportContext,
  ext: string,
  savedName?: string,
): string {
  const when = ctx.period
    ? `${manilaDate(ctx.period.from.toISOString())}_to_${lastDay(ctx.period.to)}`
    : manilaDate(ctx.now.toISOString());
  // AC-23: a saved report's file carries its name
  const slug = savedName
    ?.toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `vrms_${slug || def.key}_${when}.${ext}`;
}

type Names = (ids: string[]) => Promise<string[]>;

const FILTER_LABELS: Record<string, string> = {
  dueResult: 'Due result',
  repeatRepair: 'Comeback',
  fixedFirstTime: 'Fixed first time',
};

export async function filtersInWords(
  prisma: PrismaService,
  def: ReportDefinition,
  ctx: ReportContext,
): Promise<string> {
  const lookups: Record<string, [string, Names]> = {
    garageId: [
      'Garage',
      async (id) =>
        (
          await prisma.garage.findMany({
            where: { id: { in: id } },
            select: { name: true },
          })
        ).map((r) => r.name),
    ],
    vehicleId: [
      'Vehicle',
      async (id) =>
        (
          await prisma.vehicle.findMany({
            where: { id: { in: id } },
            select: { plateNumber: true },
          })
        ).map((r) => r.plateNumber),
    ],
    mechanicId: [
      'Mechanic',
      async (id) =>
        (
          await prisma.mechanic.findMany({
            where: { id: { in: id } },
            select: { name: true },
          })
        ).map((r) => r.name),
    ],
    categoryId: [
      'Issue type',
      async (id) =>
        (
          await prisma.issueCategory.findMany({
            where: { id: { in: id } },
            select: { name: true },
          })
        ).map((r) => r.name),
    ],
    // Spec 0051, AC-19: the most common spelling of each model key
    model: [
      'Truck model',
      async (keys) => {
        const rows = await prisma.$queryRaw<{ name: string }[]>`
          SELECT mode() WITHIN GROUP (ORDER BY ${MAKE_MODEL}) AS name
          FROM vehicles v
          WHERE ${MODEL_KEY} = ANY(${keys}::text[])
          GROUP BY ${MODEL_KEY}`;
        return rows.map((r) => r.name);
      },
    ],
    shopId: [
      'Shop',
      async (id) =>
        (
          await prisma.outsourcedJob.findMany({
            where: { vmmsProviderId: { in: id } },
            distinct: ['vmmsProviderId'],
            select: { shopName: true },
          })
        ).map((r) => r.shopName),
    ],
    reasonId: [
      'Reason',
      async (id) =>
        // Spec 0049, AC-24: the Holds report's reason is a hold reason
        def.key === 'holds'
          ? (
              await prisma.lookupValue.findMany({
                where: { id: { in: id } },
                select: { name: true },
              })
            ).map((r) => r.name)
          : (
              await prisma.outsourcedJob.findMany({
                where: { reasonId: { in: id } },
                distinct: ['reasonId'],
                select: { reasonName: true },
              })
            ).map((r) => r.reasonName),
    ],
    verifiedBy: [
      'Verified by',
      async (id) =>
        (
          await prisma.repairTicket.findMany({
            where: { verifiedByUserId: { in: id } },
            distinct: ['verifiedByUserId'],
            select: { verifiedByName: true },
          })
        ).map((r) => r.verifiedByName ?? 'Unknown'),
    ],
  };

  const parts: string[] = [];
  if (ctx.period) {
    const basis =
      def.key === 'repair-tickets' ? ctx.dateBy : (def.dateBasis as string);
    parts.push(
      `${codeLabel(basis)} date ${manilaDate(ctx.period.from.toISOString())} to ${lastDay(ctx.period.to)}`,
    );
  } else {
    parts.push(`As of ${manilaDate(ctx.now.toISOString())}`);
  }
  if (def.filters.includes('group')) parts.push(`Grouped by ${ctx.group}`);
  for (const [name, values] of Object.entries(ctx.filters)) {
    if (!values) continue;
    const lookup = lookups[name];
    if (lookup) {
      const names = await lookup[1](values);
      parts.push(`${lookup[0]}: ${names.join(', ') || 'no match'}`);
    } else {
      const label = FILTER_LABELS[name] ?? codeLabel(name);
      parts.push(`${label}: ${values.map(codeLabel).join(', ')}`);
    }
  }
  return parts.join('; ');
}
