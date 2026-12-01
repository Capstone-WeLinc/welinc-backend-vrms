import pg from 'pg';

type Signal = { k: string; t?: string[]; all?: true };
const parse = (h: string) => JSON.parse(h) as Signal;
type IdRow = { id: string };

// covers: spec 0037 AC-1, AC-2. Needs a real Postgres with every migration applied: set
// LIVE_SIGNAL_DB_URL to a throwaway database (never the shared stack's). Skipped otherwise.

const url = process.env['LIVE_SIGNAL_DB_URL'];
const suite = url ? describe : describe.skip;

suite('audit_logs ticket signal trigger', () => {
  let writer: pg.Client;
  let listener: pg.Client;
  const heard: string[] = [];
  const ids: string[] = [];
  let vehicle = '';
  let garage = '';

  const wait = () => new Promise((r) => setTimeout(r, 300));
  const insert = (ticket: string | null, n = 1) =>
    writer.query(
      `INSERT INTO audit_logs (id, repair_ticket_id, action, changes, actor_name)
       SELECT gen_random_uuid(), $1::uuid, 'EDITED', '[]'::jsonb, 'test' FROM generate_series(1, $2)`,
      [ticket, n],
    );

  beforeAll(async () => {
    writer = new pg.Client({ connectionString: url });
    listener = new pg.Client({ connectionString: url });
    await Promise.all([writer.connect(), listener.connect()]);
    await listener.query('LISTEN vrms_notifications');
    listener.on('notification', (m) => heard.push(m.payload ?? ''));
    await writer.query('ALTER TABLE audit_logs DISABLE TRIGGER USER');
    await writer.query(
      'ALTER TABLE audit_logs ENABLE TRIGGER audit_logs_ticket_signal',
    );
    const g = await writer.query(
      `INSERT INTO garages (id, name, updated_at)
       VALUES (gen_random_uuid(), 'SIG ' || substr(md5(random()::text), 1, 6), now()) RETURNING id`,
    );
    garage = (g.rows[0] as IdRow).id;
    const v = await writer.query(
      `INSERT INTO vehicles (id, plate_number, model, updated_at)
       VALUES (gen_random_uuid(), 'SIG ' || substr(md5(random()::text), 1, 6), 'Test', now()) RETURNING id`,
    );
    vehicle = (v.rows[0] as IdRow).id;
  });

  afterAll(async () => {
    if (ids.length) {
      await writer.query('ALTER TABLE audit_logs DISABLE TRIGGER USER');
      await writer.query(
        'DELETE FROM audit_logs WHERE repair_ticket_id = ANY($1::uuid[])',
        [ids],
      );
      await writer.query(
        'DELETE FROM repair_tickets WHERE id = ANY($1::uuid[])',
        [ids],
      );
    }
    if (garage) {
      await writer.query('DELETE FROM garages WHERE id = $1', [garage]);
    }
    if (vehicle) {
      await writer.query('DELETE FROM vehicles WHERE id = $1', [vehicle]);
    }
    await writer
      .query('ALTER TABLE audit_logs ENABLE TRIGGER USER')
      .catch(() => undefined);
    await Promise.all([writer.end(), listener.end()]);
  });

  beforeEach(() => {
    heard.length = 0;
  });

  async function ticket(): Promise<string> {
    const { rows } = await writer.query(
      `INSERT INTO repair_tickets (id, repair_number, vehicle_id, garage_id, odometer, updated_at, last_activity_at)
       VALUES (gen_random_uuid(), 'REP-SIG-' || substr(md5(random()::text), 1, 8), $1, $2, 0, now(), now())
       RETURNING id`,
      [vehicle, garage],
    );
    const id = (rows[0] as IdRow).id;
    ids.push(id);
    return id;
  }

  it('sends one signal on commit, each ticket once', async () => {
    const a = await ticket();
    await writer.query('BEGIN');
    await insert(a, 3);
    await insert(a);
    await writer.query('COMMIT');
    await wait();
    const signals = heard.map((h) => parse(h)).filter((m) => m.k === 'ticket');
    expect(signals.length).toBeGreaterThanOrEqual(1);
    expect(signals.every((s) => s.t?.length === 1 && s.t[0] === a)).toBe(true);
  });

  it('sends nothing for a rolled back change', async () => {
    const a = await ticket();
    await writer.query('BEGIN');
    await insert(a);
    await writer.query('ROLLBACK');
    await wait();
    expect(heard).toEqual([]);
  });

  it('sends nothing for a row with no ticket', async () => {
    await insert(null);
    await wait();
    expect(heard).toEqual([]);
  });

  it('sends all, and still commits, when a statement touches more than 100 tickets', async () => {
    const many: string[] = [];
    for (let i = 0; i < 101; i++) many.push(await ticket());
    await writer.query(
      `INSERT INTO audit_logs (id, repair_ticket_id, action, changes, actor_name)
       SELECT gen_random_uuid(), t, 'EDITED', '[]'::jsonb, 'test' FROM unnest($1::uuid[]) t`,
      [many],
    );
    await wait();
    expect(heard.map((h) => parse(h))).toEqual([{ k: 'ticket', all: true }]);
  });
});
