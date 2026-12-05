import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { AutomationService } from '../../core/automations/automation.service.js';
import { ensureOrgAccess, requireAuth } from '../../infra/auth/session-guard.js';
import { apiError, apiSuccess } from '../../shared/utils/response.js';

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  try {
    const ctx = await requireAuth(event);
    const organizationId = event.queryStringParameters?.organizationId || ctx.defaultOrganizationId;
    const automationId = event.pathParameters?.id;

    if (!automationId) {
      return apiError('Automation id is required', 400, 'BAD_REQUEST');
    }

    await ensureOrgAccess(ctx.userId, organizationId);
    await AutomationService.delete(organizationId, automationId);

    return apiSuccess({ deleted: true });
  } catch (err: any) {
    return apiError(err.message || 'Failed to delete automation', err.statusCode || 500, err.code);
  }
};