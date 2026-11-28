import { Prisma } from '@prisma/client';

// Spec 0031, Fan out: the one Postgres channel every replica LISTENs on. Postgres delivers a
// pg_notify sent inside a transaction only after it commits, so a rolled back change sends nothing.

export const NOTIFY_CHANNEL = 'vrms_notifications';

/** Postgres refuses payloads of 8000 bytes or more; chunks stay under this. */
export const PAYLOAD_LIMIT = 7000;

/** Who a message is for: a map of person id to item ids, every person, or a list of people. */
export type ChannelMessage =
  | { k: 'new'; u: Record<string, string[]> }
  | { k: 'read'; u: string; ids?: string[]; ticketId?: string; all?: true }
  | { k: 'unread'; u: string; id: string }
  | { k: 'perm'; u: '*' | string[] };

type Sql = Pick<Prisma.TransactionClient, '$executeRaw'>;

/** Splits a `new` message so each payload stays under the limit. */
export function chunkNew(byUser: Record<string, string[]>): ChannelMessage[] {
  const out: ChannelMessage[] = [];
  let current: Record<string, string[]> = {};
  let size = 0;
  const flush = () => {
    if (Object.keys(current).length) out.push({ k: 'new', u: current });
    current = {};
    size = 0;
  };
  for (const [user, ids] of Object.entries(byUser)) {
    // A uuid plus quotes and a comma is 39 bytes; one person never has thousands in one action
    for (let i = 0; i < ids.length; i += 100) {
      const part = ids.slice(i, i + 100);
      const cost = JSON.stringify({ [user]: part }).length;
      if (size + cost > PAYLOAD_LIMIT - 40) flush();
      current[user] = [...(current[user] ?? []), ...part];
      size += cost;
    }
  }
  flush();
  return out;
}

/** Sends messages on the channel, in the caller's transaction when given one. */
export async function publish(sql: Sql, messages: ChannelMessage[]) {
  for (const message of messages) {
    await sql.$executeRaw`SELECT pg_notify(${NOTIFY_CHANNEL}, ${JSON.stringify(message)})`;
  }
}
