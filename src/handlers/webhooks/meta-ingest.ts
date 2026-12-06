import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { WebhookService } from '../../core/webhooks/webhook.service.js';
import { logger } from '../../shared/utils/logger.js';
import { apiError, apiSuccess } from '../../shared/utils/response.js';

function getHeaderCaseInsensitive(
  headers: Record<string, string | undefined> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target) return value;
  }
  return undefined;
}

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  const rawBody = event.body
    ? event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body
    : '{}';

  const signature = getHeaderCaseInsensitive(event.headers, 'x-hub-signature-256');

  if (!WebhookService.verifySignature(rawBody, signature)) {
    logger.warn('Rejected Instagram webhook with invalid signature', {
      hasSignature: Boolean(signature),
    });
    return apiError('Invalid webhook signature', 401, 'INVALID_SIGNATURE');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return apiError('Invalid JSON payload', 400, 'INVALID_JSON');
  }

  const summary = await WebhookService.ingestWebhook(payload);
  logger.info('Instagram webhook processed', summary);

  return apiSuccess({ status: 'EVENT_RECEIVED', ...summary });
};