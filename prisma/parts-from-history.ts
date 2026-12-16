import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { partsFromHistory } from '../src/modules/vrms/parts/parts-from-history';

// Spec 0051, AC-15: `npm run parts:from-history` lists the unlinked part names used on at least
// 2 tickets (a dry run); `-- --apply` adds them to the Parts list and links their rows.

const apply = process.argv.includes('--apply');
const pool = new pg.Pool({ connectionString: process.env['DATABASE_URL'] });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

async function main() {
  const result = await partsFromHistory(prisma, apply);
  for (const n of result.found) {
    console.log(`${n.tickets}\t${n.name}`);
  }
  for (const n of result.tooLong) {
    console.log(`Skipped, over 100 characters: ${n.name}`);
  }
  for (const n of result.retired) {
    console.log(`Skipped, on the list but retired: ${n.name}`);
  }
  if (!apply) {
    console.log(
      `Dry run: ${result.found.length} names. Run with -- --apply to add them.`,
    );
    return;
  }
  console.log(
    `Added ${result.created.length} parts, linked ${result.linked} lines.`,
  );
}

main()
  .catch((e) => {
    console.error('parts:from-history failed:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await pool.end();
  });
