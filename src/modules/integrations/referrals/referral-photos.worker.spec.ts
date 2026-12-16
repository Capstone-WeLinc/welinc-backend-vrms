import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../config/env';
import {
  type AttachmentsService,
  UnusablePhotoError,
} from '../../attachments/attachments.service';
import type { ServiceTokens } from '../service-tokens';
import type { ClaimedPhoto, ReferralPhotoStore } from './referral-photo-store';
import type { PhotoUpdate } from './referral-photo-rule';
import { ReferralPhotoWorker } from './referral-photos.worker';
import { VmmsPhotoClient } from './vmms-photo.client';

// covers: spec 0052 AC-10, AC-11 and AC-13 (route 18's call, and what each answer does to the row)

const now = new Date('2026-12-16T01:00:00Z');
const photo = (n = 1): ClaimedPhoto => ({
  id: `p${n}`,
  referralId: 'r1',
  vmmsPhotoId: `v${n}`,
  fileName: 'pads.jpg',
  attempts: 1,
  firstAttemptAt: now,
});

function setup(
  answer: () => Promise<Response>,
  opts: { rows?: ClaimedPhoto[]; store?: () => Promise<unknown> } = {},
) {
  const rows = opts.rows ?? [photo()];
  const settled: { id: string; update: PhotoUpdate }[] = [];
  const store = {
    claim: jest.fn(() => Promise.resolve(rows.shift() ?? null)),
    settle: jest.fn((row: ClaimedPhoto, update: PhotoUpdate) => {
      settled.push({ id: row.id, update });
      return Promise.resolve();
    }),
    copied: jest.fn(() => Promise.resolve()),
  };
  const client = {
    token: jest.fn(() => Promise.resolve('svc-token')),
    drop: jest.fn(),
  };
  const tokens = { for: jest.fn(() => client) };
  const fetchFn = jest.fn(answer);
  const attachments = {
    limits: () => ({ maxFileMb: 1 }),
    storeReferralPhoto: jest.fn(
      opts.store ?? (() => Promise.resolve({ storageKey: 'k' })),
    ),
  };
  const worker = new ReferralPhotoWorker(
    store as unknown as ReferralPhotoStore,
    new VmmsPhotoClient(
      tokens as unknown as ServiceTokens,
      { get: () => 'http://api-gateway:3000/' } as unknown as ConfigService<
        Env,
        true
      >,
      fetchFn,
    ),
    attachments as unknown as AttachmentsService,
  );
  const run = () => worker.copyDue(undefined, () => now);
  return { run, store, client, tokens, fetchFn, settled, attachments };
}

const reply =
  (status: number, body: string | Buffer = '') =>
  () =>
    Promise.resolve(
      new Response(typeof body === 'string' ? body : new Uint8Array(body), {
        status,
      }),
    );

describe('ReferralPhotoWorker.copyDue', () => {
  it('fetches the photo from route 18 with the service token, stores it and marks it copied', async () => {
    const t = setup(reply(200, 'bytes'));
    await t.run();
    expect(t.tokens.for).toHaveBeenCalledWith(
      'VMMS',
      'repair.referral-photo.read',
    );
    const [url, init] = t.fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe(
      'http://api-gateway:3000/vmms/integrations/vrms/repair-referrals/r1/photos/v1',
    );
    expect(init.headers).toEqual({ authorization: 'Bearer svc-token' });
    expect(t.attachments.storeReferralPhoto).toHaveBeenCalledWith({
      referralId: 'r1',
      photoId: 'p1',
      fileName: 'pads.jpg',
      bytes: Buffer.from('bytes'),
    });
    expect(t.store.copied).toHaveBeenCalledTimes(1);
    expect(t.settled).toEqual([]);
  });

  it('keeps a photo waiting on a 503, and drops the token on a 401', async () => {
    const down = setup(reply(503));
    await down.run();
    expect(down.settled[0].update.state).toBe('PENDING');
    expect(down.client.drop).not.toHaveBeenCalled();
    const refused = setup(reply(401));
    await refused.run();
    expect(refused.settled[0].update.state).toBe('PENDING');
    expect(refused.client.drop).toHaveBeenCalledTimes(1);
  });

  it('skips a file over the size limit and one the rebuild refuses', async () => {
    const large = setup(reply(200, Buffer.alloc(1024 * 1024 + 1)));
    await large.run();
    expect(large.settled[0].update).toMatchObject({
      state: 'SKIPPED',
      lastError: 'FILE_TOO_LARGE',
    });
    expect(large.attachments.storeReferralPhoto).not.toHaveBeenCalled();
    const pdf = setup(reply(200, '%PDF-'), {
      store: () =>
        Promise.reject(new UnusablePhotoError('FILE_TYPE_NOT_ALLOWED')),
    });
    await pdf.run();
    expect(pdf.settled[0].update.state).toBe('SKIPPED');
  });

  it('tries again when VRMS storage is away, and goes on with the other photos', async () => {
    let calls = 0;
    const t = setup(reply(200, 'bytes'), {
      rows: [photo(1), photo(2), photo(3), photo(4), photo(5)],
      store: () =>
        ++calls === 1
          ? Promise.reject(new Error('storage away'))
          : Promise.resolve({ storageKey: 'k' }),
    });
    await t.run();
    expect(t.settled).toHaveLength(1);
    expect(t.settled[0].update.state).toBe('PENDING');
    expect(t.store.copied).toHaveBeenCalledTimes(4);
  });
});
