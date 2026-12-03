import { spawnSync } from 'node:child_process';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  confidenceOf,
  type DiagnosisInput,
  type DiagnosisResult,
  type SimilarCase,
} from '../../src/modules/ai/diagnosis-prompt';
import { withoutSystemPrefix } from '../../src/modules/knowledge/knowledge-grouping';
import { PROBLEMS, type Problem } from './catalog';
import type { SeededEntry } from './knowledge.seed';
import { between, chance, DAY, int, pick, shuffle, uuid } from './random';
import { isFinished } from '../../src/modules/vrms/ticket-statuses';
import { seedActor } from './shared-ids';
import { DEMO_MECHANICS } from './showcase';

// Spec 0032, AC-15: past AI diagnoses on about one in five tickets from the last 6 months, as the
// diagnosis service stores them, with mechanic feedback on about two thirds. No AI call is made:
// each result comes from the knowledge entry the ticket's first issue matches.

const SHARE = 0.2;
const FEEDBACK_SHARE = 0.67;
const SIMILAR_LIMIT = 5;
const HISTORY_LIMIT = 5;
/** The model a real run stores: GEMINI_MODEL, else the env schema's default (src/config/env.ts). */
const MODEL = process.env['GEMINI_MODEL']?.trim() || 'gemini-3.5-flash-lite';

const SAFETY: Record<string, string> = {
  Brakes:
    'Do not dispatch the truck until the brakes pass a road test with a load.',
  Electrical:
    'Disconnect the battery before working on the wiring, and check for burnt insulation.',
  Engine:
    'Let the engine cool before opening the radiator cap or touching the exhaust.',
  Suspension:
    'Support the chassis on stands, never on the jack alone, before removing springs.',
  Transmission:
    'Chock the wheels and keep the truck out of gear while working under it.',
  Tires:
    'Deflate the tyre fully before removing a split rim, and stand clear of it.',
};

const HELPFUL_NOTES = [
  'Matched what we found, saved time on the diagnosis.',
  'The similar cases pointed us to the right part.',
  'Good list of causes, the second one was it.',
];
const NOT_HELPFUL_NOTES = [
  'Too general, we still had to test everything.',
  'It missed that the wiring was the problem, not the part.',
];

export async function seedAiHistory(
  prisma: PrismaClient,
  now: number,
  entries: Map<string, SeededEntry>,
) {
  const problemByEntry = new Map<string, Problem>();
  for (const p of PROBLEMS) {
    const e = entries.get(p.key);
    if (e) problemByEntry.set(e.id, p);
  }
  const tickets = await prisma.repairTicket.findMany({
    where: { createdAt: { gte: new Date(now - 182 * DAY) } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      repairNumber: true,
      repairStatus: true,
      vehicleId: true,
      createdAt: true,
      workStartedAt: true,
      closedAt: true,
      vehicle: { select: { plateNumber: true, model: true } },
      issues: {
        orderBy: { createdAt: 'asc' },
        select: { id: true, description: true, knowledgeEntryId: true },
      },
      assignments: {
        orderBy: { assignedAt: 'asc' },
        select: { mechanic: { select: { authUserId: true } } },
      },
    },
  });
  // Every issue in the history, to find earlier cases like this one
  const allIssues = await prisma.repairIssue.findMany({
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      description: true,
      knowledgeEntryId: true,
      createdAt: true,
      repairTicket: {
        select: {
          id: true,
          repairNumber: true,
          vehicleId: true,
          repairStatus: true,
          closedAt: true,
        },
      },
    },
  });
  const partPrices = new Map<string, number>();
  for (const row of await prisma.$queryRaw<
    { description: string; avg: number }[]
  >`SELECT description, ROUND(AVG(unit_cost), 2)::float8 AS avg FROM repair_parts GROUP BY description ORDER BY description`) {
    partPrices.set(row.description, row.avg);
  }

  const demoIds = new Set(DEMO_MECHANICS.map((e) => seedActor(e).actorUserId));
  const diagnoses: Prisma.AiDiagnosisCreateManyInput[] = [];
  const feedback: Prisma.AiDiagnosisFeedbackCreateManyInput[] = [];
  for (const t of tickets) {
    const first = t.issues[0];
    const problem = first?.knowledgeEntryId
      ? problemByEntry.get(first.knowledgeEntryId)
      : undefined;
    const requester = t.assignments[0]?.mechanic.authUserId;
    // Every open ticket of a demo login has a diagnosis to show
    const demoOpen =
      !isFinished(t.repairStatus) &&
      t.assignments.some((a) => demoIds.has(a.mechanic.authUserId));
    if (!problem || !requester || (!demoOpen && !chance(SHARE))) continue;

    // Run while the ticket was open: soon after the work started, else soon after it was logged
    const from = +(t.workStartedAt ?? t.createdAt);
    const until = Math.min(+(t.closedAt ?? now), now);
    const at = Math.min(from + between(0.1, 3) * 3_600_000, until - 60_000);
    if (at <= +t.createdAt) continue;

    const issues = t.issues.map((i) => withoutSystemPrefix(i.description));
    const similar: SimilarCase[] = shuffle(
      allIssues.filter(
        (i) =>
          i.knowledgeEntryId === first.knowledgeEntryId &&
          i.repairTicket.id !== t.id &&
          +i.createdAt < at,
      ),
    )
      .slice(0, SIMILAR_LIMIT)
      .map((i) => ({
        issueId: i.id,
        ticketId: i.repairTicket.id,
        repairNumber: i.repairTicket.repairNumber,
        description: i.description,
        similarity: Math.round(between(0.62, 0.94) * 1000) / 1000,
      }))
      .sort((a, b) => b.similarity - a.similarity);
    const vehicleHistory = allIssues
      .filter(
        (i) =>
          i.repairTicket.vehicleId === t.vehicleId &&
          i.repairTicket.id !== t.id &&
          +i.createdAt < at,
      )
      .reduce<DiagnosisInput['vehicleHistory']>((list, i) => {
        const found = list.find((h) => h.ticketId === i.repairTicket.id);
        const text = withoutSystemPrefix(i.description);
        if (found) found.issues.push(text);
        else
          list.push({
            ticketId: i.repairTicket.id,
            repairNumber: i.repairTicket.repairNumber,
            // As it was then: finished before this run, else still open
            status:
              i.repairTicket.closedAt && +i.repairTicket.closedAt < at
                ? i.repairTicket.repairStatus
                : 'IN_PROGRESS',
            closedAt:
              i.repairTicket.closedAt && +i.repairTicket.closedAt < at
                ? i.repairTicket.closedAt.toISOString()
                : null,
            issues: [text],
          });
        return list;
      }, [])
      .reverse()
      .slice(0, HISTORY_LIMIT);

    const input: DiagnosisInput = {
      symptom: issues.join('. '),
      issues,
      vehiclePlate: t.vehicle.plateNumber,
      vehicleModel: t.vehicle.model,
      vehicleHistory,
    };
    const causes = shuffle(problem.rootCauses).slice(0, int(2, 3));
    const result: DiagnosisResult = {
      summary: `Most likely ${causes[0].toLowerCase()}. ${pick(problem.fixes)}`,
      predictedCategory: problem.category,
      predictedPriority: problem.priority,
      estimatedHours:
        Math.round(((problem.laborHours[0] + problem.laborHours[1]) / 2) * 4) /
        4,
      probableCauses: causes,
      recommendedParts: problem.parts.slice(0, 3).map((p) => ({
        partName: p.name,
        estCostPhp: partPrices.get(p.name) ?? null,
      })),
      safetyNote:
        SAFETY[problem.category] ??
        'Park the truck on level ground with the wheels chocked before work.',
    };
    const id = uuid();
    diagnoses.push({
      id,
      repairTicketId: t.id,
      requestedByUserId: requester,
      input: input,
      similar: similar,
      result: result,
      model: MODEL,
      confidence: confidenceOf(similar, vehicleHistory.length),
      latencyMs: int(1800, 6500),
      createdAt: new Date(at),
    });
    if (chance(FEEDBACK_SHARE)) {
      const helpful = chance(0.8);
      const fedAt = new Date(Math.min(at + between(0.2, 6) * 3_600_000, now));
      feedback.push({
        diagnosisId: id,
        userId: requester,
        helpful,
        rating: helpful ? int(4, 5) : int(1, 3),
        comment: chance(0.35)
          ? pick(helpful ? HELPFUL_NOTES : NOT_HELPFUL_NOTES)
          : null,
        createdAt: fedAt,
        updatedAt: fedAt,
      });
    }
  }
  await prisma.aiDiagnosis.createMany({ data: diagnoses });
  await prisma.aiDiagnosisFeedback.createMany({ data: feedback });
  console.log(
    `  AI history: ${diagnoses.length} diagnoses on ${tickets.length} tickets from the last 6 months, ${feedback.length} with feedback`,
  );
}

/**
 * AC-15: the issues' embeddings, through the existing `ai:embed-all` script, only when a key is
 * set. A failure there leaves the catch up job to finish later, so it never fails the seed.
 */
export function embedIssues() {
  if (!process.env['GEMINI_API_KEY']?.trim()) {
    console.log(
      '  Embeddings skipped: no GEMINI_API_KEY (the catch up job builds them once a key is set)\n',
    );
    return;
  }
  console.log('  Building embeddings with ai:embed-all...');
  const run = spawnSync('npm', ['run', 'ai:embed-all'], { stdio: 'inherit' });
  if (run.status !== 0) {
    console.log(
      `  ai:embed-all stopped (exit ${run.status ?? 'none'}); the catch up job fills the rest\n`,
    );
  }
}
