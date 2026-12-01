import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { OAuthService } from '../../core/instagram/oauth.service.js';
import { logger } from '../../shared/utils/logger.js';

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  const query = event.queryStringParameters || {};

  if (query.error) {
    return {
      statusCode: 302,
      headers: {
        Location: OAuthService.buildFrontendRedirect('error', query.error_description || query.error),
      },
    };
  }

  if (!query.code || !query.state) {
    return {
      statusCode: 302,
      headers: {
        Location: OAuthService.buildFrontendRedirect('error', 'missing_oauth_code'),
      },
    };
  }

  try {
    await OAuthService.completeConnection({
      code: query.code,
      state: query.state,
    });

    return {
      statusCode: 302,
      headers: {
        Location: OAuthService.buildFrontendRedirect('connected'),
      },
    };
  } catch (err: any) {
    logger.error('Instagram OAuth callback failed', { error: err.message });
    return {
      statusCode: 302,
      headers: {
        Location: OAuthService.buildFrontendRedirect('error', err.code || 'oauth_failed'),
      },
    };
  }
};