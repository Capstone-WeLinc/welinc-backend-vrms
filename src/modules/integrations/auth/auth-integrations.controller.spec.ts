import { HttpException, type ExecutionContext } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import type { Request } from 'express';
import { SERVICE_ROUTE_KEY } from '../../../auth/verify';
import { ResilientKeySet } from '../../../auth/verify/key-set';
import { TokenVerifier } from '../../../auth/verify/token-verifier';
import {
  fakeJwksFetch,
  signAccess,
  TEST_ISSUER,
  testSigner,
  type TestSigner,
} from '../../../auth/verify/testing/test-auth';
import { AuthIntegrationsController } from './auth-integrations.controller';

// covers: suite spec 0021 (only welinc-auth's own service token, scope work.open.read, reads open work)

type Guard = { canActivate: (c: ExecutionContext) => Promise<boolean> };

describe('AuthIntegrationsController open work guard', () => {
  let signer: TestSigner;
  let verifier: TokenVerifier;
  const handler = Object.getOwnPropertyDescriptor(
    AuthIntegrationsController.prototype,
    'openWorkOf',
  )!.value as object;

  const token = (clientId: string, scope = 'work.open.read') =>
    signAccess(signer, {
      sub: `client:${clientId}`,
      client_id: clientId,
      token_use: 'service',
      scope,
    });

  const check = async (raw: string) => {
    const [GuardClass] = Reflect.getMetadata(GUARDS_METADATA, handler) as [
      new (v: TokenVerifier) => Guard,
    ];
    const req = {
      headers: { authorization: `Bearer ${raw}` },
    } as unknown as Request;
    const context = {
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    return new GuardClass(verifier).canActivate(context).then(
      () => 'allowed',
      (e: unknown) => (e as HttpException).getStatus(),
    );
  };

  beforeAll(async () => {
    signer = await testSigner();
  });

  beforeEach(() => {
    verifier = new TokenVerifier({
      issuer: TEST_ISSUER,
      audience: 'VRMS',
      keys: new ResilientKeySet({
        url: 'http://auth/jwks',
        fetch: fakeJwksFetch(() => signer.jwks).fn,
      }),
    });
  });

  it('is a service route with the work.open.read scope', () => {
    expect(Reflect.getMetadata(SERVICE_ROUTE_KEY, handler)).toBe(
      'work.open.read',
    );
  });

  it("lets welinc-auth's token in", async () => {
    expect(await check(await token('auth'))).toBe('allowed');
  });

  it('refuses VMMS and BMS tokens, and a token without the scope, with 403', async () => {
    expect(await check(await token('vmms'))).toBe(403);
    expect(await check(await token('bms'))).toBe(403);
    expect(await check(await token('auth', 'repair.status.read'))).toBe(403);
  });

  it("refuses a person's token with 403", async () => {
    expect(await check(await signAccess(signer))).toBe(403);
  });
});
