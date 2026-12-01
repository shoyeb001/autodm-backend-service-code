import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { OAuthService } from "../../core/instagram/oauth.service.js";
import { ensureOrgAccess, requireAuth } from "../../infra/auth/session-guard.js";
import { apiError, apiSuccess } from "../../shared/utils/response.js";

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
    try {
        const ctx = await requireAuth(event);
        const organizationId = event.queryStringParameters?.organizationId || ctx.defaultOrganizationId;
        await ensureOrgAccess(ctx.userId, organizationId);
        const accounts = await OAuthService.listConnectedAccounts(organizationId);
        return apiSuccess({ accounts });
    } catch (error: any) {
        return apiError(error.message || "Failed to list accounts", error.statusCode || 500, error.code)
    }
}