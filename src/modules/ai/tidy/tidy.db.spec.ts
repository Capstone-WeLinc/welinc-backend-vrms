import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { FakeSettings } from '../../../settings/settings.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import { fillOriginalOnClose, markTidyOnSend } from '../../vrms/fix-note-tidy';
import { AiGateway } from '../ai-gateway.service';
import { AiPauseService } from '../ai-pause.service';
import { AiProviderError } from '../ai-provider';
import { FakeAiProvider } from '../ai-provider.fake';
import { AiJobQueue } from '../jobs/ai-job-queue';
import type { AiJobWorker } from '../jobs/ai-job-worker';
import { noteHash } from './tidy-rules';
import { TidyService } from './tidy.service';

// covers: spec 0042 AC-21, AC-23, AC-24. Needs a real Postgres with every migration applied:
// set AI_JOBS_DB_URL to a throwaway database. Skipped otherwise.

const url = process.env['AI_JOBS_DB_URL'];
const suite = url ? describe : describe.skip;

suite('fix note tidy', () => {
  let db: PrismaClient;
  let provider: FakeAiProvider;
  let queue: AiJobQueue;
  let service: TidyService;
  const tag = Math.random().toString(36).slice(2, 8).toUpperCase();
  const ids = { garage: '', vehicle: '', ticket: '', a: '', b: '' };
  const issue = (id: string) =>
    db.repairIssue.findUniqueOrThrow({ where: { id } });
  const send = (on = true) =>
    db.$transaction((tx) => markTidyOnSend(tx, ids.ticket, on));
  const runJob = async () => {
    const job = await queue.claim(['TIDY'], new Date(Date.now() + 1000));
    await service.runJob(job!);
    await queue.finish(job!);
  };

  beforeAll(async () => {
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
    const prisma = db as unknown as PrismaService;
    const settings = new FakeSettings();
    provider = new FakeAiProvider();
    const ai = new AiGateway(
      prisma,
      settings,
      new AiPauseService(prisma, settings),
      provider,
    );
    queue = new AiJobQueue(prisma);
    service = new TidyService(prisma, settings, ai, {
      register: () => undefined,
    } as unknown as AiJobWorker);
    ids.garage = (await db.garage.create({ data: { name: `TDY ${tag}` } })).id;
    ids.vehicle = (
      await db.vehicle.create({ data: { plateNumber: `T${tag}`, model: 'T' } })
    ).id;
    const ticket = await db.repairTicket.create({
      data: {
        repairNumber: `TDY-${tag}`,
        vehicleId: ids.vehicle,
        garageId: ids.garage,
        odometer: 1,
        issues: {
          create: [
            { description: `brakes ${tag}`, resolutionNote: 'swaped fuse 15' },
            {
              description: `lights ${tag}`,
              resolutionNote: 'bled lines',
              createdAt: new Date(Date.now() + 1000),
            },
          ],
        },
      },
      include: { issues: { orderBy: { createdAt: 'asc' } } },
    });
    ids.ticket = ticket.id;
    [ids.a, ids.b] = ticket.issues.map((i) => i.id);
  });

  afterAll(async () => {
    await db.repairTicket.delete({ where: { id: ids.ticket } });
    await db.vehicle.delete({ where: { id: ids.vehicle } });
    await db.garage.delete({ where: { id: ids.garage } });
    await db.$disconnect();
  });

  it('queues one job on send, tidies what passes and fails what breaks the rule', async () => {
    await send();
    expect((await issue(ids.a)).fixNoteTidyState).toBe('WAITING');
    provider.reply = {
      notes: [
        { note: 1, text: 'Replaced fuse 15.' },
        { note: 2, text: 'Bled 3 brake lines.' },
      ],
    };
    await runJob();
    expect(provider.prompts).toHaveLength(1);
    expect(await issue(ids.a)).toMatchObject({
      fixNoteTidy: 'Replaced fuse 15.',
      fixNoteTidyState: 'READY',
    });
    expect((await issue(ids.b)).fixNoteTidyState).toBe('FAILED');
  });

  it('keeps tidy and check on an unchanged note, clears them on a changed one', async () => {
    await db.repairIssue.update({
      where: { id: ids.a },
      data: {
        fixNoteChecked: 'Replaced fuse 15.',
        fixNoteCheckedAt: new Date(),
      },
    });
    await send();
    expect(await issue(ids.a)).toMatchObject({
      fixNoteTidyState: 'READY',
      fixNoteChecked: 'Replaced fuse 15.',
    });
    await db.repairIssue.update({
      where: { id: ids.a },
      data: { resolutionNote: 'swapped fuse 20' },
    });
    await send();
    expect(await issue(ids.a)).toMatchObject({
      fixNoteTidy: null,
      fixNoteTidyState: 'WAITING',
      fixNoteChecked: null,
      fixNoteTidyHash: noteHash('swapped fuse 20'),
    });
  });

  it('resets an issue whose note was cleared, and writes no job with tidy off', async () => {
    await db.repairIssue.update({
      where: { id: ids.a },
      data: { resolutionNote: null },
    });
    await send();
    expect(await issue(ids.a)).toMatchObject({
      fixNoteTidyState: 'NONE',
      fixNoteTidyHash: null,
    });
    await db.repairIssue.update({
      where: { id: ids.a },
      data: { resolutionNote: 'new words' },
    });
    await db.aiJob.deleteMany({ where: { repairTicketId: ids.ticket } });
    await send(false);
    expect((await issue(ids.a)).fixNoteTidyState).toBe('NONE');
    expect(
      await db.aiJob.count({ where: { repairTicketId: ids.ticket } }),
    ).toBe(0);
  });

  it('a late result never overwrites a newer note, and a failed job reads Could not tidy', async () => {
    await db.repairIssue.update({
      where: { id: ids.a },
      data: { resolutionNote: 'first words' },
    });
    await send();
    provider.reply = { notes: [{ note: 1, text: 'First words.' }] };
    const job = await queue.claim(['TIDY'], new Date(Date.now() + 1000));
    // The note changes while the call is out
    jest
      .spyOn(provider, 'generateJson')
      .mockImplementationOnce(async (prompt: string) => {
        await db.repairIssue.update({
          where: { id: ids.a },
          data: {
            resolutionNote: 'second words',
            fixNoteTidyHash: noteHash('second words'),
          },
        });
        // The once is used up, so this reaches the fake's own reply
        return provider.generateJson<unknown>(prompt);
      });
    await service.runJob(job!);
    expect((await issue(ids.a)).fixNoteTidyState).not.toBe('READY');

    await db.repairIssue.update({
      where: { id: ids.a },
      data: { fixNoteTidyState: 'WAITING' },
    });
    provider.failWith = new AiProviderError('down');
    await service.giveUp(job!);
    expect((await issue(ids.a)).fixNoteTidyState).toBe('FAILED');
    provider.failWith = null;
  });

  it('closing fills Original kept for a note with no pick, by System', async () => {
    await db.repairIssue.update({
      where: { id: ids.b },
      data: { fixNoteChecked: 'Picked text', fixNoteTidyState: 'EDITED' },
    });
    await db.repairIssue.update({
      where: { id: ids.a },
      data: { resolutionNote: '  closing note ', fixNoteChecked: null },
    });
    await db.$transaction((tx) =>
      fillOriginalOnClose(tx, ids.ticket, new Date()),
    );
    expect(await issue(ids.a)).toMatchObject({
      fixNoteChecked: 'closing note',
      fixNoteTidyState: 'ORIGINAL_KEPT',
      fixNoteCheckedById: null,
      fixNoteCheckedByName: 'System',
    });
    expect(await issue(ids.b)).toMatchObject({
      fixNoteChecked: 'Picked text',
      fixNoteTidyState: 'EDITED',
    });
  });
});
