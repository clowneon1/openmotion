import { parseConfig, type AppConfig } from '../../src/infra/config.ts';
import { SignJWT } from 'jose';

export function makeConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  return parseConfig({
    NODE_ENV: 'test',
    WORKER_ROLE: 'api',
    APP_PUBLIC_ORIGIN: 'https://motion.example.test',
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: 'https://idp.example.test',
    OIDC_CLIENT_ID: 'openmotion-cloud-client',
    OIDC_CLIENT_SECRET: 'ephemeral-test-client-secret',
    SESSION_SECRET: '0'.repeat(32),
    MODEL_GATEWAY_MODE: 'mock',
    DATABASE_URL: 'postgres://postgres:postgres@127.0.0.1:5432/openmotion',
    REDIS_URL: 'redis://127.0.0.1:6379',
    ...overrides,
  });
}

export const VELA_ISSUER = 'https://amr-api.open-design.ai/api/auth';
export const VELA_CLIENT_ID = 'openmotion-first-party';
export const VELA_CLIENT_SECRET = 'vela-hs256-client-secret-minimum-32-chars';

export async function signHs256Jwt(
  claims: Record<string, unknown>,
  options: { secret?: string; issuer?: string; audience?: string } = {},
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuedAt()
    .setIssuer(options.issuer ?? VELA_ISSUER)
    .setAudience(options.audience ?? VELA_CLIENT_ID)
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(options.secret ?? VELA_CLIENT_SECRET));
}

export function makeVelaConfig(overrides: Record<string, string | undefined> = {}): AppConfig {
  return makeConfig({
    OIDC_ISSUER: VELA_ISSUER,
    OIDC_CLIENT_ID: VELA_CLIENT_ID,
    OIDC_CLIENT_SECRET: VELA_CLIENT_SECRET,
    ...overrides,
  });
}
