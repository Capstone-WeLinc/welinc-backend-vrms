import { BACKGROUND_HEADER } from './auth/person-activity';
import { CORS_ALLOWED_HEADERS } from './cors';

// covers: spec 0050 AC-27 (the web app may send X-VRMS-Background cross origin)
describe('CORS_ALLOWED_HEADERS', () => {
  it('lets a browser send the background marker', () => {
    expect(CORS_ALLOWED_HEADERS.map((h) => h.toLowerCase())).toContain(
      BACKGROUND_HEADER,
    );
  });

  it('keeps the headers the app already relied on', () => {
    expect(CORS_ALLOWED_HEADERS).toEqual(
      expect.arrayContaining([
        'Authorization',
        'Content-Type',
        'sentry-trace',
        'baggage',
      ]),
    );
  });
});
