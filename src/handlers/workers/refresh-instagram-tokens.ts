import type { Context, ScheduledEvent } from 'aws-lambda';
import { TokenRefreshService } from '../../core/instagram/token-refresh.service.js';
import { logger, sanitizeLogMessage } from '../../shared/utils/logger.js';

export const handler = async (event: ScheduledEvent, context?: Context) => {
    const startedAt = Date.now();
    const awsRequestId = context?.awsRequestId;

    const parsedDays = Number.parseInt(process.env.TOKEN_REFRESH_WITHIN_DAYS || '5', 10);
    const parsedBatch = Number.parseInt(process.env.TOKEN_REFRESH_BATCH_SIZE || '100', 10);

    const refreshWithinDays = Number.isFinite(parsedDays) ? parsedDays : 5;
    const batchSize = Number.isFinite(parsedBatch) ? parsedBatch : 100;

    logger.info('worker.token_refresh.invoked', {
        awsRequestId,
        scheduleId: event?.id ?? null,
        refreshWithinDays,
        batchSize,
    });

    try {
        const result = await TokenRefreshService.refreshDueTokens({
            refreshWithinDays,
            batchSize,
        });

        logger.info('worker.token_refresh.completed', {
            awsRequestId,
            durationMs: Date.now() - startedAt,
            ...result,
        });

        return result;
    } catch (err) {
        logger.error('worker.token_refresh.failed', {
            awsRequestId,
            errorName: err instanceof Error ? err.name : 'UnknownError',
            errorMessage: sanitizeLogMessage(err),
            durationMs: Date.now() - startedAt,
        });
        throw err;
    }
};