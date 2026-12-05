import { contentFromDto, EntryContent } from './knowledge-content';
import { diffContent } from './knowledge-diff';
import type { EntryFieldsDto } from './dto/entry-fields.dto';

// Spec 0044, AC-22: a part line keeps its id for its whole life. AC-18: compare.

const base: EntryContent = {
  name: 'Brake pads worn',
  categoryId: 'c1',
  componentId: 'k1',
  suggestedPriority: 'HIGH',
  estimatedHours: 2,
  safetyNotes: null,
  symptoms: 'Squealing when braking',
  descriptionTemplate: null,
  steps: ['Lift the truck', 'Torque to spec'],
  parts: [
    {
      id: 'p1',
      name: 'Pad set',
      quantity: 2,
      partNumber: 'X1',
      estimatedUnitCost: 900,
    },
    {
      id: 'p2',
      name: 'Grease',
      quantity: 1,
      partNumber: null,
      estimatedUnitCost: null,
    },
  ],
  truckModels: [],
  vehicleIds: ['v1'],
};

const dto = (changes: Partial<EntryFieldsDto>) => ({
  name: base.name,
  categoryId: 'c1',
  suggestedPriority: 'HIGH',
  symptoms: base.symptoms,
  steps: base.steps,
  ...changes,
});

describe('contentFromDto', () => {
  it('keeps ids by id or by name, and gives a new line a new one', () => {
    const { parts } = contentFromDto(
      dto({
        parts: [
          { name: 'grease' },
          { id: 'p1', name: 'Pad kit' },
          { name: 'Shim' },
        ],
      }),
      base,
    );
    expect(parts[0]).toMatchObject({ id: 'p2', name: 'grease' });
    expect(parts[1]).toMatchObject({ id: 'p1', quantity: 2, partNumber: 'X1' });
    expect(['p1', 'p2']).not.toContain(parts[2].id);
  });

  it('ignores an id the guide does not hold', () => {
    const { parts } = contentFromDto(
      dto({ parts: [{ id: 'other', name: 'Pad set' }] }),
      base,
    );
    expect(parts[0].id).not.toBe('other');
  });

  it('keeps what is left out, and drops the component with a change of system', () => {
    expect(contentFromDto(dto({}), base)).toMatchObject({
      componentId: 'k1',
      vehicleIds: ['v1'],
    });
    expect(
      contentFromDto(dto({ categoryId: 'c2' }), base).componentId,
    ).toBeNull();
  });

  it('keys truck models trimmed and lowercased, once each', () => {
    const { truckModels } = contentFromDto(
      dto({
        truckModels: [
          { make: 'Isuzu', model: 'Elf NKR' },
          { make: 'ISUZU', model: 'elf nkr' },
        ],
      }),
      null,
    );
    expect(truckModels).toHaveLength(1);
    expect(truckModels[0]).toMatchObject({
      makeKey: 'isuzu',
      modelKey: 'elf nkr',
    });
  });
});

describe('diffContent', () => {
  it('reads steps and parts as added, removed and reworded', () => {
    const next: EntryContent = {
      ...base,
      steps: ['Lift the truck', 'Torque to 450 Nm', 'Road test'],
      parts: [{ ...base.parts[0], quantity: 4 }],
    };
    const diff = diffContent(base, next);
    expect(diff.steps.map((s) => s.type)).toEqual([
      'same',
      'reworded',
      'added',
    ]);
    expect(diff.parts.map((p) => p.type)).toEqual(['reworded', 'removed']);
  });
});
