import { readFileSync } from 'fs';
import { join } from 'path';
import {
  apiDocsEnabled,
  envSchema,
  sentrySettings,
  envWarnings,
  testEnv,
  validateEnv,
  type Env,
} from './env';

// covers: spec 0010 AC-1 to AC-6, AC-10

const errorOf = (raw: Record<string, unknown>): string => {
  try {
    validateEnv(raw);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the environment check to fail');
};

/** A full production set that passes every rule. */
const PRODUCTION: Record<string, string> = {
  ...testEnv,
  NODE_ENV: 'production',
  TRUST_PROXY_HOPS: '2',
  SESSION_COOKIE_SECURE: 'true',
  CORS_ORIGINS: 'https://portal.welinc.test,https://vrms.welinc.test',
  AUTH_JWKS_URL: 'https://api.welinc.test/auth/.well-known/jwks.json',
  WEB_APP_URL: 'https://vrms.welinc.test',
  API_PUBLIC_URL: 'https://api.welinc.test',
  PORTAL_URL: 'https://portal.welinc.test',
  AUTH_PUBLIC_URL: 'https://api.welinc.test/auth',
  STORAGE_ACCOUNT_URL: 'https://acct.blob.core.windows.net',
};

describe('validateEnv', () => {
  it('passes a full valid set and fills the documented defaults (AC-6)', () => {
    const env = validateEnv(testEnv);
    expect(env).toMatchObject({
      NODE_ENV: 'test',
      PORT: 3000,
      TRUST_PROXY_HOPS: 0,
      SESSION_COOKIE_SECURE: false,
      GEMINI_MODEL: 'gemini-3.5-flash-lite',
      GEMINI_EMBED_MODEL: 'gemini-embedding-2',
      STORAGE_CONTAINER: 'vrms-attachments',
      CORS_ORIGINS: ['http://localhost:8000', 'http://localhost:8001'],
    });
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.STORAGE_CONNECTION_STRING).toBeUndefined();
  });

  it('defaults NODE_ENV to development', () => {
    const rest: Record<string, string> = { ...testEnv };
    delete rest.NODE_ENV;
    expect(validateEnv(rest).NODE_ENV).toBe('development');
  });

  it('passes a full production set', () => {
    expect(validateEnv(PRODUCTION).NODE_ENV).toBe('production');
  });

  it('lists every missing or blank required name at once, one line each (AC-1)', () => {
    const message = errorOf({
      ...testEnv,
      AUTH_ISSUER: '',
      DATABASE_URL: '   ',
      WEB_APP_URL: undefined,
    });
    expect(message).toContain('Environment check failed:');
    expect(message).toContain('AUTH_ISSUER: is required');
    expect(message).toContain('DATABASE_URL: is required');
    expect(message).toContain('WEB_APP_URL: is required');
  });

  it.each([
    ['PORTAL_URL', 'ftp://portal.test', 'must be an http or https URL'],
    ['PORTAL_URL', 'not a url', 'must be an http or https URL'],
    ['PORT', '99999', 'must be a whole number from 1 to 65535'],
    ['PORT', '30.5', 'must be a whole number from 1 to 65535'],
    ['TRUST_PROXY_HOPS', 'two', 'must be a whole number from 0 to 10'],
    ['SESSION_COOKIE_SECURE', 'yes', 'must be true or false'],
    ['NODE_ENV', 'staging', 'must be development, production or test'],
    [
      'CORS_ORIGINS',
      'https://a.test/',
      'each entry must be an origin like https://host',
    ],
    [
      'CORS_ORIGINS',
      'https://a.test,https://b.test/app',
      'each entry must be an origin like https://host',
    ],
    ['STORAGE_ACCOUNT_URL', 'acct.blob', 'must be an http or https URL'],
  ])('refuses %s=%s with a named reason (AC-2)', (name, value, reason) => {
    expect(errorOf({ ...testEnv, [name]: value })).toContain(
      `${name}: ${reason}`,
    );
  });

  it('accepts a comma list of origins with spaces and a trailing comma', () => {
    const env = validateEnv({
      ...testEnv,
      CORS_ORIGINS: ' https://a.test , https://b.test:8443, ',
    });
    expect(env.CORS_ORIGINS).toEqual(['https://a.test', 'https://b.test:8443']);
  });

  describe('in production', () => {
    it('lists a bad URL and missing storage together with field problems (AC-1, AC-3)', () => {
      const message = errorOf({
        ...PRODUCTION,
        PORTAL_URL: 'http://portal.welinc.test',
        STORAGE_ACCOUNT_URL: '',
        AUTH_ISSUER: '',
      });
      expect(message).toContain('AUTH_ISSUER: is required');
      expect(message).toContain('PORTAL_URL: must use https in production');
      expect(message).toContain(
        'STORAGE_CONNECTION_STRING or STORAGE_ACCOUNT_URL: one is required in production',
      );
    });

    it('accepts the connection string alone for storage', () => {
      expect(() =>
        validateEnv({
          ...PRODUCTION,
          STORAGE_ACCOUNT_URL: '',
          STORAGE_CONNECTION_STRING: 'AccountName=a;AccountKey=b',
        }),
      ).not.toThrow();
    });

    it.each([
      ['SESSION_COOKIE_SECURE', 'false', 'must be true in production'],
      ['SESSION_COOKIE_SECURE', '', 'must be true in production'],
      ['TRUST_PROXY_HOPS', '0', 'must be at least 1 in production'],
      ['TRUST_PROXY_HOPS', '', 'must be at least 1 in production'],
    ])('refuses %s=%j (AC-3)', (name, value, reason) => {
      expect(errorOf({ ...PRODUCTION, [name]: value })).toContain(
        `${name}: ${reason}`,
      );
    });

    it.each([
      ['WEB_APP_URL', 'https://localhost:8001'],
      ['API_PUBLIC_URL', 'https://127.0.0.1'],
      ['AUTH_PUBLIC_URL', 'https://[::1]/auth'],
      ['AUTH_JWKS_URL', 'https://localhost/jwks.json'],
    ])('refuses %s pointing at the local machine (AC-4)', (name, value) => {
      expect(errorOf({ ...PRODUCTION, [name]: value })).toContain(
        `${name}: must not point at localhost in production`,
      );
    });

    it('refuses an http or localhost CORS entry (AC-4)', () => {
      expect(
        errorOf({
          ...PRODUCTION,
          CORS_ORIGINS: 'https://ok.test,http://localhost:8001',
        }),
      ).toContain('CORS_ORIGINS: each entry must use https in production');
    });

    it('lets the container to container and Azurite addresses stay local', () => {
      expect(() =>
        validateEnv({
          ...PRODUCTION,
          AUTH_INTERNAL_URL: 'http://auth-service:3001',
          STORAGE_PUBLIC_URL: 'http://localhost:10000/devstoreaccount1',
        }),
      ).not.toThrow();
    });

    it('leaves development free of the production rules', () => {
      expect(() =>
        validateEnv({ ...testEnv, NODE_ENV: 'development' }),
      ).not.toThrow();
    });
  });

  it('never puts a secret value in the message, whatever fails (AC-1)', () => {
    const SENTINEL = 'SENTINEL-9f2c';
    const secrets = {
      DATABASE_URL: `postgresql://u:${SENTINEL}@db/x`,
      AUTH_CLIENT_PRIVATE_KEY: SENTINEL,
      GEMINI_API_KEY: SENTINEL,
      STORAGE_CONNECTION_STRING: `AccountKey=${SENTINEL}`,
    };
    const failures: Record<string, string>[] = [
      { ...testEnv, ...secrets, PORT: SENTINEL },
      { ...testEnv, ...secrets, PORTAL_URL: SENTINEL },
      { ...testEnv, ...secrets, CORS_ORIGINS: `https://${SENTINEL}.test/` },
      { ...testEnv, ...secrets, SESSION_COOKIE_SECURE: SENTINEL },
      { ...PRODUCTION, ...secrets, WEB_APP_URL: `http://${SENTINEL}.test` },
      { ...PRODUCTION, ...secrets, TRUST_PROXY_HOPS: '0', AUTH_ISSUER: '' },
    ];
    for (const raw of failures) {
      expect(errorOf(raw)).not.toContain(SENTINEL);
    }
  });
});

describe('envWarnings (AC-5)', () => {
  const warnings = (extra: Record<string, string>) => {
    const env = validateEnv({ ...testEnv, ...extra });
    return envWarnings(<K extends keyof Env>(key: K) => env[key]);
  };

  const mail = {
    NOTIFY_SMTP_HOST: 'mailpit',
    NOTIFY_SMTP_FROM: 'VRMS <alerts@example.com>',
    EXPO_ACCESS_TOKEN: 'expo-robot-token',
  };

  it('warns once each when the AI, storage, notification email and phone push are off', () => {
    const lines = warnings({});
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^AI is off: GEMINI_API_KEY/);
    expect(lines[1]).toMatch(/^File storage is off/);
    expect(lines[2]).toMatch(/^Notification email is off: NOTIFY_SMTP_HOST/);
    expect(lines[3]).toMatch(/^Phone push is off: EXPO_ACCESS_TOKEN/);
  });

  it('says nothing when all are set up', () => {
    expect(
      warnings({
        GEMINI_API_KEY: 'k',
        STORAGE_CONNECTION_STRING: 'AccountName=a;AccountKey=b',
        ...mail,
      }),
    ).toEqual([]);
  });

  it('names the ignored account URL when both storage settings are set', () => {
    const lines = warnings({
      GEMINI_API_KEY: 'k',
      STORAGE_CONNECTION_STRING: 'AccountName=a;AccountKey=b',
      STORAGE_ACCOUNT_URL: 'https://acct.blob.core.windows.net',
      ...mail,
    });
    expect(lines).toEqual([
      expect.stringContaining('STORAGE_ACCOUNT_URL is ignored'),
    ]);
  });
});

describe('notification email settings (VRMS spec 0031)', () => {
  it('turns email off with a blank host and defaults to port 587 without TLS', () => {
    const env = validateEnv({ ...testEnv });
    expect(env.NOTIFY_SMTP_HOST).toBeUndefined();
    expect(env.NOTIFY_SMTP_PORT).toBe(587);
    expect(env.NOTIFY_SMTP_SECURE).toBe(false);
  });

  it('accepts Mailpit with no login', () => {
    const env = validateEnv({
      ...testEnv,
      NOTIFY_SMTP_HOST: 'mailpit',
      NOTIFY_SMTP_PORT: '1025',
      NOTIFY_SMTP_FROM: 'VRMS <alerts@example.com>',
    });
    expect(env.NOTIFY_SMTP_PORT).toBe(1025);
  });

  it('needs the login and the key together', () => {
    expect(() =>
      validateEnv({ ...testEnv, NOTIFY_SMTP_USER: 'apikey' }),
    ).toThrow(/NOTIFY_SMTP_USER and NOTIFY_SMTP_PASS: set both or neither/);
  });

  it('needs a sender with a host', () => {
    expect(() =>
      validateEnv({ ...testEnv, NOTIFY_SMTP_HOST: 'smtp-relay.brevo.com' }),
    ).toThrow(/NOTIFY_SMTP_FROM: is required/);
  });

  it('never prints the key', () => {
    let message = '';
    try {
      validateEnv({ ...testEnv, NOTIFY_SMTP_PASS: 'xsmtpsib-secret' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('NOTIFY_SMTP_USER and NOTIFY_SMTP_PASS');
    expect(message).not.toContain('xsmtpsib');
  });
});

describe('NOTIFY_MAIL_REDIRECT (VRMS spec 0031, AC-24a)', () => {
  const REDIRECT = 'welinc.demo+{tag}@gmail.com';

  it('accepts a template on staging, and with SENTRY_ENVIRONMENT unset', () => {
    expect(
      validateEnv({
        ...testEnv,
        SENTRY_ENVIRONMENT: 'staging',
        NOTIFY_MAIL_REDIRECT: REDIRECT,
      }).NOTIFY_MAIL_REDIRECT,
    ).toBe(REDIRECT);
    expect(
      validateEnv({ ...testEnv, NOTIFY_MAIL_REDIRECT: REDIRECT })
        .NOTIFY_MAIL_REDIRECT,
    ).toBe(REDIRECT);
  });

  it('accepts a redirect with a blank host (email stays off)', () => {
    const env = validateEnv({
      ...testEnv,
      NOTIFY_SMTP_HOST: '',
      NOTIFY_MAIL_REDIRECT: REDIRECT,
    });
    expect(env.NOTIFY_SMTP_HOST).toBeUndefined();
  });

  it('leaves it off when blank', () => {
    expect(
      validateEnv({ ...testEnv, NOTIFY_MAIL_REDIRECT: '' })
        .NOTIFY_MAIL_REDIRECT,
    ).toBeUndefined();
  });

  it('refuses a template without exactly one {tag} before the @', () => {
    for (const value of [
      'team@gmail.com',
      'team+{tag}+{tag}@gmail.com',
      'team@{tag}.com',
      '{tag}',
    ]) {
      expect(errorOf({ ...testEnv, NOTIFY_MAIL_REDIRECT: value })).toContain(
        'NOTIFY_MAIL_REDIRECT: must be an email address with one {tag}',
      );
    }
  });

  it('refuses any value in production', () => {
    expect(
      errorOf({
        ...testEnv,
        SENTRY_ENVIRONMENT: 'production',
        NOTIFY_MAIL_REDIRECT: REDIRECT,
      }),
    ).toContain('NOTIFY_MAIL_REDIRECT: must not be set in production');
  });
});

describe('.env.example and the schema stay in step (AC-10)', () => {
  /** Names only scripts, compose or the platform read. */
  const SKIP_NAMES = new Set(['SEED_ALLOW', 'TZ', 'NODE_OPTIONS']);
  const SKIP_PREFIXES = ['AZURE_', 'POSTGRES_', 'PRISMA_'];
  const skipped = (name: string) =>
    SKIP_NAMES.has(name) || SKIP_PREFIXES.some((p) => name.startsWith(p));

  /** Lines like `NAME=` or `# NAME=`: commented names count as documented. */
  const exampleNames = readFileSync(
    join(__dirname, '..', '..', '.env.example'),
    'utf8',
  )
    .split(/\r?\n/)
    .map((line) => /^#?\s*([A-Z][A-Z0-9_]*)=/.exec(line)?.[1])
    .filter((name): name is string => Boolean(name) && !skipped(name!));
  const schemaNames = Object.keys(envSchema.shape);

  it('documents every schema name in .env.example', () => {
    expect(schemaNames.filter((n) => !exampleNames.includes(n))).toEqual([]);
  });

  it('has every .env.example name in the schema', () => {
    expect(exampleNames.filter((n) => !schemaNames.includes(n))).toEqual([]);
  });

  it('gives testEnv every required name', () => {
    expect(() => validateEnv(testEnv)).not.toThrow();
  });
});

describe('API_DOCS_ENABLED (spec 0026 AC-2, AC-12)', () => {
  const enabled = (raw: Record<string, unknown>) => {
    const env = validateEnv({ ...testEnv, ...raw });
    return apiDocsEnabled((key) => env[key]);
  };

  it('is on when unset outside production', () => {
    expect(enabled({ NODE_ENV: 'development' })).toBe(true);
  });

  it('is off when unset in production', () => {
    expect(enabled({ ...PRODUCTION })).toBe(false);
  });

  it('falls back to the NODE_ENV default when blank', () => {
    expect(enabled({ NODE_ENV: 'development', API_DOCS_ENABLED: '' })).toBe(
      true,
    );
    expect(enabled({ ...PRODUCTION, API_DOCS_ENABLED: '' })).toBe(false);
  });

  it('turns the docs off outside production when set to false', () => {
    expect(enabled({ API_DOCS_ENABLED: 'false' })).toBe(false);
  });

  it('turns the docs on in production when set to true', () => {
    expect(enabled({ ...PRODUCTION, API_DOCS_ENABLED: 'true' })).toBe(true);
  });

  it.each(['yes', '1', 'TRUE', 'on'])('refuses %s', (value) => {
    expect(errorOf({ ...testEnv, API_DOCS_ENABLED: value })).toContain(
      'API_DOCS_ENABLED',
    );
  });
});

describe('Sentry settings (spec 0025 AC-14, AC-15)', () => {
  const DSN = 'https://abc@o1.ingest.us.sentry.io/2';

  it('passes with every Sentry value blank, and monitoring stays off', () => {
    const raw = {
      ...testEnv,
      SENTRY_DSN: '',
      SENTRY_ENVIRONMENT: '',
      SENTRY_RELEASE: '',
      SENTRY_TEST_ROUTES: '',
    };
    expect(validateEnv(raw).SENTRY_TEST_ROUTES).toBe(false);
    expect(sentrySettings(raw)).toBeNull();
  });

  it('refuses a DSN without a valid environment', () => {
    expect(errorOf({ ...testEnv, SENTRY_DSN: DSN })).toContain(
      'SENTRY_ENVIRONMENT: must be staging or production when SENTRY_DSN is set',
    );
    expect(
      errorOf({ ...testEnv, SENTRY_DSN: DSN, SENTRY_ENVIRONMENT: 'dev' }),
    ).toContain('SENTRY_ENVIRONMENT: must be staging or production');
  });

  it('refuses the test routes in production', () => {
    expect(
      errorOf({
        ...PRODUCTION,
        SENTRY_DSN: DSN,
        SENTRY_ENVIRONMENT: 'production',
        SENTRY_TEST_ROUTES: 'true',
      }),
    ).toContain('SENTRY_TEST_ROUTES: must not be true in production');
  });

  it('allows the test routes on staging', () => {
    const env = validateEnv({
      ...testEnv,
      SENTRY_DSN: DSN,
      SENTRY_ENVIRONMENT: 'staging',
      SENTRY_TEST_ROUTES: 'true',
    });
    expect(env.SENTRY_TEST_ROUTES).toBe(true);
  });

  it('starts in production without a DSN and warns once', () => {
    const env = validateEnv({
      ...PRODUCTION,
      SENTRY_ENVIRONMENT: 'production',
      GEMINI_API_KEY: 'k',
      NOTIFY_SMTP_HOST: 'smtp-relay.brevo.com',
      NOTIFY_SMTP_FROM: 'VRMS <alerts@example.com>',
      EXPO_ACCESS_TOKEN: 'expo-robot-token',
    });
    expect(envWarnings((key) => env[key])).toEqual([
      expect.stringMatching(/^Error monitoring is off: SENTRY_DSN/),
    ]);
  });

  it('gives instrument.ts the DSN, environment and release only when the pair is valid', () => {
    expect(
      sentrySettings({
        SENTRY_DSN: DSN,
        SENTRY_ENVIRONMENT: 'staging',
        SENTRY_RELEASE: ' abc123 ',
      }),
    ).toEqual({ dsn: DSN, environment: 'staging', release: 'abc123' });
    expect(sentrySettings({ SENTRY_DSN: DSN })).toBeNull();
    expect(
      sentrySettings({
        SENTRY_DSN: 'not a url',
        SENTRY_ENVIRONMENT: 'staging',
      }),
    ).toBeNull();
  });
});
