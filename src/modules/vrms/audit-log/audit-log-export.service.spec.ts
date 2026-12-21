import { EventEmitter } from 'node:events';
import type { Response } from 'express';
import { defaultAbility } from '../../../auth/permissions/permissions.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import { AuditLogExportService, fileRow } from './audit-log-export.service';
import type { AuditFiltersDto } from './audit-log.dto';

// covers: spec 0045 AC-15

const user = {
  sub: '00000000-0000-4000-8000-000000000002',
  email: 'vrms.admin@welinc.com',
  name: 'Victor Ramos',
  roles: [{ system: 'VRMS', role: 'ADMIN' }],
  system: 'VRMS',
};
const person = '00000000-0000-4000-8000-000000000009';
const query = {
  from: '2026-12-02',
  to: '2026-12-09',
  people: [person, 'BMS'],
} as AuditFiltersDto;

const row = {
  id: '00000000-0000-4000-8000-0000000000aa',
  action: 'STATUS_CHANGE',
  createdAt: new Date('2026-12-08T03:26:28.000Z'),
  actorUserId: person,
  actorName: 'Juan Cruz',
  actorEmail: 'juan@welinc.com',
  actorRole: 'CHIEF_MECHANIC',
  changes: [{ field: 'repairStatus', before: 'OPEN', after: 'ASSIGNED' }],
  note: '=cmd',
  ticketId: '00000000-0000-4000-8000-0000000000bb',
  repairNumber: 'REP-1',
  vehicleId: '00000000-0000-4000-8000-0000000000cc',
  plate: 'NCV 3390',
  model: 'Isuzu Forward',
  garageId: '00000000-0000-4000-8000-0000000000dd',
  garageName: 'Marikina',
};

function response() {
  const res = Object.assign(new EventEmitter(), {
    body: '',
    headers: {},
    headersSent: false,
    destroyed: false,
    writableFinished: false,
    writableNeedDrain: false,
    status: () => res,
    setHeader: (name: string, value: string) => {
      res.headers[name] = value;
    },
    write: (chunk: string) => {
      res.headersSent = true;
      res.body += chunk;
      return true;
    },
    end: () => {
      res.writableFinished = true;
    },
    destroy: () => {
      res.destroyed = true;
    },
  });
  return res;
}

function setup(
  count: number,
  onBatch: () => void = () => undefined,
  filters: AuditFiltersDto = query,
) {
  const create = jest.fn<Promise<unknown>, [{ data: Record<string, unknown> }]>(
    () => Promise.resolve({}),
  );
  const tx = {
    $executeRaw: jest.fn(),
    $queryRaw: jest.fn((strings: TemplateStringsArray) => {
      if (strings[0].includes('count(*)')) {
        return Promise.resolve([{ n: count }]);
      }
      onBatch();
      return Promise.resolve([row]);
    }),
  };
  const prisma = {
    $transaction: (run: (client: typeof tx) => Promise<void>) => run(tx),
    auditLog: { create },
  };
  const service = new AuditLogExportService(prisma as unknown as PrismaService);
  const run = (res: ReturnType<typeof response>) =>
    service.export(
      filters,
      defaultAbility(user),
      user as never,
      res as unknown as Response,
    );
  const logged = () =>
    create.mock.calls.map(([args]) => {
      const data = args.data as {
        action: string;
        changes: { field: string; after: string | null }[];
      };
      return {
        action: data.action,
        ...Object.fromEntries(data.changes.map((c) => [c.field, c.after])),
      };
    });
  return { run, logged, create };
}

describe('audit log export', () => {
  it('writes the file and one Audit log exported row', async () => {
    const { run, logged } = setup(1);
    const res = response();
    await run(res);

    expect(res.headers).toEqual({
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition':
        'attachment; filename="audit-log-2026-12-02-to-2026-12-08.csv"',
      'Cache-Control': 'no-store',
    });
    const [header, line] = res.body.split('\r\n');
    expect(header).toBe(
      '﻿Date,Time,Person,Role,Email,Change,What changed,Plate,Model,Ticket,Garage,Reason',
    );
    expect(line).toBe(
      "2026-12-08,11:26:28,Juan Cruz,Chief Mechanic,juan@welinc.com,Status changed,Status: Open to Assigned,NCV 3390,Isuzu Forward,REP-1,Marikina,'=cmd",
    );
    expect(logged()).toEqual([
      {
        action: 'AUDIT_EXPORTED',
        filters: '2026-12-02 to 2026-12-08; 2 people',
        rows: '1',
        fileName: 'audit-log-2026-12-02-to-2026-12-08.csv',
        outcome: 'ok',
      },
    ]);
  });

  it('writes a PDF when asked (QA)', async () => {
    const { run, logged } = setup(1, undefined, {
      ...query,
      format: 'pdf',
    } as AuditFiltersDto);
    const res = response();
    await run(res);

    expect(res.headers).toEqual({
      'Content-Type': 'application/pdf',
      'Content-Disposition':
        'attachment; filename="audit-log-2026-12-02-to-2026-12-08.pdf"',
      'Cache-Control': 'no-store',
    });
    expect(res.writableFinished).toBe(true);
    expect(logged()).toMatchObject([
      { fileName: 'audit-log-2026-12-02-to-2026-12-08.pdf', outcome: 'ok' },
    ]);
  });

  it('refuses a PDF of more than 2,000 rows, pointing to CSV', async () => {
    const { run, logged } = setup(2_001, undefined, {
      ...query,
      format: 'pdf',
    } as AuditFiltersDto);
    await expect(run(response())).rejects.toMatchObject({
      response: { code: 'PDF_TOO_MANY_ROWS' },
    });
    expect(logged()).toMatchObject([{ outcome: 'failed: PDF_TOO_MANY_ROWS' }]);
  });

  it('logs a search as Search used, never the typed text', async () => {
    const { run, logged } = setup(1, undefined, { ...query, q: 'Juan Cruz' });
    await run(response());

    expect(logged()[0].filters).toBe(
      '2026-12-02 to 2026-12-08; Search used; 2 people',
    );
  });

  it('refuses more than 100,000 rows, and logs the attempt', async () => {
    const { run, logged } = setup(100_001);
    const res = response();
    await expect(run(res)).rejects.toMatchObject({
      response: { code: 'EXPORT_TOO_LARGE' },
    });
    expect(res.body).toBe('');
    expect(logged()).toMatchObject([
      { rows: '100001', outcome: 'failed: EXPORT_TOO_LARGE' },
    ]);
  });

  it('cuts the response when the client leaves, and logs it', async () => {
    const res = response();
    const { run, logged } = setup(1, () => res.emit('close'));
    // The batch in flight is written; the next check sees the client gone
    await run(res);
    expect(res.destroyed).toBe(true);
    expect(logged()).toMatchObject([{ outcome: 'failed: ABORTED' }]);
  });

  it('runs at most two at once', async () => {
    const { run, logged } = setup(1);
    const results = await Promise.allSettled([
      run(response()),
      run(response()),
      run(response()),
    ]);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(logged().map((l) => (l as { outcome?: string }).outcome)).toContain(
      'failed: EXPORT_BUSY',
    );
  });

  it('writes no row for a period it cannot read', async () => {
    const { create } = setup(1);
    const service = new AuditLogExportService({
      auditLog: { create },
    } as unknown as PrismaService);
    await expect(
      service.export(
        { from: 'x', to: 'y' },
        defaultAbility(user),
        user as never,
        response() as unknown as Response,
      ),
    ).rejects.toMatchObject({ response: { code: 'BAD_PERIOD' } });
    expect(create).not.toHaveBeenCalled();
  });
});

describe('how VMMS reads in the file', () => {
  it('writes VMMMS for the system as a person and in a message line', () => {
    const line = fileRow({
      ...row,
      action: 'DELIVERY_DISMISSED',
      actorUserId: null,
      actorName: 'VMMS',
      actorEmail: null,
      actorRole: 'SYSTEM',
      changes: [
        { field: 'delivery', before: null, after: 'VMMS REPAIR_EVENT' },
      ],
    });
    expect(line.person).toBe('VMMMS');
    expect(line.whatChanged).toContain('Repair event to VMMMS');
  });
});
