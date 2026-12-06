import { Applies, countTrucks } from './knowledge-applies';

const fleet = [
  { id: 'a', make: 'Isuzu', model: 'Elf NKR' },
  { id: 'b', make: 'Isuzu', model: 'Elf NKR' },
  { id: 'c', make: 'Hino', model: '300 Dutro' },
  { id: 'd', make: 'Fuso', model: 'Canter FE85' },
];
const pin = (vehicleId: string, retired = false) => ({
  vehicleId,
  plate: vehicleId,
  make: null,
  model: 'x',
  retired,
});

describe('countTrucks', () => {
  it('counts the whole fleet when nothing is listed', () => {
    expect(countTrucks({ models: [], pins: [] }, fleet)).toBe(4);
  });
  it('counts listed models, and a pinned truck of a listed model once', () => {
    const a: Applies = {
      models: [
        { makeKey: 'isuzu', modelKey: 'elf nkr', label: 'Isuzu Elf NKR' },
      ],
      pins: [pin('a'), pin('c')],
    };
    expect(countTrucks(a, fleet)).toBe(3);
  });
  it('leaves out a retired pin and a pin outside the fleet', () => {
    expect(countTrucks({ models: [], pins: [pin('c', true)] }, fleet)).toBe(0);
    expect(countTrucks({ models: [], pins: [pin('zz')] }, fleet)).toBe(0);
  });
});
