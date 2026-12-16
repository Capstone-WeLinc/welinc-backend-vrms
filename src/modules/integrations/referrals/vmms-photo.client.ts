import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../../config/env';
import {
  errorFromBody,
  errorFromThrown,
  type SendOutcome,
} from '../deliveries/retry-rule';
import { ServiceTokens } from '../service-tokens';

/** Spec 0052, AC-10: one photo gets this long, body included. */
export const PHOTO_TIMEOUT_MS = 30_000;

/** Tests pass their own fetch; the app uses the global one. */
export const PHOTO_FETCH = Symbol('PHOTO_FETCH');

export type PhotoAnswer =
  { kind: 'photo'; bytes: Buffer } | { kind: 'too_large' } | SendOutcome;

/**
 * Spec 0052, AC-10 and AC-33: the only caller of route 18, the bytes of one photo a referral
 * listed, through the suite gateway with VRMS's service token. Never throws.
 */
@Injectable()
export class VmmsPhotoClient {
  private readonly gateway: string;
  private readonly fetchFn: typeof fetch;

  constructor(
    private readonly tokens: ServiceTokens,
    config: ConfigService<Env, true>,
    @Optional() @Inject(PHOTO_FETCH) fetchFn?: typeof fetch,
  ) {
    this.gateway = config
      .get('SUITE_GATEWAY_INTERNAL_URL', { infer: true })
      .replace(/\/+$/, '');
    this.fetchFn = fetchFn ?? fetch;
  }

  async photo(
    referralId: string,
    vmmsPhotoId: string,
    maxBytes: number,
  ): Promise<PhotoAnswer> {
    const client = this.tokens.for('VMMS', 'repair.referral-photo.read');
    try {
      const token = await client.token();
      const response = await this.fetchFn(
        `${this.gateway}/vmms/integrations/vrms/repair-referrals/${referralId}/photos/${vmmsPhotoId}`,
        {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS),
        },
      );
      if (response.status === 200) {
        const bytes = await readUpTo(response, maxBytes);
        return bytes ? { kind: 'photo', bytes } : { kind: 'too_large' };
      }
      // VMMS no longer takes this token (a key change): the next try fetches a fresh one
      if (response.status === 401) client.drop();
      const body = await response.text().catch(() => '');
      return {
        kind: 'answer',
        // Only a 200 carries a photo, so any other 2xx is an answer VRMS can't use
        status: response.ok ? 400 : response.status,
        error: response.ok ? `HTTP ${response.status}` : errorFromBody(body),
      };
    } catch (error) {
      return { kind: 'no_answer', error: errorFromThrown(error) };
    }
  }
}

/** The body, or null as soon as it passes `max`, so a wrong file never fills the memory. */
async function readUpTo(
  response: Response,
  max: number,
): Promise<Buffer | null> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
}
