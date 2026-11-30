import { NestFactory } from '@nestjs/core';
import { ConflictException } from '@nestjs/common';
import { AppModule } from '../../src/app.module';
import { DirectorySync } from '../../src/modules/vrms/directory/directory-sync.service';

/**
 * Spec 0032, AC-12: one full directory sync, so `vrms_people` holds everyone and the bell seed
 * finds its recipients. Boots the application context the way `fleet-link.ts` does. A running
 * backend's 30 second poll may hold the lease for a moment, so a busy answer is tried again.
 * Any other failure fails the seed.
 */
export async function syncDirectory() {
  console.log('Reading the people directory from welinc-auth...');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });
  try {
    const sync = app.get(DirectorySync);
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await sync.recover();
        console.log(
          `  ${result.created} people added, ${result.updated} updated, ${result.deactivated} set inactive\n`,
        );
        return;
      } catch (error) {
        if (!(error instanceof ConflictException) || attempt >= 10) throw error;
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
    }
  } finally {
    await app.close();
  }
}
