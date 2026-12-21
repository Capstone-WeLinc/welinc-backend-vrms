import { HttpException } from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import type { Response } from 'express';
import { randomBytes } from 'node:crypto';
import {
  createServer,
  get,
  type ClientRequest,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import { buildAbility } from '../../auth/permissions/ability.factory';
import type { PermissionKey } from '../../auth/permissions/catalog';
import type { AuthUser } from '../../auth/account-check';
import type { PrismaService } from '../../shared/prisma.service';
import type { SettingsService } from '../../settings/settings.service';
import { MAX_RUNNING, ReportExportService } from './report-export.service';
import { ReportsService } from './reports.service';
import type { SavedReportsService } from './saved-reports.service';

const ME = '11111111-1111-4111-8111-111111111111';
const user = {
  sub: ME,
  name: 'Ana Cruz',
  email: 'ana@example.com',
  system: 'VRMS',
  roles: [{ role: 'ADMIN', system: 'VRMS' }],
} as unknown as AuthUser;
const ability = buildAbility(
  ME,
  new Set<PermissionKey>([
    'reports.view',
    'reports.export',
    'ticket.view_all',
    'ticket.view',
  ]),
);
const row = {
  _id: 't1',
  _k: '400',
  _overdue: 400,
  plate: 'ABC 123',
  ticketId: '=R-1',
  garage: 'Marikina',
  status: 'IN_PROGRESS',
  priority: 'HIGH',
  mechanics: null,
  dueDate: new Date('2026-12-01T00:00:00Z'),
  daysOverdue: 4.5,
  dueSource: 'Automatic',
  outsideShop: null,
};

function setup(
  total = 1,
  rows: () => Promise<unknown[]> = () => Promise.resolve([row]),
) {
  const audits: {
    action: string;
    changes: { field: string; after: string | null }[];
  }[] = [];
  const tx = {
    $executeRaw: jest.fn(() => Promise.resolve(0)),
    $queryRaw: jest.fn((strings: TemplateStringsArray) => {
      const text = strings.join('?');
      if (text.includes('COUNT(*)::int AS n')) {
        return Promise.resolve([{ n: total }]);
      }
      if (text.includes('AS "overdue"')) {
        return Promise.resolve([{ overdue: total }]);
      }
      return rows();
    }),
  };
  const prisma = {
    $transaction: (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    auditLog: {
      create: jest.fn(({ data }: { data: (typeof audits)[number] }) => {
        audits.push(data);
        return Promise.resolve(data);
      }),
    },
  } as unknown as PrismaService;
  const settings = { get: () => 24 } as unknown as SettingsService;
  const service = new ReportExportService(
    prisma,
    settings,
    new ReportsService(prisma, settings),
    {} as SavedReportsService,
  );
  const outcome = (i = 0) =>
    audits[i].changes.find((c) => c.field === 'outcome')?.after;
  return { service, audits, outcome };
}

function response() {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  const headers: Record<string, string> = {};
  stream.on('data', (c: Buffer) => chunks.push(c));
  const res = Object.assign(stream, {
    headersSent: false,
    status(this: { headersSent: boolean }) {
      this.headersSent = true;
      return this;
    },
    setHeader(name: string, value: string) {
      headers[name] = value;
    },
  });
  const done = () =>
    new Promise<Buffer>((resolve) => {
      if (stream.readableEnded) resolve(Buffer.concat(chunks));
      else stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
  return { res: res as unknown as Response, headers, done };
}

const now = new Date('2026-12-05T06:00:00Z');

describe('ReportExportService (AC-18 to AC-25)', () => {
  it('streams CSV with the shown columns and writes one ok audit row', async () => {
    const { service, audits, outcome } = setup();
    const { res, headers, done } = response();
    await service.export(
      'overdue-tickets',
      { format: 'csv', cols: 'ticketId,daysOverdue' },
      ability,
      user,
      res,
      now,
    );
    expect((await done()).toString('utf8')).toBe(
      "﻿Ticket ID,Days overdue\r\n'=R-1,4.5\r\n",
    );
    expect(headers['Content-Disposition']).toBe(
      'attachment; filename="vrms_overdue-tickets_2026-12-05.csv"',
    );
    expect(headers['Cache-Control']).toBe('no-store');
    expect(audits).toHaveLength(1);
    expect(audits[0].action).toBe('REPORT_EXPORTED');
    expect(outcome()).toBe('ok');
    // AC-45: what runs it again, without format or paging
    expect(audits[0].changes.find((c) => c.field === 'query')?.after).toBe(
      'cols=ticketId%2CdaysOverdue',
    );
  });

  it('builds an Excel file with Report and About sheets', async () => {
    const { service, outcome } = setup();
    const { res, done } = response();
    await service.export(
      'overdue-tickets',
      { format: 'xlsx' },
      ability,
      user,
      res,
      now,
    );
    const book = new ExcelJS.Workbook();
    await book.xlsx.load((await done()) as unknown as ArrayBuffer);
    expect(book.worksheets.map((s) => s.name)).toEqual(['Report', 'About']);
    const sheet = book.getWorksheet('Report')!;
    expect(sheet.getRow(1).getCell(1).value).toBe('Plate');
    expect(sheet.getRow(2).getCell(8).value).toBe(4.5);
    expect(outcome()).toBe('ok');
  });

  it('builds a PDF', async () => {
    const { service } = setup();
    const { res, done } = response();
    await service.export(
      'overdue-tickets',
      { format: 'pdf' },
      ability,
      user,
      res,
      now,
    );
    expect((await done()).subarray(0, 5).toString()).toBe('%PDF-');
  });

  it.each([
    ['pdf', 2001, 'PDF_TOO_MANY_ROWS'],
    ['csv', 100_001, 'EXPORT_TOO_LARGE'],
  ])(
    'refuses %s with %d rows as %s and audits it as failed',
    async (format, total, code) => {
      const { service, outcome } = setup(total);
      const { res, headers } = response();
      await expect(
        service.export('overdue-tickets', { format }, ability, user, res, now),
      ).rejects.toThrow(HttpException);
      expect(headers).toEqual({});
      expect(outcome()).toBe(`failed: ${code}`);
    },
  );

  it('answers EXPORT_BUSY while the replica runs its three', async () => {
    const { service, outcome } = setup();
    (service as unknown as { running: number }).running = MAX_RUNNING;
    await expect(
      service.export(
        'overdue-tickets',
        { format: 'csv' },
        ability,
        user,
        response().res,
        now,
      ),
    ).rejects.toMatchObject({ status: 429 });
    expect(outcome()).toBe('failed: EXPORT_BUSY');
  });

  it('records ABORTED when the client is gone', async () => {
    const { service, outcome } = setup();
    const { res } = response();
    res.destroy();
    await service.export(
      'overdue-tickets',
      { format: 'csv' },
      ability,
      user,
      res,
      now,
    );
    expect(outcome()).toBe('failed: ABORTED');
  });

  // A real socket: how Node closes a response is what the wait depends on
  it.each([
    ['between two batches', false],
    ['as the file is finishing', true],
  ])(
    'ends an Excel export whose slow download is cancelled %s',
    async (_, lastBatch) => {
      let batches = 0;
      let cancelled = false;
      let socket: ServerResponse;
      // eslint-disable-next-line prefer-const -- the batch loader below needs it before the request exists
      let request: ClientRequest;
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const { service, outcome } = setup(20_000, async () => {
        await sleep(20);
        batches += 1;
        // The client has stopped reading; it gives up while this batch loads
        const giveUp = !cancelled && socket.writableNeedDrain;
        if (giveUp) {
          cancelled = true;
          await sleep(200);
          const closed = new Promise((r) => socket.once('close', r));
          request.destroy();
          await closed;
        }
        // Random text, so the zip can't shrink it away
        // A short batch is the last one
        const size = batches < 39 && !(lastBatch && giveUp) ? 500 : 1;
        return Array.from({ length: size }, (_, i) => ({
          ...row,
          _id: `${batches}-${i}`,
          plate: randomBytes(600).toString('hex'),
        }));
      });
      let finished!: () => void;
      const ended = new Promise<string>((resolve) => {
        finished = () => resolve('ended');
      });
      const server = createServer((_, raw) => {
        socket = raw;
        const res = Object.assign(raw, {
          status(code: number) {
            raw.statusCode = code;
            return raw;
          },
        });
        void service
          .export(
            'overdue-tickets',
            { format: 'xlsx' },
            ability,
            user,
            res as unknown as Response,
            now,
          )
          .then(finished);
      });
      await new Promise<void>((r) => server.listen(0, r));
      const { port } = server.address() as AddressInfo;
      request = get({ port }, (reply) => reply.pause());
      request.on('error', () => undefined);

      let timer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        ended,
        new Promise<string>((r) => {
          timer = setTimeout(() => r('still running'), 8000);
        }),
      ]);
      clearTimeout(timer);
      server.closeAllConnections();
      server.close();

      expect(cancelled).toBe(true);
      expect(result).toBe('ended');
      expect(outcome()).toBe('failed: ABORTED');
      expect((service as unknown as { running: number }).running).toBe(0);
    },
    20_000,
  );
});
