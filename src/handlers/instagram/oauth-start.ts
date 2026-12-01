import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { OAuthService } from '../../core/instagram/oauth.service.js';
import { ensureOrgAccess, requireAuth } from '../../infra/auth/session-guard.js';
import { apiError, apiSuccess } from '../../shared/utils/response.js';

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  try {
    const ctx = await requireAuth(event);
    const organizationId = event.queryStringParameters?.organizationId || ctx.defaultOrganizationId;

    await ensureOrgAccess(ctx.userId, organizationId);

    const authorizationUrl = OAuthService.buildConnectUrl({
      userId: ctx.userId,
      organizationId,
    });

    if (event.queryStringParameters?.redirect === 'true') {
      return {
        statusCode: 302,
        headers: { Location: authorizationUrl },
      };
    }

    return apiSuccess({ authorizationUrl });
  } catch (err: any) {
    return apiError(err.message || 'Failed to start OAuth', err.statusCode || 500, err.code);
  }
};