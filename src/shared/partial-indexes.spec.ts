import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// covers: spec 0034 (the drift guard). Prisma can't describe a partial index, so these live only in
// raw SQL in their migrations. A later generated migration could drop one without anyone noticing;
// this test fails when a migration drops one after its last create (a migration may drop and
// create one again on purpose, as before_after_photos does).

const MIGRATIONS = join(__dirname, '..', '..', 'prisma', 'migrations');

/** Each raw SQL partial index and the migration that last creates it. */
const PARTIAL_INDEXES = [
  {
    name: 'attachments_live_sha256_key',
    in: '20261102120000_before_after_photos',
  },
  { name: 'attachments_purge_due_idx', in: '20261101140000_attachments' },
  { name: 'notifications_unread_idx', in: '20261202000000_notifications' },
  {
    name: 'transfer_requests_one_pending',
    in: '20261203000000_transfer_requests',
  },
  { name: 'outsourced_jobs_one_open', in: '20261205000000_outsourced_jobs' },
  // Spec 0041
  { name: 'report_subscriptions_due_idx', in: '20261209010000_saved_reports' },
  // Spec 0042
  { name: 'ai_jobs_one_pending', in: '20261210100000_ai_repair_suggestions' },
  { name: 'ai_jobs_one_running', in: '20261210100000_ai_repair_suggestions' },
  {
    name: 'ai_issue_suggestions_one_current',
    in: '20261210100000_ai_repair_suggestions',
  },
  // Spec 0039, AC-2
  { name: 'time_entries_one_running', in: '20261211000000_mechanic_time_log' },
];

/** Raw SQL expression indexes: no WHERE, but Prisma can't describe them either. */
const EXPRESSION_INDEXES = [
  { name: 'saved_reports_owner_name', in: '20261209010000_saved_reports' },
];

const folders = readdirSync(MIGRATIONS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();

const sql = (folder: string) =>
  readFileSync(join(MIGRATIONS, folder, 'migration.sql'), 'utf8');

describe('raw SQL partial indexes (spec 0034)', () => {
  it.each(PARTIAL_INDEXES)(
    '$name is last created where the list says',
    (index) => {
      const creates = new RegExp(
        `CREATE (UNIQUE )?INDEX "${index.name}"[^;]+WHERE`,
      );
      expect(sql(index.in)).toMatch(creates);
      expect(
        folders.filter((f) => f > index.in && creates.test(sql(f))),
      ).toEqual([]);
    },
  );

  it.each(PARTIAL_INDEXES)(
    '$name is never dropped by a later migration',
    (index) => {
      const later = folders.filter((f) => f > index.in);
      const dropping = later.filter((f) =>
        new RegExp(`DROP INDEX[^;]*"${index.name}"`).test(sql(f)),
      );
      expect(dropping).toEqual([]);
    },
  );

  it.each(EXPRESSION_INDEXES)(
    '$name is created and never dropped later (spec 0041)',
    (index) => {
      expect(sql(index.in)).toMatch(
        new RegExp(`CREATE UNIQUE INDEX "${index.name}"`),
      );
      const dropping = folders
        .filter((f) => f > index.in)
        .filter((f) =>
          new RegExp(`DROP INDEX[^;]*"${index.name}"`).test(sql(f)),
        );
      expect(dropping).toEqual([]);
    },
  );
});
