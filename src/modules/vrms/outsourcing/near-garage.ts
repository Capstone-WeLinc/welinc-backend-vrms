// Spec 0040, AC-2: VMMS gives a shop one free text address and a garage only a name, so "near" is
// a small list of areas per garage, matched against whole comma parts of the address ("Rizal
// Avenue" is not Rizal). It only orders the picker; no shop is ever hidden or refused.

const AREAS: readonly { garage: RegExp; places: readonly string[] }[] = [
  { garage: /\b(sta\.?|santa) rosa\b/i, places: ['laguna'] },
  { garage: /\bmarikina\b/i, places: ['marikina', 'marikina city', 'rizal'] },
  { garage: /\bpulilan\b/i, places: ['bulacan'] },
];

export function nearGarage(
  garageName: string,
  address: string | null | undefined,
): boolean {
  const area = AREAS.find((a) => a.garage.test(garageName));
  if (!area || !address) return false;
  return address
    .split(',')
    .map((part) =>
      part
        .replace(/\d{4}\s*$/, '')
        .trim()
        .toLowerCase(),
    )
    .some((part) => area.places.includes(part));
}
