import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../shared/prisma.service';
import type { HelpChangeDto, HelpProgressReply } from './help.dto';
import { isHelpStepId, isHelpTipId } from './help-ids';

type Row = {
  welcomeDismissedAt: Date | null;
  stepsDone: string[];
  tipsSeen: string[];
};

const EMPTY: HelpProgressReply = {
  welcomeDismissedAt: null,
  stepsDone: [],
  tipsSeen: [],
};

function reply(row: Row | null | undefined): HelpProgressReply {
  if (!row) return { ...EMPTY };
  return {
    welcomeDismissedAt: row.welcomeDismissedAt?.toISOString() ?? null,
    stepsDone: row.stepsDone,
    tipsSeen: row.tipsSeen,
  };
}

function badRequest(code: string, message: string): BadRequestException {
  return new BadRequestException({ statusCode: 400, code, message });
}

/** The one change a PATCH carries, after its checks (AC-12). */
export type HelpChange =
  | { kind: 'dismiss' }
  | { kind: 'step'; id: string }
  | { kind: 'tip'; id: string };

export function parseHelpChange(dto: HelpChangeDto): HelpChange {
  const actions = [
    dto.dismissWelcome !== undefined,
    dto.stepDone !== undefined,
    dto.tipSeen !== undefined,
  ].filter(Boolean).length;
  if (actions !== 1) {
    throw badRequest(
      'ONE_HELP_CHANGE',
      'Send exactly one of dismissWelcome, stepDone or tipSeen.',
    );
  }
  if (dto.stepDone !== undefined) {
    if (!isHelpStepId(dto.stepDone)) {
      throw badRequest(
        'UNKNOWN_HELP_ID',
        `There is no help step ${dto.stepDone}.`,
      );
    }
    return { kind: 'step', id: dto.stepDone };
  }
  if (dto.tipSeen !== undefined) {
    if (!isHelpTipId(dto.tipSeen)) {
      throw badRequest(
        'UNKNOWN_HELP_ID',
        `There is no help tip ${dto.tipSeen}.`,
      );
    }
    return { kind: 'tip', id: dto.tipSeen };
  }
  return { kind: 'dismiss' };
}

/**
 * Spec 0054, AC-11 and AC-12: one person's first time help. The person is always the token's
 * user; no route takes a user id.
 */
@Injectable()
export class HelpService {
  constructor(private readonly prisma: PrismaService) {}

  /** No row answers empty: the person has seen nothing yet */
  async view(authUserId: string): Promise<HelpProgressReply> {
    const row = await this.prisma.helpProgress.findUnique({
      where: { authUserId },
      select: { welcomeDismissedAt: true, stepsDone: true, tipsSeen: true },
    });
    return reply(row);
  }

  /**
   * One upsert: the conflict branch locks the row and reads its latest arrays, so two tabs adding
   * different ids keep both, and an id already there is never added again. The date is set only
   * while it is null.
   */
  async change(
    authUserId: string,
    dto: HelpChangeDto,
  ): Promise<HelpProgressReply> {
    const change = parseHelpChange(dto);
    const dismiss = change.kind === 'dismiss';
    const step = change.kind === 'step' ? change.id : null;
    const tip = change.kind === 'tip' ? change.id : null;
    const rows = await this.prisma.$queryRaw<Row[]>`
      INSERT INTO "help_progress" AS h
        ("auth_user_id", "welcome_dismissed_at", "steps_done", "tips_seen", "updated_at")
      VALUES (
        ${authUserId}::uuid,
        CASE WHEN ${dismiss}::boolean THEN now() END,
        CASE WHEN ${step}::varchar IS NULL THEN ARRAY[]::varchar(30)[]
             ELSE ARRAY[${step}::varchar(30)] END,
        CASE WHEN ${tip}::varchar IS NULL THEN ARRAY[]::varchar(30)[]
             ELSE ARRAY[${tip}::varchar(30)] END,
        now()
      )
      ON CONFLICT ("auth_user_id") DO UPDATE SET
        "welcome_dismissed_at" = COALESCE(h."welcome_dismissed_at", EXCLUDED."welcome_dismissed_at"),
        "steps_done" = CASE
          WHEN ${step}::varchar IS NULL OR ${step}::varchar = ANY(h."steps_done") THEN h."steps_done"
          ELSE array_append(h."steps_done", ${step}::varchar(30)) END,
        "tips_seen" = CASE
          WHEN ${tip}::varchar IS NULL OR ${tip}::varchar = ANY(h."tips_seen") THEN h."tips_seen"
          ELSE array_append(h."tips_seen", ${tip}::varchar(30)) END,
        "updated_at" = now()
      RETURNING "welcome_dismissed_at" AS "welcomeDismissedAt",
                "steps_done"::text[] AS "stepsDone",
                "tips_seen"::text[] AS "tipsSeen"`;
    return reply(rows[0]);
  }
}
