import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { validateEnv } from '../../src/config/env';
import { AuthVerifyModule } from '../../src/auth/verify/verify.module';
import { ServiceTokens } from '../../src/modules/integrations/service-tokens';
import { VmmsFleetClient } from '../../src/modules/integrations/fleet/vmms-fleet.client';
import { STAND_IN_SHOPS, type SeedShop } from './outsourcing-plan';

// Spec 0038, AC-8: the seed's shops come from VMMS's route 8 when it answers, the way the app
// reads them (the gateway with VRMS's fleet.read token), so seeded jobs name VMMS's real shops.
// Only the config, the token signer and the fleet client start: no schedules, no queues.

export async function shopsAtSeedTime(): Promise<{
  shops: SeedShop[];
  fromVmms: boolean;
}> {
  try {
    // Built here, not at import: the config check runs when the module is made, and a seed run
    // without the app's settings falls back to the stand in shops instead of stopping
    @Module({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, validate: validateEnv }),
        AuthVerifyModule,
      ],
      providers: [ServiceTokens, VmmsFleetClient],
    })
    class ShopReadModule {}
    const app = await NestFactory.createApplicationContext(ShopReadModule, {
      logger: false,
      // A failed start throws here (the stand in shops follow) instead of ending the process
      abortOnError: false,
    });
    try {
      const listed = await app.get(VmmsFleetClient).outsideShops();
      if (listed?.length) {
        return {
          fromVmms: true,
          shops: listed.map((s) => ({
            id: s.id,
            name: s.name,
            contactPerson: s.contactPerson ?? null,
            phone: s.phone ?? null,
            address: s.address ?? null,
          })),
        };
      }
      console.log(
        '  VMMS lists no outside shops yet: using the four stand in shops',
      );
    } finally {
      await app.close();
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.log(
      `  VMMS's outside shop list didn't answer (${reason.slice(0, 120)}): using the four stand in shops`,
    );
  }
  return { shops: STAND_IN_SHOPS, fromVmms: false };
}
