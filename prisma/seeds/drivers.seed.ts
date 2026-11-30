import { createHash } from 'node:crypto';
import { Driver, PrismaClient } from '@prisma/client';
import { DRIVER_PEOPLE, SeedPerson } from './shared-ids';

/**
 * Spec 0032, AC-10: an LTO style licence number (letter, two digits, dash, two digits, dash, six
 * digits), worked out from the person's fixed id, so it is the same on every reseed.
 */
export function licenceFor(personId: string) {
  const h = createHash('sha256').update(`welinc-driver:${personId}`).digest();
  const letters = 'ABCDEFGHJKLMNPRSTUVWZ';
  const digits = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => h[from + i] % 10).join('');
  return `${letters[h[0] % letters.length]}${digits(1, 2)}-${digits(3, 2)}-${digits(5, 6)}`;
}

/** The drivers on VRMS tickets: exactly the people.json people with a BMS Driver role. */
export type SeededDriver = { person: SeedPerson; driver: Driver };

export async function seedDrivers(
  prisma: PrismaClient,
): Promise<SeededDriver[]> {
  console.log('Creating drivers from people.json...');

  const drivers: SeededDriver[] = [];
  for (const person of DRIVER_PEOPLE) {
    drivers.push({
      person,
      driver: await prisma.driver.create({
        data: {
          name: person.name,
          licenseNumber: licenceFor(person.id),
          isVerified: true,
          isActive: true,
        },
      }),
    });
  }

  console.log(`  Created ${drivers.length} drivers\n`);
  return drivers;
}
