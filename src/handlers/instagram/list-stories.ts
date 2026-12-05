import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { OAuthService } from '../../core/instagram/oauth.service.js';
import { ensureOrgAccess, requireAuth } from '../../infra/auth/session-guard.js';
import { apiError, apiSuccess } from '../../shared/utils/response.js';

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
    try {
        const ctx = await requireAuth(event);
        const organizationId = event.queryStringParameters?.organizationId || ctx.defaultOrganizationId;
        const accountId = event.pathParameters?.id;

        if (!accountId) {
            return apiError('Instagram account id is required', 400, 'BAD_REQUEST');
        }

        await ensureOrgAccess(ctx.userId, organizationId);
        const media = await OAuthService.listAccountStories(organizationId, accountId);

        return apiSuccess({ media });
    } catch (err: any) {
        return apiError(err.message || 'Failed to fetch Instagram stories', err.statusCode || 500, err.code);
    }
};