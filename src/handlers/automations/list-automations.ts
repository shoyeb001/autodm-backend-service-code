import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { AutomationService } from '../../core/automations/automation.service.js';
import { apiError, apiSuccess } from '../../shared/utils/response.js';
import { ensureOrgAccess, requireAuth } from '../../infra/auth/session-guard.js';

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  try {
    const ctx = await requireAuth(event);
    const organizationId = event.queryStringParameters?.organizationId || ctx.defaultOrganizationId;
    await ensureOrgAccess(ctx.userId, organizationId);
    const automations = await AutomationService.listByOrg(organizationId);
    return apiSuccess({ automations });
  } catch (err: any) {
    return apiError(err.message || 'Failed to list automations', err.statusCode || 500, err.code);
  }
};