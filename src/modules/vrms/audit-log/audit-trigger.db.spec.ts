import { randomUUID } from 'node:crypto';
import pg from 'pg';

// covers: spec 0045 AC-24. Needs a real Postgres with every migration applied:
// set AI_JOBS_DB_URL to a throwaway database. Skipped otherwise.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('audit_logs append only trigger (spec 0045, AC-24)', () => {
  let client: pg.Client;
  const id = randomUUID();
  const person = randomUUID();

  beforeAll(async () => {
    client = new pg.Client({ connectionString: url });
    await client.connect();
    await client.query(
      `INSERT INTO audit_logs (id, action, changes, actor_user_id, actor_name, actor_email)
       VALUES ($1, 'REPORT_EXPORTED', '[]'::jsonb, $2, 'Trigger Test', 'trigger@welinc.com')`,
      [id, person],
    );
  });

  afterAll(async () => {
    await client.query('ALTER TABLE audit_logs DISABLE TRIGGER USER');
    await client.query('DELETE FROM audit_logs WHERE id = $1', [id]);
    await client.query('ALTER TABLE audit_logs ENABLE TRIGGER USER');
    await client.end();
  });

  it('lets an erasure rewrite a row about no ticket', async () => {
    await client.query('BEGIN');
    await client.query("SELECT set_config('vrms.erasure', 'on', true)");
    await client.query(
      `UPDATE audit_logs SET actor_name = 'Deleted user', actor_email = NULL WHERE id = $1`,
      [id],
    );
    await client.query('COMMIT');
    const { rows } = await client.query<{ actor_name: string }>(
      'SELECT actor_name FROM audit_logs WHERE id = $1',
      [id],
    );
    expect(rows[0]?.actor_name).toBe('Deleted user');
  });

  it.each([
    ['UPDATE', `UPDATE audit_logs SET note = 'changed' WHERE id = $1`],
    ['DELETE', 'DELETE FROM audit_logs WHERE id = $1'],
  ])('still refuses a plain %s', async (_name, sql) => {
    await expect(client.query(sql, [id])).rejects.toThrow(
      'audit_logs is append only',
    );
  });

  it('still refuses TRUNCATE', async () => {
    await expect(client.query('TRUNCATE audit_logs')).rejects.toThrow(
      'audit_logs is append only',
    );
  });
});
