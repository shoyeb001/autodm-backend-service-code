import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, Context } from 'aws-lambda';
import { logger } from '../../shared/utils/logger.js';

export const handler = async (
  event: APIGatewayProxyEventV2,
  context?: Context
): Promise<APIGatewayProxyResultV2> => {
  const query = event.queryStringParameters || {};
  const mode = query['hub.mode'];
  const token = query['hub.verify_token'];
  const challenge = query['hub.challenge'];

  const expectedToken = process.env.META_WEBHOOK_VERIFY_TOKEN || 'autodm_verify_token';

  logger.info('webhook.verify.received', {
    awsRequestId: context?.awsRequestId,
    mode: mode ?? null,
    hasToken: Boolean(token),
    hasChallenge: Boolean(challenge),
  });

  if (mode === 'subscribe' && token === expectedToken) {
    logger.info('webhook.verify.succeeded', { awsRequestId: context?.awsRequestId });
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'text/plain' },
      body: challenge || '',
    };
  }

  logger.warn('webhook.verify.failed', {
    awsRequestId: context?.awsRequestId,
    modeMatches: mode === 'subscribe',
    hasToken: Boolean(token),
  });

  return {
    statusCode: 403,
    body: 'Verification token mismatch',
  };
};
