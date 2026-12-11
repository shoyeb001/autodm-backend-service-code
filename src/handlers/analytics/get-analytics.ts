import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, Context } from 'aws-lambda';
import { AnalyticsService } from '../../core/analytics/analytics.service.js';
import { ensureOrgAccess, requireAuth } from '../../infra/auth/session-guard.js';
import { analyticsQuerySchema } from '../../shared/schemas/analytics.schema.js';
import { logger, sanitizeLogMessage } from '../../shared/utils/logger.js';
import { apiError, apiSuccess } from '../../shared/utils/response.js';

export const handler = async (
    event: APIGatewayProxyEventV2,
    context?: Context
): Promise<APIGatewayProxyResultV2> => {
    const startedAt = Date.now();
    const awsRequestId = context?.awsRequestId;

    try {
        const ctx = await requireAuth(event);
        const parsed = analyticsQuerySchema.parse(event.queryStringParameters || {});
        const organizationId = parsed.organizationId || ctx.defaultOrganizationId;

        await ensureOrgAccess(ctx.userId, organizationId);

        logger.info('analytics.fetch.started', {
            awsRequestId,
            organizationId,
            range: parsed.range,
            hasAccountFilter: Boolean(parsed.instagramAccountId),
            statusFilter: parsed.status ?? null,
        });

        const analytics = await AnalyticsService.getDashboardAnalytics(organizationId, parsed);

        logger.info('analytics.fetch.succeeded', {
            awsRequestId,
            organizationId,
            totalExecutions: analytics.summary.totalExecutions,
            recentCount: analytics.recentExecutions.length,
            durationMs: Date.now() - startedAt,
        });

        return apiSuccess(analytics);
    } catch (err: any) {
        if (err?.name === 'ZodError') {
            return apiError(err.errors?.[0]?.message || 'Validation error', 400, 'VALIDATION_ERROR');
        }

        logger.error('analytics.fetch.failed', {
            awsRequestId,
            statusCode: err?.statusCode || 500,
            errorCode: err?.code || null,
            errorMessage: sanitizeLogMessage(err),
            durationMs: Date.now() - startedAt,
        });

        return apiError(err.message || 'Failed to load analytics', err.statusCode || 500, err.code);
    }
};