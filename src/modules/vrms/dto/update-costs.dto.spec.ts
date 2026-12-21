import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateCostsDto } from './update-costs.dto';
import { UpdateRepairStatusDto } from './update-repair-status.dto';

const at = '2026-11-01T01:00:00.000Z';
const failing = (dto: object) => validateSync(dto).map((e) => e.property);

describe('cost input limits', () => {
  const costs = (body: object) =>
    failing(
      plainToInstance(UpdateCostsDto, {
        isLumpSum: false,
        lastUpdatedAt: at,
        ...body,
      }),
    );
  const part = { description: 'Brake pad', unitCost: 100, quantity: 2 };

  it('takes ordinary amounts, up to the column limit', () => {
    expect(
      costs({ laborCost: 99_999_999.99, parts: [{ ...part, unitCost: 0.5 }] }),
    ).toEqual([]);
  });

  it('refuses amounts the database cannot hold and part quantities that are not whole', () => {
    expect(costs({ partsCost: 1e8, laborCost: 1e12 })).toEqual([
      'partsCost',
      'laborCost',
    ]);
    for (const bad of [
      { quantity: 1.5 },
      { quantity: 1e10 },
      { unitCost: 1e8 },
    ]) {
      expect(costs({ parts: [{ ...part, ...bad }] })).toEqual(['parts']);
    }
  });

  it('answers in plain words, not the field name', () => {
    const errors = validateSync(
      plainToInstance(UpdateCostsDto, {
        isLumpSum: true,
        lastUpdatedAt: at,
        partsCost: 1e18,
      }),
    );
    expect(Object.values(errors[0].constraints ?? {})).toEqual([
      'Enter 99,999,999.99 or less.',
    ]);
  });

  it('limits the costs sent with a status move too', () => {
    const dto = plainToInstance(UpdateRepairStatusDto, {
      status: 'CLOSED',
      lastUpdatedAt: at,
      partsCost: 1e8,
      laborCost: 1e8,
    });
    expect(failing(dto)).toEqual(['partsCost', 'laborCost']);
  });
});
