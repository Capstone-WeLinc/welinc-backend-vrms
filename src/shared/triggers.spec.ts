import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// covers: spec 0037 (the drift guard). Prisma can't describe a trigger, so the audit_logs signal
// lives only in raw SQL. This fails when a later migration drops it or its function.

const MIGRATIONS = join(__dirname, '..', '..', 'prisma', 'migrations');
const CREATED_IN = '20261204000000_live_ticket_updates';

const folders = readdirSync(MIGRATIONS, { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => d.name)
  .sort();
const sql = (folder: string) =>
  readFileSync(join(MIGRATIONS, folder, 'migration.sql'), 'utf8');

describe('raw SQL triggers (spec 0037)', () => {
  it('audit_logs_ticket_signal is created once, as a statement trigger', () => {
    const text = sql(CREATED_IN);
    expect(text).toMatch(
      /CREATE TRIGGER audit_logs_ticket_signal\s+AFTER INSERT ON audit_logs\s+REFERENCING NEW TABLE AS new_rows\s+FOR EACH STATEMENT/,
    );
    expect(
      folders.filter((f) =>
        /CREATE TRIGGER audit_logs_ticket_signal/.test(sql(f)),
      ),
    ).toEqual([CREATED_IN]);
  });

  it('no later migration drops the trigger or its function', () => {
    const dropping = folders
      .filter((f) => f > CREATED_IN)
      .filter((f) =>
        /DROP (TRIGGER|FUNCTION)[^;]*audit_logs_ticket_signal/.test(sql(f)),
      );
    expect(dropping).toEqual([]);
  });
});

// Spec 0049, AC-3: one open hold per ticket is a partial unique index Prisma can't describe
describe('raw SQL indexes (spec 0049)', () => {
  const HOLDS_IN = '20261214000000_ticket_holds';

  it('ticket_holds_one_open is created once, partial on ended_at IS NULL', () => {
    expect(sql(HOLDS_IN)).toMatch(
      /CREATE UNIQUE INDEX "ticket_holds_one_open" ON "ticket_holds" \("repair_ticket_id"\) WHERE "ended_at" IS NULL/,
    );
    expect(
      folders.filter(
        (f) => /ticket_holds_one_open/.test(sql(f)) && f !== HOLDS_IN,
      ),
    ).toEqual([]);
  });

  it('no later migration drops it', () => {
    const dropping = folders
      .filter((f) => f > HOLDS_IN)
      .filter((f) => /DROP INDEX[^;]*ticket_holds_one_open/.test(sql(f)));
    expect(dropping).toEqual([]);
  });
});
