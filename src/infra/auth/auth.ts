import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { getDb, schema } from '../database/client.js';

export const auth = betterAuth({
    database: drizzleAdapter(getDb(), {
        provider: 'pg',
        schema: {
            user: schema.users,
            session: schema.authSession,
            account: schema.authAccount,
            verification: schema.authVerification,
        },
    }),
    secret: process.env.BETTER_AUTH_SECRET || 'dev_secret_key_at_least_32_characters_long_12345',
    baseURL: process.env.BETTER_AUTH_URL || 'http://localhost:3000',
    trustedOrigins: [
        process.env.FRONTEND_URL || 'http://localhost:3000',
    ],
    emailAndPassword: {
        enabled: true,
    },
    // socialProviders: {
    //     google: {
    //         clientId: process.env.GOOGLE_CLIENT_ID || '',
    //         clientSecret: process.env.GOOGLE_CLIENT_SECRET || '',
    //         enabled: Boolean(process.env.GOOGLE_CLIENT_ID),
    //     },
    // },
});