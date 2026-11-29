import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import { auth } from "../../infra/auth/auth.js";

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
    //convert API gateway http event to fetch request
    const protocol = event.headers['x-forwarded-proto'] || 'https';
    const host = event.headers.host || 'localhost';
    const url = `${protocol}://${host}${event.rawPath}${event.rawQueryString ? `?${event.rawQueryString}` : ''}`;

    const headers = new Headers();
    for (const [key, value] of Object.entries(event.headers)) {
        if (value) headers.set(key, value);
    }

    //pass incoming cookies

    if (event.cookies && event.cookies.length > 0) {
        headers.set('cookie', event.cookies.join(';'));
    }

    const req = new Request(url, {
        method: event.requestContext.http.method,
        headers,
        body: event.body ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString() : event.body) : undefined,
    });

    // better auth code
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
}