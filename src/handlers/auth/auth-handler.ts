import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from 'aws-lambda';
import { auth } from '../../infra/auth/auth.js';

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  try {
    const protocol = event.headers['x-forwarded-proto'] || 'https';
    const host = event.headers.host || 'localhost';
    const url = `${protocol}://${host}${event.rawPath}${event.rawQueryString ? `?${event.rawQueryString}` : ''}`;

    const headers = new Headers();
    for (const [key, value] of Object.entries(event.headers || {})) {
      if (value) headers.set(key, value);
    }

    if (event.cookies && event.cookies.length > 0) {
      headers.set('cookie', event.cookies.join('; '));
    }

    const body = event.body
      ? event.isBase64Encoded
        ? Buffer.from(event.body, 'base64').toString()
        : event.body
      : undefined;

    const req = new Request(url, {
      method: event.requestContext.http.method,
      headers,
      body,
    });

    const response = await auth.handler(req);
    const responseHeaders: Record<string, string> = {};
    const cookies: string[] = [];

    response.headers.forEach((value, key) => {
      if (key.toLowerCase() === 'set-cookie') {
        cookies.push(value);
      } else {
        responseHeaders[key] = value;
      }
    });

    const responseBody = await response.text();
    return {
      statusCode: response.status,
      headers: responseHeaders,
      cookies: cookies.length > 0 ? cookies : undefined,
      body: responseBody,
    };
  } catch (error) {
    console.error('Auth handler error:', error);
    return {
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: { message: 'Authentication service error' } }),
    };
  }
};
