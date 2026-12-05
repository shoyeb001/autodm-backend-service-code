import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { AutomationService } from '../../core/automations/automation.service.js';
import { ensureOrgAccess, requireAuth } from '../../infra/auth/session-guard.js';
import { updateAutomationSchema } from '../../shared/schemas/automation.schema.js';
import { apiError, apiSuccess } from '../../shared/utils/response.js';

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
    try {
        const ctx = await requireAuth(event);
        const automationId = event.pathParameters?.id;

        if (!automationId) {
            return apiError('Automation id is required', 400, 'BAD_REQUEST');
        }

        const body = JSON.parse(event.body || '{}');
        const validated = updateAutomationSchema.parse(body);

        const organizationId = validated.organizationId || ctx.defaultOrganizationId;
        await ensureOrgAccess(ctx.userId, organizationId);

        const automation = await AutomationService.update(organizationId, automationId, validated);
        return apiSuccess({ automation });
    } catch (err: any) {
        if (err.name === 'ZodError') {
            return apiError(err.errors[0]?.message || 'Validation error', 400, 'VALIDATION_ERROR');
        }
        return apiError(err.message || 'Failed to update automation', err.statusCode || 500, err.code);
    }
};