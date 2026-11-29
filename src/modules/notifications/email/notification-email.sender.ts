import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createTransport } from 'nodemailer';
import type { Env } from '../../../config/env';
import { SettingsService } from '../../../settings/settings.service';
import { PrismaService } from '../../../shared/prisma.service';
import {
  errorFromThrown,
  SEND_TIMEOUT_MS,
  type SendOutcome,
} from '../../integrations/deliveries/retry-rule';
import { isNotificationType } from '../notification-catalog';
import { channelsFor } from '../preferences';
import { buildNotificationEmail } from './notification-email';
import { mailRecipient } from './seed-mail';

/** The slice of a Nodemailer transport the sender uses, so tests pass their own. */
export type MailTransport = {
  sendMail(mail: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html: string;
  }): Promise<{ response?: string }>;
};

export const NOTIFY_TRANSPORT = Symbol('NOTIFY_TRANSPORT');

/** AC-22: nothing left to send. The worker dismisses the rows with this reason. */
export const NOTHING_TO_SEND = 'Read in VRMS or turned off';

/**
 * How one email send ended: nothing to send, or an SMTP answer (or none) with the notification
 * ids the email held, so the worker can dismiss a bundled row whose items were all left out.
 */
export type EmailOutcome =
  { kind: 'nothing' } | (SendOutcome & { included: string[] });

/** AC-25: an SMTP 4xx answer retries; a 5xx answer fails at once. */
export function smtpRetryable(status: number): boolean {
  return status >= 400 && status < 500;
}

/** The leading SMTP code of a server's reply ("250 2.0.0 Ok"), else 250. */
export function smtpCode(response: string | undefined): number {
  const code = Number(/^\s*(\d{3})/.exec(response ?? '')?.[1]);
  return Number.isFinite(code) ? code : 250;
}

/**
 * A failed send as an outcome. Only Nodemailer's error code is kept, never the server's text,
 * which can hold an address (AC-25).
 */
export function smtpFailure(error: unknown): SendOutcome {
  const thrown = (error ?? {}) as { code?: unknown; responseCode?: unknown };
  const code = typeof thrown.code === 'string' ? thrown.code : null;
  if (typeof thrown.responseCode === 'number') {
    return {
      kind: 'answer',
      status: thrown.responseCode,
      error: code ?? `SMTP ${thrown.responseCode}`,
    };
  }
  return { kind: 'no_answer', error: code ?? errorFromThrown(error) };
}

/**
 * Spec 0031, AC-22 to AC-26: sends one person's due notification email. At send time it keeps
 * only the items still unread, of types the person still gets by email, to their current address,
 * and only while they are active; with nothing left it answers `nothing`. On staging a seed address
 * goes to the team inbox instead (AC-24a); neither address is ever logged.
 */
@Injectable()
export class NotificationEmailSender {
  private readonly logger = new Logger(NotificationEmailSender.name);
  private transport?: MailTransport;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: SettingsService,
    private readonly config: ConfigService<Env, true>,
    @Optional() @Inject(NOTIFY_TRANSPORT) transport?: MailTransport,
  ) {
    this.transport = transport;
  }

  private get host(): string | undefined {
    return this.config.get('NOTIFY_SMTP_HOST', { infer: true }) || undefined;
  }

  /** Built on first use, so a server with no sender never opens a connection (AC-26). */
  private mailer(host: string): MailTransport {
    if (!this.transport) {
      const user = this.config.get('NOTIFY_SMTP_USER', { infer: true });
      const pass = this.config.get('NOTIFY_SMTP_PASS', { infer: true });
      this.transport = createTransport({
        host,
        port: this.config.get('NOTIFY_SMTP_PORT', { infer: true }),
        secure: this.config.get('NOTIFY_SMTP_SECURE', { infer: true }),
        ...(user && pass ? { auth: { user, pass } } : {}),
        // AC-25: a send that takes longer than 5 seconds counts as a timeout and retries
        connectionTimeout: SEND_TIMEOUT_MS,
        greetingTimeout: SEND_TIMEOUT_MS,
        socketTimeout: SEND_TIMEOUT_MS,
      });
    }
    return this.transport;
  }

  async send(
    recipientUserId: string,
    notificationIds: string[],
  ): Promise<EmailOutcome> {
    const host = this.host;
    if (!host || !notificationIds.length) return { kind: 'nothing' };

    const person = await this.prisma.vrmsPerson.findUnique({
      where: { authUserId: recipientUserId },
      select: { email: true, isActive: true, deleted: true },
    });
    if (!person || !person.isActive || person.deleted || !person.email) {
      return { kind: 'nothing' };
    }

    const rows = await this.prisma.notification.findMany({
      where: {
        id: { in: notificationIds },
        recipientUserId,
        readAt: null,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        type: true,
        title: true,
        message: true,
        targetType: true,
        targetId: true,
        data: true,
      },
    });
    const prefs = await this.prisma.notificationPreference.findMany({
      where: {
        authUserId: recipientUserId,
        type: { in: [...new Set(rows.map((r) => r.type))] },
      },
      select: { type: true, inApp: true, email: true },
    });
    const ctx = { emailAvailable: true, settings: this.settings };
    const items = rows.filter(
      (row) =>
        isNotificationType(row.type) &&
        channelsFor(
          row.type,
          prefs.find((p) => p.type === row.type),
          false,
          ctx,
        ).email,
    );
    if (!items.length) return { kind: 'nothing' };
    const included = items.map((item) => item.id);

    const mail = buildNotificationEmail(
      items,
      this.config.get('WEB_APP_URL', { infer: true }),
    );
    const recipient = mailRecipient(
      person.email,
      this.config.get('NOTIFY_MAIL_REDIRECT', { infer: true }),
    );
    // AC-24a: one line marks a redirect, with no address in it
    if (recipient.redirected) this.logger.log('notification email redirected');
    try {
      const info = await this.mailer(host).sendMail({
        from: this.config.get('NOTIFY_SMTP_FROM', { infer: true }) ?? '',
        to: recipient.to,
        ...mail,
      });
      return {
        kind: 'answer',
        status: smtpCode(info.response),
        error: null,
        included,
      };
    } catch (error) {
      return { ...smtpFailure(error), included };
    }
  }
}
