import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../config/env';
import { FakeSettings } from '../../../settings/settings.fake';
import type { PrismaService } from '../../../shared/prisma.service';
import {
  buildNotificationEmail,
  emailTargetPath,
  type EmailItem,
} from './notification-email';
import {
  NotificationEmailSender,
  smtpCode,
  smtpFailure,
  smtpRetryable,
  type MailTransport,
} from './notification-email.sender';

// covers: spec 0031 AC-22, AC-23, AC-24, AC-25 and AC-26 (the email and its send time checks)

const WEB = 'http://localhost:8001/';

const item = (n: number, over: Partial<EmailItem> = {}): EmailItem => ({
  title: `RT-${n} closed`,
  message: `Ramon verified and closed ABC ${n}.`,
  targetType: 'REPAIR_TICKET',
  targetId: `t${n}`,
  ...over,
});

describe('buildNotificationEmail', () => {
  it('reads one item as a normal email with a button and the settings footer (AC-24)', () => {
    const mail = buildNotificationEmail([item(1)], WEB);
    expect(mail.subject).toBe('[VRMS] RT-1 closed');
    expect(mail.text).toContain(
      'Open in VRMS: http://localhost:8001/repairs/t1',
    );
    expect(mail.html).toContain('href="http://localhost:8001/repairs/t1"');
    expect(mail.html).toContain(
      'href="http://localhost:8001/?notifications=settings"',
    );
    expect(mail.html).toContain('Choose which emails you get');
  });

  it('lists several items, up to 20, then "and N more" (AC-23)', () => {
    const items = Array.from({ length: 23 }, (_, i) => item(i + 1));
    const mail = buildNotificationEmail(items, WEB);
    expect(mail.subject).toBe('[VRMS] 23 updates in VRMS');
    expect(mail.html.match(/<li /g)).toHaveLength(20);
    expect(mail.text).toContain('and 3 more');
    expect(mail.text).toContain('http://localhost:8001/repairs/t20');
    expect(mail.text).not.toContain('/repairs/t21');
  });

  it('escapes every inserted value and keeps the subject on one line', () => {
    const mail = buildNotificationEmail(
      [item(1, { title: 'A <b>\nB', message: '"x" & <script>' })],
      WEB,
    );
    expect(mail.subject).toBe('[VRMS] A <b> B');
    expect(mail.html).not.toContain('<script>');
    expect(mail.html).toContain('&quot;x&quot; &amp; &lt;script&gt;');
  });

  it('links a referral to its list and anything unknown to the home page', () => {
    expect(emailTargetPath({ targetType: 'REFERRAL', targetId: 'r 1' })).toBe(
      '/repairs?view=referrals&referral=r%201',
    );
    expect(emailTargetPath({ targetType: 'OTHER', targetId: 'x' })).toBe('/');
  });
});

describe('SMTP answers (AC-25)', () => {
  it('retries 4xx, fails 5xx, and reads the reply code', () => {
    expect(smtpRetryable(421)).toBe(true);
    expect(smtpRetryable(550)).toBe(false);
    expect(smtpCode('250 2.0.0 Ok: queued')).toBe(250);
    expect(smtpCode(undefined)).toBe(250);
  });

  it("keeps only the error code, never the server's text", () => {
    expect(
      smtpFailure({
        code: 'EENVELOPE',
        responseCode: 550,
        response: '550 <ana@example.com> unknown',
      }),
    ).toEqual({ kind: 'answer', status: 550, error: 'EENVELOPE' });
    expect(smtpFailure({ code: 'ETIMEDOUT' })).toEqual({
      kind: 'no_answer',
      error: 'ETIMEDOUT',
    });
  });
});

describe('NotificationEmailSender.send', () => {
  const ana = '00000000-0000-4000-8000-000000000001';
  type Row = { id: string; type: string; readAt: Date | null } & EmailItem;

  function build(opts: {
    host?: string;
    person?: { email: string; isActive: boolean; deleted: boolean } | null;
    rows?: Row[];
    prefs?: { type: string; inApp: boolean | null; email: boolean | null }[];
    sendMail?: MailTransport['sendMail'];
  }) {
    const rows = opts.rows ?? [];
    const prisma = {
      vrmsPerson: {
        findUnique: jest.fn(() =>
          Promise.resolve(
            opts.person === undefined
              ? { email: 'ana@welinc.com', isActive: true, deleted: false }
              : opts.person,
          ),
        ),
      },
      notification: {
        findMany: jest.fn((args: { where: { id: { in: string[] } } }) =>
          Promise.resolve(
            rows.filter((r) => args.where.id.in.includes(r.id) && !r.readAt),
          ),
        ),
      },
      notificationPreference: {
        findMany: jest.fn(() => Promise.resolve(opts.prefs ?? [])),
      },
    } as unknown as PrismaService;
    const values: Record<string, unknown> = {
      NOTIFY_SMTP_HOST: 'host' in opts ? opts.host : 'mailpit',
      NOTIFY_SMTP_FROM: 'WeLinc VRMS <alerts@alerts.welinc.app>',
      WEB_APP_URL: WEB,
    };
    const config = {
      get: (key: string) => values[key],
    } as unknown as ConfigService<Env, true>;
    const sendMail = jest.fn(
      opts.sendMail ?? (() => Promise.resolve({ response: '250 Ok' })),
    );
    const sender = new NotificationEmailSender(
      prisma,
      new FakeSettings(),
      config,
      { sendMail },
    );
    return { sender, sendMail };
  }

  const row = (id: string, type: string, over: Partial<Row> = {}): Row => ({
    id,
    type,
    readAt: null,
    ...item(1),
    ...over,
  });

  it('sends the unread items to the current address (AC-22, AC-24)', async () => {
    const { sender, sendMail } = build({
      rows: [row('n1', 'ticket.assigned')],
    });
    await expect(sender.send(ana, ['n1'])).resolves.toEqual({
      kind: 'answer',
      status: 250,
      error: null,
      included: ['n1'],
    });
    expect(sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'ana@welinc.com',
        from: 'WeLinc VRMS <alerts@alerts.welinc.app>',
        subject: '[VRMS] RT-1 closed',
      }),
    );
  });

  it('sends nothing when every item was read (AC-22)', async () => {
    const { sender, sendMail } = build({
      rows: [row('n1', 'ticket.assigned', { readAt: new Date() })],
    });
    await expect(sender.send(ana, ['n1'])).resolves.toEqual({
      kind: 'nothing',
    });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('drops types the person turned off since, and default off types (AC-22)', async () => {
    const { sender, sendMail } = build({
      rows: [
        row('n1', 'ticket.assigned'),
        row('n2', 'ticket.verified'),
        row('n3', 'ticket.cancelled'),
      ],
      prefs: [
        { type: 'ticket.assigned', inApp: null, email: false },
        { type: 'ticket.cancelled', inApp: null, email: true },
      ],
    });
    await sender.send(ana, ['n1', 'n2', 'n3']);
    expect(sendMail).toHaveBeenCalledTimes(1);
    const [mail] = sendMail.mock.calls[0] as unknown as [{ subject: string }];
    expect(mail.subject).toBe('[VRMS] RT-1 closed');
  });

  it('reports only the items the email holds, without read or turned off ones (AC-22)', async () => {
    const { sender } = build({
      rows: [
        row('n1', 'ticket.assigned'),
        row('n2', 'ticket.assigned', { readAt: new Date() }),
        row('n3', 'ticket.overdue'),
      ],
      prefs: [{ type: 'ticket.overdue', inApp: null, email: false }],
    });
    const outcome = await sender.send(ana, ['n1', 'n2', 'n3']);
    expect(outcome).toMatchObject({ kind: 'answer', included: ['n1'] });
  });

  it('reports the included items on a timeout too, so the retry keeps only them (AC-22, AC-25)', async () => {
    const { sender } = build({
      rows: [row('n1', 'ticket.assigned')],
      sendMail: () =>
        Promise.reject(
          Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }),
        ),
    });
    await expect(sender.send(ana, ['n1'])).resolves.toEqual({
      kind: 'no_answer',
      error: 'ETIMEDOUT',
      included: ['n1'],
    });
  });

  it('sends nothing to an inactive, deleted or unknown person (AC-22)', async () => {
    for (const person of [
      { email: 'ana@welinc.com', isActive: false, deleted: false },
      { email: 'ana@welinc.com', isActive: true, deleted: true },
      null,
    ]) {
      const { sender } = build({
        person,
        rows: [row('n1', 'ticket.assigned')],
      });
      await expect(sender.send(ana, ['n1'])).resolves.toEqual({
        kind: 'nothing',
      });
    }
  });

  it('sends nothing without a sender host (AC-26)', async () => {
    const { sender, sendMail } = build({
      host: '',
      rows: [row('n1', 'ticket.assigned')],
    });
    await expect(sender.send(ana, ['n1'])).resolves.toEqual({
      kind: 'nothing',
    });
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('turns an SMTP error into an outcome the retry rule reads (AC-25)', async () => {
    const { sender } = build({
      rows: [row('n1', 'ticket.assigned')],
      sendMail: () =>
        Promise.reject(
          Object.assign(new Error('450 mailbox busy <ana@welinc.com>'), {
            code: 'EENVELOPE',
            responseCode: 450,
          }),
        ),
    });
    await expect(sender.send(ana, ['n1'])).resolves.toEqual({
      kind: 'answer',
      status: 450,
      error: 'EENVELOPE',
      included: ['n1'],
    });
  });
});
