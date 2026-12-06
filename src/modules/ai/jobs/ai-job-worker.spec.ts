import type { AiJob } from '@prisma/client';
import { FakeSettings } from '../../../settings/settings.fake';
import { AiGateway, AiPausedError } from '../ai-gateway.service';
import type { AiJobQueue } from './ai-job-queue';
import { AiJobWorker } from './ai-job-worker';

// covers: spec 0042 AC-6 (the worker; the queue itself is in ai-job-queue.db.spec.ts)

const job = { id: 'j1', kind: 'SUGGEST', repairTicketId: 't1' } as AiJob;

function setup(enabled = true) {
  const queue = {
    claim: jest.fn().mockResolvedValueOnce(job).mockResolvedValue(null),
    finish: jest.fn(),
    defer: jest.fn(),
    fail: jest.fn().mockResolvedValue(false),
  };
  const worker = new AiJobWorker(
    queue as unknown as AiJobQueue,
    { enabled, longestCallMs: 1 } as AiGateway,
    new FakeSettings(),
  );
  const handler = jest.fn().mockResolvedValue(undefined);
  worker.register('SUGGEST', handler);
  return { worker, queue, handler };
}

describe('AiJobWorker', () => {
  it('runs a claimed job and finishes it', async () => {
    const { worker, queue, handler } = setup();
    await worker.tick();
    expect(handler).toHaveBeenCalledWith(job);
    expect(queue.finish).toHaveBeenCalledWith(job);
  });

  it('waits out a pause without using a try', async () => {
    const { worker, queue, handler } = setup();
    const until = new Date();
    handler.mockRejectedValue(new AiPausedError(until));
    await worker.tick();
    expect(queue.defer).toHaveBeenCalledWith(job, until);
    expect(queue.fail).not.toHaveBeenCalled();
  });

  it('records a failed try', async () => {
    const { worker, queue, handler } = setup();
    handler.mockRejectedValue(new Error('boom'));
    await worker.tick();
    expect(queue.fail).toHaveBeenCalledWith(job, 'boom');
    expect(queue.finish).not.toHaveBeenCalled();
  });

  it('claims nothing while AI is off', async () => {
    const { worker, queue } = setup(false);
    await worker.tick();
    expect(queue.claim).not.toHaveBeenCalled();
  });
});
