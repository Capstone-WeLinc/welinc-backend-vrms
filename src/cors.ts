// The request headers a browser may send cross origin (the CORS preflight answer).
export const CORS_ALLOWED_HEADERS: readonly string[] = [
  'Authorization',
  'Content-Type',
  // sentry-trace and baggage link a browser crash to the API error behind it (spec 0025, AC-9)
  'sentry-trace',
  'baggage',
  // Spec 0050, AC-27: marks a timer driven request, so it does not count as activity
  'X-VRMS-Background',
];
