import type { ConfigService } from '@nestjs/config';
import { firstValueFrom, take, toArray } from 'rxjs';
import type { Env } from '../../config/env';
import { NotificationBus, type BusEvent } from './notification-bus';
import { openStream } from './notification-stream';
import { queueMessage } from './notify-channel';

// covers: spec 0037 AC-4 (the bus hands ticket and queue messages to every stream; the stream sends
// ids only and creates no bell item)

const bus = () => new NotificationBus({} as ConfigService<Env, true>);

describe('live signals on the bus', () => {
  it('hands a ticket message to every open stream, whoever it is for', () => {
    const b = bus();
    const heard: Record<string, BusEvent[]> = { a: [], b: [] };
    b.subscribe('a', (e) => heard['a'].push(e));
    b.subscribe('b', (e) => heard['b'].push(e));
    b.dispatch({ k: 'ticket', t: ['t1'] });
    b.dispatch({ k: 'ticket', all: true });
    b.dispatch(queueMessage('referrals'));
    expect(heard['a']).toHaveLength(3);
    expect(heard['b']).toEqual(heard['a']);
  });
});

describe('live signals on the stream', () => {
  const run = async (event: BusEvent) => {
    const b = bus();
    const stream = openStream({
      userId: 'u1',
      lifetimeMs: 60_000,
      bus: b,
      inbox: { counts: () => Promise.reject(new Error('no counts')) } as never,
      prisma: {} as never,
    });
    const first = firstValueFrom(stream.pipe(take(1), toArray()));
    b.dispatch(event as never);
    return first;
  };

  it('sends ticket ids only', async () => {
    const [sent] = await run({ k: 'ticket', t: ['t1', 't2'] });
    expect(sent).toEqual({ type: 'ticket', data: { ids: ['t1', 't2'] } });
  });

  it('sends all when there are too many to list', async () => {
    const [sent] = await run({ k: 'ticket', all: true });
    expect(sent).toEqual({ type: 'ticket', data: { all: true } });
  });

  it('sends the queue name', async () => {
    const [sent] = await run(queueMessage('deliveries'));
    expect(sent).toEqual({ type: 'queue', data: { q: 'deliveries' } });
  });
});
