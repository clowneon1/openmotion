import { z } from 'zod';
import {
  DEFAULT_TRACES_SAMPLE_RATE,
  parseSentryDsn,
} from '../../packages/observability/config.ts';
import {
  parseTracertEndpoint,
  parseTracertSpmA,
} from '../../shared/tracking-runtime-config.ts';
import { assertDistinctCookielessPlayOrigin } from '../../shared/game-static-play.ts';
import { deriveOpenDesignConsoleUrlFromOrigin } from '../../shared/opendesign-urls.ts';

const booleanEnv = z.preprocess((value) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
    if (['0', 'false', 'no', 'off', ''].includes(normalized)) return false;
  }
  return value;
}, z.boolean());

const optionalNonEmptyString = z.preprocess((value) => {
  if (typeof value === 'string' && value.trim() === '') return undefined;
  return value;
}, z.string().min(1).optional());

function optionalPositiveInteger(max = Number.MAX_SAFE_INTEGER) {
  return z.preprocess(value => typeof value === 'string' && value.trim() === '' ? undefined : value,
    z.coerce.number().int().positive().max(max).optional());
}

const optionalUrl = z.preprocess((value) => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  }
  return value;
}, z.string().url().optional());

const renderCaptureWorkersEnv = z.preprocess((value) => {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === '' || trimmed === 'auto') return 'auto';
    if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  }
  return value;
}, z.union([z.literal('auto'), z.number().int().min(1).max(8)]));


// Additional browser entry points are opt-in and must be configured explicitly.
// Credentials can be injected through the same secret mechanism as OIDC_CLIENT_SECRET.
const oidcTrustedHostSchema = z.object({
  origin: z.string().url(),
  clientId: z.string().trim().min(1),
  clientSecret: z.string().refine(value => value.trim().length > 0).optional(),
  callbackUrl: z.string().url(),
  postLogoutRedirectUri: z.string().url(),
  // Never permit parent-domain session or transaction cookies.
  cookieDomain: z.null(),
}).strict();

const oidcTrustedHostsEnv = z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  if (!value.trim()) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}, z.array(oidcTrustedHostSchema).min(1).optional());

export type OidcTrustedHost = z.infer<typeof oidcTrustedHostSchema>;

function validateOidcTrustedHosts(config: AppConfig): void {
  if (!config.OIDC_TRUSTED_HOSTS) return;
  const fail = () => {
    throw new Error('INVALID_CONFIG: OIDC_TRUSTED_HOSTS requires distinct HTTPS origins, explicit same-origin callback/logout URLs and host-only cookies.');
  };
  if (config.AUTH_MODE !== 'oidc') fail();
  const primary = new URL(config.APP_PUBLIC_ORIGIN);
  const seen = new Set([primary.hostname]);
  for (const origin of [config.PREVIEW_PUBLIC_ORIGIN, config.GAME_PLAY_PUBLIC_ORIGIN]) {
    if (origin) seen.add(new URL(origin).hostname);
  }
  const redirected = (config.APP_REDIRECT_FROM_HOSTS ?? '').split(',').map(host => {
    const normalized = host.trim().toLowerCase();
    return primary.protocol === 'https:' ? normalized.replace(/:443$/, '') : normalized.replace(/:80$/, '');
  });
  for (const entry of config.OIDC_TRUSTED_HOSTS) {
    const origin = new URL(entry.origin);
    const logout = new URL(entry.postLogoutRedirectUri);
    if (
      entry.origin !== origin.origin || origin.protocol !== 'https:' || origin.hostname.endsWith('.') ||
      seen.has(origin.hostname) || redirected.includes(origin.host) ||
      (!origin.port && redirected.includes(`${origin.host}:443`)) ||
      entry.callbackUrl !== `${origin.origin}${config.MOTION_PUBLIC_BASE_PATH}/auth/callback` ||
      logout.origin !== origin.origin ||
      entry.postLogoutRedirectUri !== `${logout.origin}${logout.pathname}` ||
      entry.cookieDomain !== null
    ) fail();
    seen.add(origin.hostname);
    if (config.GAME_PLAY_PUBLIC_ORIGIN) {
      try {
        assertDistinctCookielessPlayOrigin(config.GAME_PLAY_PUBLIC_ORIGIN, entry.origin);
      } catch {
        fail();
      }
    }
  }
}

// The gateway strips the service prefix. Navigation and cookies live one level above /_svc.
export function motionMountPath(base: string): string {
  return base.replace(/\/_svc$/, '');
}

function normalizePublicBasePath(value: string | undefined): string {
  const path = (value ?? '').trim().replace(/\/+$/, '');
  if (!path) return '';
  const normalized = path.startsWith('/') ? path : '/' + path;
  if (!/^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+$/.test(normalized)) {
    throw new Error('INVALID_CONFIG: MOTION_PUBLIC_BASE_PATH must be a local path');
  }
  return normalized;
}

const rawConfigSchema = z.object({
  // Core service
  APP_PUBLIC_ORIGIN: z.string().url().default('http://127.0.0.1:4173'),
  MOTION_PUBLIC_BASE_PATH: z.string().optional().transform(normalizePublicBasePath),
  AUTH_COOKIE_PREFIX: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9_-]+$/)
    .default('om_'),
  // Standalone deployments retain their narrower transaction and desktop paths.
  AUTH_COOKIE_PATH: z
    .string()
    .trim()
    .regex(/^(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)+\/?$|^\/$/)
    .optional(),
  APP_REDIRECT_FROM_HOSTS: optionalNonEmptyString,
  PREVIEW_PUBLIC_ORIGIN: optionalUrl,
  GAME_PLAY_PUBLIC_ORIGIN: optionalUrl,
  PRISM_CONTENT_ENV: z.preprocess(value => value === '' ? undefined : value, z.enum(['dev', 'prod']).optional()),
  PRISM_PUBLIC_ORIGIN: optionalUrl,
  PRISM_GAME_CATALOG_ENABLED: booleanEnv.default(false),
  PRISM_INTERNAL_ORIGIN: optionalUrl,
  PRISM_GAME_CACHE_DIR: optionalNonEmptyString,
  CATALOG_FILMSTRIP_AUTO_BAKE: booleanEnv.default(true),
  PREVIEW_TOKEN_TTL_SEC: z.coerce.number().int().positive().default(900),
  TMP_METRICS_PORT: optionalPositiveInteger(65535),
  RENDER_SCRATCH_LIMIT_BYTES: optionalPositiveInteger(),
  RENDER_SCRATCH_ENFORCE: booleanEnv.default(false),
  PORT: z.coerce.number().int().min(1).max(65535).default(4173),
  BIND_HOST: z.string().min(1).default('0.0.0.0'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  WORKER_ROLE: z.enum(['api', 'media', 'render']).default('api'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  // Postgres
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  PG_POOL_MAX: z.coerce.number().int().min(1).max(200).default(20),

  // Redis
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  REDIS_CACHE_URL: optionalNonEmptyString,
  REDIS_CACHE_TTL_SEC: z.coerce.number().int().min(10).max(86_400).default(3600),

  // Object Storage (S3 / R2 / MinIO / RustFS)
  S3_ENDPOINT: optionalUrl,
  S3_PUBLIC_ENDPOINT: optionalUrl,
  S3_REGION: z.string().min(1).default('us-east-1'),
  S3_BUCKET: z.string().min(1).default('openmotion'),
  S3_ACCESS_KEY_ID: optionalNonEmptyString,
  S3_SECRET_ACCESS_KEY: optionalNonEmptyString,
  S3_FORCE_PATH_STYLE: booleanEnv.default(true),
  S3_PRESIGN_PUT_TTL_SEC: z.coerce.number().int().min(30).max(86_400).default(900),
  S3_PRESIGN_GET_TTL_SEC: z.coerce.number().int().min(30).max(86_400).default(300),
  S3_PRESIGN_CACHE_WINDOW_SEC: z.coerce.number().int().positive().default(3600),

  // Auth & sessions
  TEXT_PATCH_WRITES: booleanEnv.default(false),
  AUTH_MODE: z.enum(['oidc', 'dev']).default('oidc'),
  ALLOW_INSECURE_DEV_AUTH: booleanEnv.default(false),
  DEV_WORKSPACE_ID: z.string().uuid().default('00000000-0000-4000-8000-000000000001'),
  DEV_USER_ID: z.string().uuid().default('00000000-0000-4000-8000-000000000002'),
  DEV_PAT: z.string().min(16).default('om_pat_devlocal_000000000000000000000000'),
  SESSION_SECRET: optionalNonEmptyString,
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(1),

  // OIDC
  OIDC_ISSUER: optionalUrl,
  OIDC_CLIENT_ID: optionalNonEmptyString,
  OIDC_CLIENT_SECRET: optionalNonEmptyString,
  OIDC_CALLBACK_URL: optionalUrl,
  OIDC_TRUSTED_HOSTS: oidcTrustedHostsEnv,
  OIDC_SCOPES: z.string().min(1).default('openid profile email'),
  OIDC_CLAIM_SUB: z.string().min(1).default('sub'),
  OIDC_CLAIM_EMAIL: z.string().min(1).default('email'),
  OIDC_CLAIM_NAME: z.string().min(1).default('name'),
  OIDC_CLAIM_WORKSPACE: optionalNonEmptyString,

  // Remote MCP OAuth 2.1
  MCP_OAUTH_MODE: z.enum(['proxy', 'delegated']).default('proxy'),
  MCP_OAUTH_ISSUER: optionalUrl,
  MCP_MAX_BODY_BYTES: z.coerce.number().int().min(1024 * 1024).max(64 * 1024 * 1024).default(10_485_760),
  OAUTH_DCR_ALLOWED_HTTPS_HOSTS: optionalNonEmptyString,
  OAUTH_DCR_BLOCKED_HTTPS_HOSTS: optionalNonEmptyString,
  OAUTH_DCR_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).max(1000).default(30),

  // Unified OpenDesign Model Gateway & AMR Identity
  MODEL_GATEWAY_MODE: z.enum(['opendesign', 'mock']).default('opendesign'),
  OPENDESIGN_API_URL: z.string().url().default('https://amr-api.open-design.ai'),
  OPENDESIGN_LINK_URL: z.string().url().default('https://amr-link.open-design.ai'),
  // OpenDesign web console that account/plan links open; non-production environments point at their own console.
  // When omitted, derived from APP_PUBLIC_ORIGIN (falling back to https://open-design.ai/cloud).
  OPENDESIGN_CONSOLE_URL: optionalUrl,
  OPENDESIGN_PRICING_URL: optionalUrl,
  OPENDESIGN_ONE_TAP_INTERNAL_URL: optionalUrl,
  OPENDESIGN_ONE_TAP_INTERNAL_TOKEN: optionalNonEmptyString,
  OPENDESIGN_MEDIA_INTERNAL_TOKEN: optionalNonEmptyString,
  OPENDESIGN_INTERNAL_API_TOKEN: optionalNonEmptyString,
  OPENDESIGN_S2S_API_KEY: optionalNonEmptyString,
  AMR_IDENTITY_CACHE_TTL_SEC: z.coerce.number().int().min(1).max(60).default(60),
  OPENDESIGN_ASR_URL: optionalUrl,
  OPENDESIGN_BILLING_SYNC_ENABLED: booleanEnv.default(true),
  ALLOW_DOH_FAKEIP_FALLBACK: booleanEnv.default(false),

  // Worker tuning, history coalescing & GC
  MEDIA_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(20),
  RENDER_CONCURRENCY: z.coerce.number().int().min(1).max(4).default(1),
  RENDER_CAPTURE_WORKERS: renderCaptureWorkersEnv.default('auto'),
  RENDER_EXECUTION_MODE: z.enum(['legacy', 'isolated-fixtures']).default('legacy'),
  RENDER_FIXTURE_INPUTS: z.string().default('[]'),
  BLOB_GC_GRACE_SECONDS: z.coerce.number().int().min(0).default(604_800),
  HISTORY_COALESCE_WINDOW_MS: z.coerce.number().int().min(0).default(4000),

  // Cloud web observability (Sentry DSN injected into Studio HTML at runtime; empty = disabled)
  SENTRY_WEB_DSN: optionalUrl,
  SENTRY_ENVIRONMENT: optionalNonEmptyString,
  SENTRY_RELEASE: optionalNonEmptyString,
  SENTRY_TRACES_SAMPLE_RATE: z.coerce.number().min(0).max(1).default(DEFAULT_TRACES_SAMPLE_RATE),

  // Cloud web analytics (Tracert spmA injected into Studio HTML at runtime; empty = disabled)
  OPENMOTION_TRACERT_SPM_A: optionalNonEmptyString,
  OPENMOTION_TRACERT_ENDPOINT: optionalNonEmptyString,

  // Same-origin upgrade cutover notice & lightweight write-pause switch (default: disabled / normal)
  CUTOVER_PHASE: z.enum(['normal', 'announced', 'migrating', 'completed']).default('normal'),
  CUTOVER_SCHEDULED_START_AT: optionalNonEmptyString,
  CUTOVER_ESTIMATED_DURATION_MINUTES: z.coerce.number().int().min(1).max(240).default(15),
  CUTOVER_MESSAGE: optionalNonEmptyString,
  CUTOVER_TARGET_URL: optionalUrl,
  CUTOVER_RELOAD_JITTER_MAX_SEC: z.coerce.number().int().min(0).max(60).default(10),
});

export type AppConfig = Omit<z.infer<typeof rawConfigSchema>, 'OPENDESIGN_CONSOLE_URL'> & {
  OPENDESIGN_CONSOLE_URL: string;
};

export function parseConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = rawConfigSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => issue.path[0] === 'OIDC_TRUSTED_HOSTS'
        ? 'OIDC_TRUSTED_HOSTS: invalid host configuration'
        : `${issue.path.join('.') || '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`INVALID_CONFIG: ${details}`);
  }

  const config: AppConfig = {
    ...parsed.data,
    ...(parsed.data.MOTION_PUBLIC_BASE_PATH && !parsed.data.AUTH_COOKIE_PATH
      ? { AUTH_COOKIE_PATH: motionMountPath(parsed.data.MOTION_PUBLIC_BASE_PATH) || '/' }
      : {}),
    OPENDESIGN_CONSOLE_URL:
      parsed.data.OPENDESIGN_CONSOLE_URL ??
      deriveOpenDesignConsoleUrlFromOrigin(parsed.data.APP_PUBLIC_ORIGIN),
  };

  // Hard production safety latch: never allow dev auth bypass in production unless explicitly overridden.
  if (config.NODE_ENV === 'production' && config.AUTH_MODE === 'dev' && !config.ALLOW_INSECURE_DEV_AUTH) {
    throw new Error(
      'INSECURE_CONFIG: Refusing startup with NODE_ENV=production and AUTH_MODE=dev. Set AUTH_MODE=oidc, or explicitly set ALLOW_INSECURE_DEV_AUTH=true only for non-production sandboxes.',
    );
  }

  // OIDC requirements on API role.
  if (config.WORKER_ROLE === 'api' && config.AUTH_MODE === 'oidc') {
    const missing: string[] = [];
    if (!config.OIDC_ISSUER) missing.push('OIDC_ISSUER');
    if (!config.OIDC_CLIENT_ID) missing.push('OIDC_CLIENT_ID');
    if (!config.SESSION_SECRET || config.SESSION_SECRET.length < 32) {
      missing.push('SESSION_SECRET (minimum 32 characters)');
    }
    if (missing.length > 0) {
      throw new Error(`INVALID_CONFIG: AUTH_MODE=oidc requires ${missing.join(', ')}`);
    }
  }

  validateOidcTrustedHosts(config);

  // OpenDesign internal token requirement when live gateway mode is active.
  // API pods require OPENDESIGN_INTERNAL_API_TOKEN (or legacy OPENDESIGN_S2S_API_KEY) so AMR identity
  // verification and billing remain enforced; media workers may run least-privilege with only
  // OPENDESIGN_MEDIA_INTERNAL_TOKEN.
  if (
    config.WORKER_ROLE === 'api' &&
    config.MODEL_GATEWAY_MODE === 'opendesign' &&
    !config.OPENDESIGN_INTERNAL_API_TOKEN &&
    !config.OPENDESIGN_S2S_API_KEY
  ) {
    throw new Error(
      'INVALID_CONFIG: MODEL_GATEWAY_MODE=opendesign on api requires OPENDESIGN_INTERNAL_API_TOKEN (or OPENDESIGN_S2S_API_KEY; set MODEL_GATEWAY_MODE=mock for local dev/tests).',
    );
  }
  if (
    config.WORKER_ROLE === 'media' &&
    config.MODEL_GATEWAY_MODE === 'opendesign' &&
    !config.OPENDESIGN_MEDIA_INTERNAL_TOKEN &&
    !config.OPENDESIGN_INTERNAL_API_TOKEN &&
    !config.OPENDESIGN_S2S_API_KEY
  ) {
    throw new Error(
      'INVALID_CONFIG: MODEL_GATEWAY_MODE=opendesign on media worker requires OPENDESIGN_MEDIA_INTERNAL_TOKEN, OPENDESIGN_INTERNAL_API_TOKEN, or OPENDESIGN_S2S_API_KEY (set MODEL_GATEWAY_MODE=mock for local dev/tests).',
    );
  }

  if (config.SENTRY_WEB_DSN && !parseSentryDsn(config.SENTRY_WEB_DSN)) {
    throw new Error(
      'INVALID_CONFIG: SENTRY_WEB_DSN must be a valid Sentry DSN URL (https://<public-key>@<host>/<project-id>, or loopback http:// for local testing).',
    );
  }

  if (config.OPENMOTION_TRACERT_SPM_A && parseTracertSpmA(config.OPENMOTION_TRACERT_SPM_A) === null) {
    throw new Error(
      'INVALID_CONFIG: OPENMOTION_TRACERT_SPM_A must be a positive safe integer or a non-empty string up to 256 characters.',
    );
  }

  if (config.OPENMOTION_TRACERT_ENDPOINT && parseTracertEndpoint(config.OPENMOTION_TRACERT_ENDPOINT) === null) {
    throw new Error(
      'INVALID_CONFIG: OPENMOTION_TRACERT_ENDPOINT must be an HTTPS URL, loopback HTTP URL, or same-origin path without query/hash.',
    );
  }

  // Template pages run third-party game code; they must never share a host (or parent-domain cookies) with the app.
  if (config.GAME_PLAY_PUBLIC_ORIGIN) {
    try {
      assertDistinctCookielessPlayOrigin(config.GAME_PLAY_PUBLIC_ORIGIN, config.APP_PUBLIC_ORIGIN);
    } catch (error) {
      throw new Error(`INVALID_CONFIG (GAME_PLAY_PUBLIC_ORIGIN): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (config.PRISM_GAME_CATALOG_ENABLED && !config.PRISM_CONTENT_ENV) {
    throw new Error(
      'INVALID_CONFIG (PRISM_GAME_CATALOG_ENABLED): PRISM_CONTENT_ENV must be set to "dev" or "prod" when PRISM_GAME_CATALOG_ENABLED=true.',
    );
  }

  if (config.PRISM_INTERNAL_ORIGIN) {
    const parsed = new URL(config.PRISM_INTERNAL_ORIGIN);
    if (
      parsed.protocol !== 'https:' ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      throw new Error(
        'INVALID_CONFIG (PRISM_INTERNAL_ORIGIN): must be a clean HTTPS origin without credentials, path, query, or hash.',
      );
    }
  }

  return Object.freeze(config);
}

let cachedConfig: AppConfig | null = null;

export function getConfig(): AppConfig {
  if (!cachedConfig) {
    cachedConfig = parseConfig(process.env);
  }
  return cachedConfig;
}

export function resetConfigForTests(): void {
  cachedConfig = null;
}
