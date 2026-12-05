import { Prisma } from '@prisma/client';
import type { EntryContent } from './knowledge-content';

// Spec 0044: content as a response reads it, its ids resolved to names and plates.

export async function describeContent(
  db: Prisma.TransactionClient,
  content: EntryContent,
  options: { costs: boolean; retiredPins: boolean },
) {
  const [category, component, vehicles] = await Promise.all([
    db.issueCategory.findUnique({
      where: { id: content.categoryId },
      select: { id: true, name: true, isActive: true },
    }),
    content.componentId
      ? db.knowledgeComponent.findUnique({
          where: { id: content.componentId },
          select: { id: true, name: true, isActive: true },
        })
      : null,
    db.vehicle.findMany({
      where: { id: { in: content.vehicleIds } },
      orderBy: { plateNumber: 'asc' },
      select: {
        id: true,
        plateNumber: true,
        make: true,
        model: true,
        isActive: true,
        deletedAt: true,
      },
    }),
  ]);
  const trucks = vehicles.map((v) => ({
    vehicleId: v.id,
    plate: v.plateNumber,
    model: [v.make, v.model].filter(Boolean).join(' '),
    retired: !v.isActive || v.deletedAt !== null,
  }));

  return {
    name: content.name,
    category,
    component,
    suggestedPriority: content.suggestedPriority,
    estimatedHours: content.estimatedHours,
    safetyNotes: content.safetyNotes,
    symptoms: content.symptoms,
    descriptionTemplate: content.descriptionTemplate,
    steps: content.steps.map((text, i) => ({ position: i + 1, text })),
    parts: content.parts.map((p, i) => ({
      id: p.id,
      position: i + 1,
      name: p.name,
      quantity: p.quantity,
      partNumber: p.partNumber,
      ...(options.costs ? { estimatedUnitCost: p.estimatedUnitCost } : {}),
    })),
    appliesTo: {
      truckModels: content.truckModels.map((m) => ({
        make: m.makeKey,
        model: m.modelKey,
        label: m.label,
      })),
      // AC-43: a retired pin shows to editors only
      trucks: trucks.filter((t) => options.retiredPins || !t.retired),
    },
  };
}
