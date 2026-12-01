import {
  errorFromBody,
  errorFromThrown,
  SEND_TIMEOUT_MS,
  type SendOutcome,
} from '../../integrations/deliveries/retry-rule';

// VRMS spec 0035, AC-19 and AC-22: Expo's push API (https://docs.expo.dev/push-notifications/sending-notifications/).
// Called with fetch, like the outbox's other senders, rather than expo-server-sdk: the SDK is
// ESM only and this server is CommonJS, and the two calls it would wrap are small and stable.

export const EXPO_SEND_URL = 'https://exp.host/--/api/v2/push/send';
export const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
/** Expo takes at most 100 messages per send and 1000 ids per receipts call. */
export const SEND_CHUNK = 100;
export const RECEIPT_CHUNK = 1000;
/** Expo's code for a token that will never take a push again: disable the device. */
export const DEVICE_NOT_REGISTERED = 'DeviceNotRegistered';
/** The Android channel the app creates for repair pushes (AC-19). */
export const ANDROID_CHANNEL = 'repairs';

export type ExpoMessage = {
  to: string;
  title: string;
  body: string;
  data: Record<string, string | null>;
  channelId: string;
  sound: 'default';
  priority: 'high';
};

/** One message's answer: a ticket to check later, or Expo's refusal with its code. */
export type ExpoTicket =
  { status: 'ok'; id: string } | { status: 'error'; error: string };

/** A receipt: delivered to Apple or Google, or refused there with Expo's code. */
export type ExpoReceipt = { status: 'ok' } | { status: 'error'; error: string };

type RawTicket = {
  status?: unknown;
  id?: unknown;
  message?: unknown;
  details?: { error?: unknown };
};

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

function errorCode(raw: RawTicket): string {
  const code = raw.details?.error;
  if (typeof code === 'string' && code) return code.slice(0, 100);
  return 'UnknownError';
}

/** Expo's tickets, one per message in the same order; anything unreadable counts as an error. */
export function readTickets(body: unknown, count: number): ExpoTicket[] {
  const data = (body as { data?: unknown } | null)?.data;
  const list = Array.isArray(data) ? (data as RawTicket[]) : [];
  return Array.from({ length: count }, (_, i): ExpoTicket => {
    const raw = list[i];
    if (raw?.status === 'ok' && typeof raw.id === 'string') {
      return { status: 'ok', id: raw.id };
    }
    return { status: 'error', error: raw ? errorCode(raw) : 'NoTicket' };
  });
}

/** Expo's receipts by ticket id; an id Expo has no receipt for yet is left out. */
export function readReceipts(body: unknown): Map<string, ExpoReceipt> {
  const data = (body as { data?: unknown } | null)?.data;
  const out = new Map<string, ExpoReceipt>();
  if (!data || typeof data !== 'object') return out;
  for (const [id, value] of Object.entries(data as Record<string, RawTicket>)) {
    if (value?.status === 'ok') out.set(id, { status: 'ok' });
    else if (value?.status === 'error') {
      out.set(id, { status: 'error', error: errorCode(value) });
    }
  }
  return out;
}

function headers(accessToken: string) {
  return {
    accept: 'application/json',
    'accept-encoding': 'gzip, deflate',
    'content-type': 'application/json',
    authorization: `Bearer ${accessToken}`,
  };
}

/**
 * Sends up to 100 messages. A request Expo refused as a whole (or never answered) comes back
 * as the outbox's send outcome, so the retry rule handles it; otherwise one ticket per message.
 */
export async function sendExpoMessages(
  fetchFn: typeof fetch,
  accessToken: string,
  messages: ExpoMessage[],
): Promise<{ kind: 'tickets'; tickets: ExpoTicket[] } | SendOutcome> {
  try {
    const response = await fetchFn(EXPO_SEND_URL, {
      method: 'POST',
      headers: headers(accessToken),
      body: JSON.stringify(messages),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    const text = await response.text().catch(() => '');
    if (!response.ok) {
      return {
        kind: 'answer',
        status: response.status,
        error: errorFromBody(text),
      };
    }
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    return { kind: 'tickets', tickets: readTickets(body, messages.length) };
  } catch (error) {
    return { kind: 'no_answer', error: errorFromThrown(error) };
  }
}

/** Fetches up to 1000 receipts. Throws on a refused request: the receipts job reports it. */
export async function fetchExpoReceipts(
  fetchFn: typeof fetch,
  accessToken: string,
  ids: string[],
): Promise<Map<string, ExpoReceipt>> {
  const response = await fetchFn(EXPO_RECEIPTS_URL, {
    method: 'POST',
    headers: headers(accessToken),
    body: JSON.stringify({ ids }),
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  const text = await response.text().catch(() => '');
  if (!response.ok) {
    throw new Error(
      `Expo receipts answered ${response.status} ${errorFromBody(text) ?? ''}`.trim(),
    );
  }
  return readReceipts(JSON.parse(text));
}
