import { nearGarage } from './near-garage';

describe('nearGarage (spec 0040, AC-2)', () => {
  it.each([
    ['Sta. Rosa', 'National Highway, Calamba, Laguna'],
    ['Santa Rosa', 'Balibago, Santa Rosa, Laguna 4026'],
    ['Marikina', 'Sumulong Highway, Marikina City'],
    ['Marikina', 'Ortigas Avenue, Antipolo, Rizal'],
    ['Pulilan', 'MacArthur Highway, Malolos, Bulacan'],
  ])('%s is near %s', (garage, address) => {
    expect(nearGarage(garage, address)).toBe(true);
  });

  it.each([
    ['Marikina', 'Rizal Avenue, Santa Cruz, Manila'],
    ['Sta. Rosa', 'Maharlika Highway, Santa Rosa, Nueva Ecija'],
    ['Pulilan', 'McArthur Highway, Malinta, Valenzuela City'],
    ['Pulilan', null],
    ['Davao', 'Calamba, Laguna'],
  ])('%s is not near %s', (garage, address) => {
    expect(nearGarage(garage, address)).toBe(false);
  });
});
