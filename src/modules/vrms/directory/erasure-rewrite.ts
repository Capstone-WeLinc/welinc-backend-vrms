import { Prisma } from '@prisma/client';

// Suite spec 0012, AC-25: when welinc-auth erases a person, VRMS rewrites every name and email
// copy it keeps for that user id to "Deleted user" and null. Free text people typed (notes,
// comments) is left as written.

export const ERASED_NAME = 'Deleted user';

/**
 * Every column pair that copies a person's name or email beside their welinc-auth id, matched by
 * that id. A new copy column must join this list, or it leaks after an erasure:
 * `erasure-rewrite.spec.ts` reads `prisma/schema.prisma` and fails when one is missing.
 */
export const ERASURE_COPY_COLUMNS: readonly {
  table: string;
  idColumn: string;
  nameColumn?: string;
  emailColumn?: string;
}[] = [
  // Spec 0042: who checked a fix note, took a suggestion, or drafted a guide with AI
  {
    table: 'repair_issues',
    idColumn: 'fix_note_checked_by_user_id',
    nameColumn: 'fix_note_checked_by_name',
  },
  {
    table: 'ai_issue_suggestions',
    idColumn: 'accepted_by_user_id',
    nameColumn: 'accepted_by_name',
  },
  { table: 'ai_flags', idColumn: 'user_id', nameColumn: 'user_name' },
  {
    table: 'ai_flags',
    idColumn: 'resolved_by_user_id',
    nameColumn: 'resolved_by_name',
  },
  {
    table: 'ai_drafts',
    idColumn: 'created_by_user_id',
    emailColumn: 'created_by_email',
  },
  {
    table: 'mechanics',
    idColumn: 'auth_user_id',
    nameColumn: 'name',
    emailColumn: 'email',
  },
  {
    table: 'repair_tickets',
    idColumn: 'reported_by_user_id',
    nameColumn: 'reported_by_name',
  },
  {
    table: 'repair_tickets',
    idColumn: 'verified_by_user_id',
    nameColumn: 'verified_by_name',
  },
  {
    table: 'repair_tickets',
    idColumn: 'edited_by_user_id',
    nameColumn: 'edited_by_name',
  },
  // Spec 0029 (child 0005): who asked VMMS to retire or register a truck
  {
    table: 'retirement_requests',
    idColumn: 'requested_by_user_id',
    nameColumn: 'requested_by_name',
  },
  {
    table: 'register_requests',
    idColumn: 'requested_by_user_id',
    nameColumn: 'requested_by_name',
  },
  // Spec 0035 child 0002: who checked an issue on review
  {
    table: 'repair_issues',
    idColumn: 'reviewed_by_user_id',
    nameColumn: 'reviewed_by_name',
  },
  {
    table: 'ticket_assignments',
    idColumn: 'assigned_by_user_id',
    nameColumn: 'assigned_by_name',
  },
  // Spec 0038: who sent, closed and approved an outside shop job
  {
    table: 'outsourced_jobs',
    idColumn: 'sent_by_user_id',
    nameColumn: 'sent_by_name',
  },
  {
    table: 'outsourced_jobs',
    idColumn: 'closed_by_user_id',
    nameColumn: 'closed_by_name',
  },
  {
    table: 'outsourced_jobs',
    idColumn: 'approved_by_user_id',
    nameColumn: 'approved_by_name',
  },
  {
    table: 'attachments',
    idColumn: 'uploaded_by_user_id',
    nameColumn: 'uploaded_by_name',
  },
  {
    table: 'attachments',
    idColumn: 'deleted_by_user_id',
    nameColumn: 'deleted_by_name',
  },
  {
    // Spec 0029: the VRMS Admin who opened, added or rejected a VMMS referral
    table: 'referrals',
    idColumn: 'decided_by_user_id',
    nameColumn: 'decided_by_name',
  },
  {
    // Spec 0029 (child 0003): the VRMS Admin who answered a BMS expedite request
    table: 'expedite_requests',
    idColumn: 'decided_by_user_id',
    nameColumn: 'decided_by_name',
  },
  {
    // Spec 0034, AC-14: the transfer requester and whoever decided or withdrew it
    table: 'transfer_requests',
    idColumn: 'requested_by_user_id',
    nameColumn: 'requested_by_name',
  },
  {
    table: 'transfer_requests',
    idColumn: 'decided_by_user_id',
    nameColumn: 'decided_by_name',
  },
  // Spec 0049: who placed, decided or ended a hold
  {
    table: 'ticket_holds',
    idColumn: 'requested_by_user_id',
    nameColumn: 'requested_by_name',
  },
  {
    table: 'ticket_holds',
    idColumn: 'decided_by_user_id',
    nameColumn: 'decided_by_name',
  },
  {
    table: 'ticket_holds',
    idColumn: 'ended_by_user_id',
    nameColumn: 'ended_by_name',
  },
  // Spec 0039, AC-27: who corrected or removed a time entry
  {
    table: 'time_entries',
    idColumn: 'corrected_by_user_id',
    nameColumn: 'corrected_by_name',
  },
  {
    table: 'time_entries',
    idColumn: 'removed_by_user_id',
    nameColumn: 'removed_by_name',
  },
  {
    table: 'audit_logs',
    idColumn: 'actor_user_id',
    nameColumn: 'actor_name',
    emailColumn: 'actor_email',
  },
  {
    table: 'knowledge_entry_changes',
    idColumn: 'actor_user_id',
    nameColumn: 'actor_name',
    emailColumn: 'actor_email',
  },
  // Spec 0041: who owns and who last edited a saved report
  {
    table: 'saved_reports',
    idColumn: 'owner_user_id',
    nameColumn: 'owner_name',
  },
  {
    table: 'saved_reports',
    idColumn: 'updated_by_user_id',
    nameColumn: 'updated_by_name',
  },
  {
    // Spec 0031: the person whose action caused a bell item
    table: 'notifications',
    idColumn: 'actor_user_id',
    nameColumn: 'actor_name',
  },
  // permission_changes moved to welinc-auth (suite spec 0013, AC-30), whose erasure blanks it
  {
    table: 'setting_changes',
    idColumn: 'actor_user_id',
    nameColumn: 'actor_name',
    emailColumn: 'actor_email',
  },
  {
    table: 'lookup_value_changes',
    idColumn: 'actor_user_id',
    nameColumn: 'actor_name',
    emailColumn: 'actor_email',
  },
  {
    table: 'vehicle_changes',
    idColumn: 'actor_user_id',
    nameColumn: 'actor_name',
    emailColumn: 'actor_email',
  },
];

const q = (identifier: string) => `"${identifier.replace(/"/g, '""')}"`;

/**
 * Replaces, anywhere in an audit `changes` value, a string equal to the old name with
 * "Deleted user" and one equal to the old email (any case) with null. Answers the same object
 * when nothing matched.
 */
export function scrubChanges(
  value: unknown,
  oldName: string | null,
  oldEmail: string | null,
): unknown {
  if (typeof value === 'string') {
    if (oldName && value === oldName) return ERASED_NAME;
    if (oldEmail && value.toLowerCase() === oldEmail.toLowerCase()) return null;
    return value;
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const out = scrubChanges(item, oldName, oldEmail);
      if (out !== item) changed = true;
      return out;
    });
    return changed ? next : value;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const next: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const out = scrubChanges(item, oldName, oldEmail);
      if (out !== item) changed = true;
      next[key] = out;
    }
    return changed ? next : value;
  }
  return value;
}

/**
 * AC-25: inside the feed change's transaction. Turns on `vrms.erasure` for this transaction only
 * (the one way past the audit_logs trigger), reads the old name and email (the mechanics row,
 * else the newest audit row the person made), then rewrites every copy. Works with no mechanics
 * row too (a former mechanic now only in another system). Running it twice changes nothing more.
 */
export async function rewriteErased(
  tx: Prisma.TransactionClient,
  authUserId: string,
): Promise<{ rows: number }> {
  await tx.$queryRaw`SELECT set_config('vrms.erasure', 'on', true)`;

  const mechanic = await tx.mechanic.findUnique({
    where: { authUserId },
    select: { name: true, email: true },
  });
  const lastAudit = mechanic
    ? null
    : await tx.auditLog.findFirst({
        where: { actorUserId: authUserId, actorName: { not: ERASED_NAME } },
        orderBy: { createdAt: 'desc' },
        select: { actorName: true, actorEmail: true },
      });
  const oldName = mechanic?.name ?? lastAudit?.actorName ?? null;
  const oldEmail = mechanic?.email ?? lastAudit?.actorEmail ?? null;

  // Audit `changes` first, while the old values are known: only rows that mention them
  let rows = 0;
  const needles = [oldName, oldEmail].filter(
    (v): v is string => !!v && v !== ERASED_NAME,
  );
  if (needles.length > 0) {
    const candidates = await tx.$queryRaw<{ id: string; changes: unknown }[]>`
      SELECT "id", "changes" FROM "audit_logs"
       WHERE ${Prisma.join(
         needles.map(
           (n) =>
             Prisma.sql`"changes"::text ILIKE ${'%' + n.replace(/[\\%_]/g, (c) => '\\' + c) + '%'}`,
         ),
         ' OR ',
       )}`;
    for (const row of candidates) {
      const next = scrubChanges(row.changes, oldName, oldEmail);
      if (next === row.changes) continue;
      rows += await tx.$executeRaw`
        UPDATE "audit_logs" SET "changes" = ${JSON.stringify(next)}::jsonb WHERE "id" = ${row.id}::uuid`;
    }
  }

  // Spec 0031: a bell item's text was filled with the actor's name when it was made, so swap it
  // out before the name column below forgets which name to look for. Cut to the column widths
  // (title 120, message 300): a shorter name grows the text, and an error here stops the sync
  rows += await tx.$executeRaw`
    UPDATE "notifications"
       SET "title" = left(replace("title", "actor_name", ${ERASED_NAME}), 120),
           "message" = left(replace("message", "actor_name", ${ERASED_NAME}), 300)
     WHERE "actor_user_id" = ${authUserId}::uuid
       AND "actor_name" IS DISTINCT FROM ${ERASED_NAME}
       AND "actor_name" <> ''`;

  // Some items name a person who isn't their actor (an account deleted, a handoff's replacement)
  if (oldName && oldName !== ERASED_NAME) {
    for (const key of ['personName', 'replacement']) {
      rows += await tx.$executeRaw`
        UPDATE "notifications"
           SET "title" = left(replace("title", ${oldName}, ${ERASED_NAME}), 120),
               "message" = left(replace("message", ${oldName}, ${ERASED_NAME}), 300),
               "data" = jsonb_set("data", ARRAY[${key}], to_jsonb(${ERASED_NAME}::text))
         WHERE "data" ->> ${key} = ${oldName}`;
    }
  }

  // Spec 0041, AC-44: their starred reports are theirs alone, so the rows go
  await tx.reportFavorite.deleteMany({ where: { userId: authUserId } });
  // Spec 0054: their first time help progress is theirs alone too
  await tx.helpProgress.deleteMany({ where: { authUserId } });
  // Spec 0041: their subscriptions and private saved reports go; shared ones stay, renamed below
  await tx.reportSubscription.deleteMany({ where: { userId: authUserId } });
  await tx.savedReport.deleteMany({
    where: { ownerUserId: authUserId, shared: false },
  });

  for (const copy of ERASURE_COPY_COLUMNS) {
    const sets: string[] = [];
    if (copy.nameColumn) sets.push(`${q(copy.nameColumn)} = '${ERASED_NAME}'`);
    if (copy.emailColumn) sets.push(`${q(copy.emailColumn)} = NULL`);
    const differs: string[] = [];
    if (copy.nameColumn)
      differs.push(`${q(copy.nameColumn)} IS DISTINCT FROM '${ERASED_NAME}'`);
    if (copy.emailColumn) differs.push(`${q(copy.emailColumn)} IS NOT NULL`);
    // Identifiers come only from the constant above; the id is a bound parameter
    rows += await tx.$executeRawUnsafe(
      `UPDATE ${q(copy.table)} SET ${sets.join(', ')}
        WHERE ${q(copy.idColumn)} = $1::uuid AND (${differs.join(' OR ')})`,
      authUserId,
    );
  }
  return { rows };
}
