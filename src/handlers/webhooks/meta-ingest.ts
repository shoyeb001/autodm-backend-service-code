import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, Context } from 'aws-lambda';
import { WebhookService } from '../../core/webhooks/webhook.service.js';
import { logger, sanitizeLogMessage } from '../../shared/utils/logger.js';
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

export const handler = async (
  event: APIGatewayProxyEventV2,
  context?: Context
): Promise<APIGatewayProxyResultV2> => {
  const startedAt = Date.now();
  const awsRequestId = context?.awsRequestId;

  const rawBody = event.body
    ? event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body
    : '{}';

  const signature = getHeaderCaseInsensitive(event.headers, 'x-hub-signature-256');

  logger.info('webhook.ingest.received', {
    awsRequestId,
    bodyBytes: Buffer.byteLength(rawBody, 'utf8'),
    isBase64Encoded: Boolean(event.isBase64Encoded),
    hasSignature: Boolean(signature),
  });

  if (!WebhookService.verifySignature(rawBody, signature)) {
    logger.warn('webhook.ingest.signature_rejected', {
      awsRequestId,
      hasSignature: Boolean(signature),
      durationMs: Date.now() - startedAt,
    });
    return apiError('Invalid webhook signature', 401, 'INVALID_SIGNATURE');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch (err) {
    logger.warn('webhook.ingest.invalid_json', {
      awsRequestId,
      bodyBytes: Buffer.byteLength(rawBody, 'utf8'),
      errorMessage: sanitizeLogMessage(err),
      durationMs: Date.now() - startedAt,
    });
    return apiError('Invalid JSON payload', 400, 'INVALID_JSON');
  }

  try {
    const summary = await WebhookService.ingestWebhook(payload);
    logger.info('webhook.ingest.completed', {
      awsRequestId,
      durationMs: Date.now() - startedAt,
      ...summary,
    });
    return apiSuccess({ status: 'EVENT_RECEIVED', ...summary });
  } catch (err) {
    logger.error('webhook.ingest.failed', {
      awsRequestId,
      errorName: err instanceof Error ? err.name : 'UnknownError',
      errorMessage: sanitizeLogMessage(err),
      durationMs: Date.now() - startedAt,
    });
    return apiError('Failed to process webhook payload', 500, 'WEBHOOK_INGEST_FAILED');
  }
};
