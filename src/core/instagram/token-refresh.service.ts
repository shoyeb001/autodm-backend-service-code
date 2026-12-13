import { asc, eq, isNull, lt, or } from 'drizzle-orm';
import { getDb, schema } from '../../infra/database/client.js';
import { InstagramApiError, MetaInstagramClient } from '../../infra/instagram/graph-api.client.js';
import { logger, sanitizeLogMessage } from '../../shared/utils/logger.js';
import { TokenEncryptionService } from '../../shared/utils/token-encryption.js';

const DEFAULT_TOKEN_LIFETIME_SECONDS = 60 * 24 * 60 * 60; // 60 days

export interface TokenRefreshSweepResult {
    examined: number;
    refreshed: number;
    expired: number;
    failed: number;
}

export class TokenRefreshService {
    static async refreshDueTokens(input?: {
        refreshWithinDays?: number;
        batchSize?: number;
    }): Promise<TokenRefreshSweepResult> {
        const encryptionKey = process.env.ENCRYPTION_KEY;
        if (!encryptionKey) {
            throw new Error('ENCRYPTION_KEY environment variable is not defined');
        }

        const refreshWithinDays = Math.max(1, Math.min(59, input?.refreshWithinDays ?? 5));
        const batchSize = Math.max(1, Math.min(500, input?.batchSize ?? 100));

        const now = new Date();
        const expiringBefore = new Date(now.getTime() + refreshWithinDays * 24 * 60 * 60 * 1000);

        const db = getDb();
        const accounts = await db
            .select({
                id: schema.instagramAccounts.id,
                organizationId: schema.instagramAccounts.organizationId,
                instagramUserId: schema.instagramAccounts.instagramUserId,
                username: schema.instagramAccounts.username,
                encryptedAccessToken: schema.instagramAccounts.encryptedAccessToken,
                tokenExpiresAt: schema.instagramAccounts.tokenExpiresAt,
            })
            .from(schema.instagramAccounts)
            .where(
                or(
                    isNull(schema.instagramAccounts.tokenExpiresAt),
                    lt(schema.instagramAccounts.tokenExpiresAt, expiringBefore)
                )
            )
            .orderBy(asc(schema.instagramAccounts.tokenExpiresAt))
            .limit(batchSize);

        const result: TokenRefreshSweepResult = {
            examined: accounts.length,
            refreshed: 0,
            expired: 0,
            failed: 0,
        };

        logger.info('token_refresh.sweep_started', {
            dueCount: accounts.length,
            refreshWithinDays,
            expiringBefore: expiringBefore.toISOString(),
        });

        const encryption = new TokenEncryptionService(encryptionKey);
        const metaClient = new MetaInstagramClient(process.env.META_GRAPH_API_VERSION || 'v25.0');

        for (const account of accounts) {
            // Meta cannot refresh a token that is already past its 60-day expiry
            if (account.tokenExpiresAt && account.tokenExpiresAt <= now) {
                result.expired += 1;
                logger.warn('token_refresh.account_already_expired', {
                    instagramAccountId: account.id,
                    organizationId: account.organizationId,
                    username: account.username,
                    tokenExpiresAt: account.tokenExpiresAt.toISOString(),
                });
                continue;
            }

            try {
                const plainToken = encryption.decrypt(account.encryptedAccessToken);
                const refreshed = await metaClient.refreshLongLivedToken(plainToken);

                const nextExpiresAt = new Date(
                    now.getTime() + (refreshed.expiresIn ?? DEFAULT_TOKEN_LIFETIME_SECONDS) * 1000
                );
                const nextEncryptedToken = encryption.encrypt(refreshed.accessToken);

                await db
                    .update(schema.instagramAccounts)
                    .set({
                        encryptedAccessToken: nextEncryptedToken,
                        tokenExpiresAt: nextExpiresAt,
                    })
                    .where(eq(schema.instagramAccounts.id, account.id));

                result.refreshed += 1;
                logger.info('token_refresh.account_refreshed', {
                    instagramAccountId: account.id,
                    organizationId: account.organizationId,
                    username: account.username,
                    nextExpiresAt: nextExpiresAt.toISOString(),
                });
            } catch (err) {
                result.failed += 1;
                logger.error('token_refresh.account_failed', {
                    instagramAccountId: account.id,
                    organizationId: account.organizationId,
                    username: account.username,
                    errorCode: err instanceof InstagramApiError ? String(err.code) : 'UNKNOWN_ERROR',
                    retryable: err instanceof InstagramApiError ? err.retryable : true,
                    errorMessage: sanitizeLogMessage(err),
                });
            }
        }

        logger.info('token_refresh.sweep_completed', { ...result });
        return result;
    }
}