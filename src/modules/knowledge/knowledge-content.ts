import { BadRequestException } from '@nestjs/common';
import { Prisma, RepairPriority } from '@prisma/client';
import { randomUUID } from 'crypto';
import type { EntryFieldsDto } from './dto/entry-fields.dto';
import { EntrySnapshot, hoursText, numberedList } from './knowledge-changes';

// Spec 0044: the one shape of a fix's content. The live tables, a draft and a version snapshot all
// hold it, and writeContent is the only writer of the live tables.

export type PartLine = {
  id: string;
  name: string;
  quantity: number;
  partNumber: string | null;
  estimatedUnitCost: number | null;
};

export type TruckModel = { makeKey: string; modelKey: string; label: string };

export type EntryContent = {
  name: string;
  categoryId: string;
  componentId: string | null;
  suggestedPriority: RepairPriority;
  estimatedHours: number | null;
  safetyNotes: string | null;
  symptoms: string;
  descriptionTemplate: string | null;
  steps: string[];
  parts: PartLine[];
  truckModels: TruckModel[];
  vehicleIds: string[];
};

type Db = Prisma.TransactionClient;

/** trim + lowercase, the way Applies to compares makes and models (AC-43). */
export const modelKey = (value: string | null | undefined) =>
  (value ?? '').trim().toLowerCase();

/**
 * The content a save asks for. A field left out keeps `base`'s value. A part line keeps its id
 * when it names one `base` holds (or, with no id, one with the same name); otherwise it is new
 * (AC-22).
 */
export function contentFromDto(
  dto: EntryFieldsDto,
  base: EntryContent | null,
): EntryContent {
  const free = new Map((base?.parts ?? []).map((p) => [p.id, p]));
  const take = (id: string | undefined, name: string) => {
    const found = id
      ? free.get(id)
      : [...free.values()].find((p) => modelKey(p.name) === modelKey(name));
    if (found) free.delete(found.id);
    return found;
  };
  // Lines that name their id claim it first, so a name match never steals it
  const sent = dto.parts ?? [];
  const byId = sent.map((p) => (p.id ? take(p.id, p.name) : undefined));
  const parts = sent.map((p, i): PartLine => {
    const old = byId[i] ?? (p.id ? undefined : take(undefined, p.name));
    return {
      id: old?.id ?? randomUUID(),
      name: p.name,
      quantity: p.quantity ?? old?.quantity ?? 1,
      partNumber:
        p.partNumber === undefined ? (old?.partNumber ?? null) : p.partNumber,
      estimatedUnitCost:
        p.estimatedUnitCost === undefined
          ? (old?.estimatedUnitCost ?? null)
          : p.estimatedUnitCost,
    };
  });

  const models = dto.truckModels?.map((m) => ({
    makeKey: modelKey(m.make),
    modelKey: modelKey(m.model),
    label: [m.make?.trim(), m.model.trim()].filter(Boolean).join(' '),
  }));

  return {
    name: dto.name,
    categoryId: dto.categoryId,
    componentId:
      dto.componentId === undefined
        ? // A component never outlives a change of system
          base?.categoryId === dto.categoryId
          ? base.componentId
          : null
        : dto.componentId,
    suggestedPriority: dto.suggestedPriority,
    estimatedHours: dto.estimatedHours ?? null,
    safetyNotes: dto.safetyNotes ?? null,
    symptoms: dto.symptoms,
    descriptionTemplate: dto.descriptionTemplate ?? null,
    steps: dto.steps,
    parts,
    truckModels: models
      ? [
          ...new Map(
            models.map((m) => [`${m.makeKey}|${m.modelKey}`, m]),
          ).values(),
        ]
      : (base?.truckModels ?? []),
    vehicleIds: dto.vehicleIds ?? base?.vehicleIds ?? [],
  };
}

export const CONTENT_INCLUDE = {
  steps: { orderBy: { position: 'asc' } },
  parts: { orderBy: { position: 'asc' } },
  truckModels: { orderBy: { label: 'asc' } },
  trucks: true,
} satisfies Prisma.KnowledgeEntryInclude;

type LiveEntry = Prisma.KnowledgeEntryGetPayload<{
  include: typeof CONTENT_INCLUDE;
}>;

const money = (value: Prisma.Decimal | null) =>
  value == null ? null : Number(value);

export function contentFromEntry(e: LiveEntry): EntryContent {
  return {
    name: e.name,
    categoryId: e.categoryId,
    componentId: e.componentId ?? null,
    suggestedPriority: e.suggestedPriority,
    estimatedHours: money(e.estimatedHours),
    safetyNotes: e.safetyNotes,
    symptoms: e.symptoms,
    descriptionTemplate: e.descriptionTemplate,
    steps: e.steps.map((s) => s.text),
    parts: e.parts.map((p) => ({
      id: p.id,
      name: p.name,
      quantity: p.quantity,
      partNumber: p.partNumber,
      estimatedUnitCost: money(p.estimatedUnitCost),
    })),
    truckModels: e.truckModels.map((m) => ({
      makeKey: m.makeKey,
      modelKey: m.modelKey,
      label: m.label,
    })),
    vehicleIds: e.trucks.map((t) => t.vehicleId),
  };
}

/** The entry row's own columns. */
export function entryColumns(c: EntryContent) {
  return {
    name: c.name,
    nameKey: c.name.trim().toLowerCase(),
    categoryId: c.categoryId,
    componentId: c.componentId,
    suggestedPriority: c.suggestedPriority,
    estimatedHours: c.estimatedHours,
    symptoms: c.symptoms,
    descriptionTemplate: c.descriptionTemplate,
    safetyNotes: c.safetyNotes,
  };
}

/** Rewrites the stored search words (the SQL function of migration 20261210000000). */
export async function refreshSearch(db: Db, entryIds: string[]) {
  if (entryIds.length === 0) return;
  await db.$executeRaw`
    UPDATE knowledge_entries SET search_vector = knowledge_search_vector(id)
    WHERE id = ANY(${entryIds}::uuid[])`;
}

/**
 * Writes the steps, part lines and Applies to of one fix. Part lines are upserted by id, never
 * deleted and recreated, so ticket parts keep their link (AC-22).
 */
export async function writeChildren(db: Db, entryId: string, c: EntryContent) {
  await db.knowledgeEntryStep.deleteMany({ where: { entryId } });
  await db.knowledgeEntryStep.createMany({
    data: c.steps.map((text, i) => ({ entryId, position: i + 1, text })),
  });

  await db.knowledgeEntryPart.deleteMany({
    where: { entryId, id: { notIn: c.parts.map((p) => p.id) } },
  });
  // Out of the way first, so no write meets another line's position
  await db.knowledgeEntryPart.updateMany({
    where: { entryId },
    data: { position: { increment: 1000 } },
  });
  const kept = new Set(
    (
      await db.knowledgeEntryPart.findMany({
        where: { entryId },
        select: { id: true },
      })
    ).map((p) => p.id),
  );
  for (const [i, { id, ...line }] of c.parts.entries()) {
    const data = { ...line, position: i + 1 };
    if (kept.has(id)) {
      await db.knowledgeEntryPart.update({ where: { id }, data });
    } else {
      await db.knowledgeEntryPart.create({ data: { ...data, id, entryId } });
    }
  }

  await db.knowledgeEntryTruckModel.deleteMany({ where: { entryId } });
  await db.knowledgeEntryTruckModel.createMany({
    data: c.truckModels.map((m) => ({ ...m, entryId })),
  });
  await db.knowledgeEntryTruck.deleteMany({ where: { entryId } });
  await db.knowledgeEntryTruck.createMany({
    data: c.vehicleIds.map((vehicleId) => ({ entryId, vehicleId })),
  });
}

const refuse = (message: string, field: string) =>
  new BadRequestException({
    statusCode: 400,
    error: 'Bad Request',
    message: [message],
    field,
  });

/**
 * What a write must still be true of the content: an active system, an active component of that
 * system, and pinned trucks that exist. A pin already held stays even once its truck is retired
 * (AC-43); a new one must not be retired. A system or component the live fix already has may be
 * kept on an in place edit (`held`), never published again once inactive (AC-26).
 */
export async function checkContent(
  db: Db,
  c: EntryContent,
  held: Partial<
    Pick<EntryContent, 'categoryId' | 'componentId' | 'vehicleIds'>
  > | null,
) {
  const category = await db.issueCategory.findUnique({
    where: { id: c.categoryId },
  });
  if (!category || (!category.isActive && held?.categoryId !== c.categoryId)) {
    throw refuse('Choose an active category.', 'categoryId');
  }

  let componentName: string | null = null;
  if (c.componentId) {
    const component = await db.knowledgeComponent.findUnique({
      where: { id: c.componentId },
    });
    if (!component || component.categoryId !== c.categoryId) {
      throw refuse('Pick a component of this system.', 'componentId');
    }
    if (!component.isActive && held?.componentId !== c.componentId) {
      throw refuse(
        `The component '${component.name}' is no longer active. Pick another.`,
        'componentId',
      );
    }
    componentName = component.name;
  }

  const pinned = c.vehicleIds.length
    ? await db.vehicle.findMany({
        where: { id: { in: c.vehicleIds } },
        select: {
          id: true,
          plateNumber: true,
          isActive: true,
          deletedAt: true,
        },
      })
    : [];
  if (pinned.length !== c.vehicleIds.length) {
    throw refuse('One of the trucks was not found.', 'vehicleIds');
  }
  const heldPins = new Set(held?.vehicleIds ?? []);
  const retired = pinned.find(
    (v) => (!v.isActive || v.deletedAt) && !heldPins.has(v.id),
  );
  if (retired) {
    throw refuse(`${retired.plateNumber} is retired.`, 'vehicleIds');
  }

  return {
    categoryName: category.name,
    componentName,
    plates: pinned.map((v) => v.plateNumber).sort(),
  };
}

/** The display strings the change log compares (spec 0007, AC-38). */
export function snapshotOf(
  c: EntryContent,
  names: {
    categoryName: string;
    componentName: string | null;
    plates: string[];
  },
): EntrySnapshot {
  const partText = (p: PartLine) =>
    [
      p.name,
      p.quantity > 1 ? `x${p.quantity}` : '',
      p.partNumber ? `(${p.partNumber})` : '',
    ]
      .filter(Boolean)
      .join(' ');
  const applies = [...c.truckModels.map((m) => m.label), ...names.plates];
  return {
    name: c.name,
    category: names.categoryName,
    component: names.componentName,
    suggestedPriority: c.suggestedPriority,
    estimatedHours: hoursText(c.estimatedHours),
    symptoms: c.symptoms,
    descriptionTemplate: c.descriptionTemplate,
    safetyNotes: c.safetyNotes,
    steps: numberedList(c.steps),
    parts: c.parts.length ? numberedList(c.parts.map(partText)) : null,
    appliesTo: applies.length ? applies.join(', ') : null,
  };
}
