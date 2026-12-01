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
        await OAuthService.disconnectAccount(organizationId, accountId);

        return apiSuccess({ disconnected: true });
    } catch (err: any) {
        return apiError(err.message || 'Failed to disconnect account', err.statusCode || 500, err.code);
    }
};