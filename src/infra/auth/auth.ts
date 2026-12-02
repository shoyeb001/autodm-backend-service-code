import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { getDb, schema } from '../database/client.js';

function getTrustedOrigins(): string[] {
  const raw = [
    process.env.BETTER_AUTH_TRUSTED_ORIGINS,
    process.env.FRONTEND_URL,
    'http://localhost:3000',
  ]
    .filter(Boolean)
    .join(',');

  return Array.from(
    new Set(
      raw
        .split(',')
        .map((origin) => origin.trim().replace(/\/$/, ''))
        .filter(Boolean)
    )
  );
}

export const auth = betterAuth({
  appName: 'AutoDM',
  database: drizzleAdapter(getDb(), {
    provider: 'pg',
    schema: {
      user: schema.authUser,
      session: schema.authSession,
      account: schema.authAccount,
      verification: schema.authVerification,
    },
  }),
  secret: process.env.BETTER_AUTH_SECRET || 'dev_secret_key_at_least_32_characters_long_12345',
  baseURL: process.env.BETTER_AUTH_URL || 'http://localhost:3000',
  trustedOrigins: getTrustedOrigins(),
  emailAndPassword: {
    enabled: true,
    minPasswordLength: 8,
    requireEmailVerification: false,
  },
});
