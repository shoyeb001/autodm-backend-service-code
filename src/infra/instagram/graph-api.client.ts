export interface SendDmParams {
  instagramUserId?: string;
  recipientId: string;
  message: string;
  accessToken: string;
}

export interface InstagramTokenResponse {
  accessToken: string;
  userId?: string;
  expiresIn?: number;
}

export interface InstagramProfile {
  id: string;
  username: string;
  accountType: string;
}

export class MetaInstagramClient {
  private readonly graphApiVersion: string;

  constructor(graphApiVersion = process.env.META_GRAPH_API_VERSION || 'v25.0') {
    this.graphApiVersion = graphApiVersion;
  }

  buildAuthorizationUrl(input: {
    appId: string;
    redirectUri: string;
    state: string;
    scopes: string[];
  }): string {
    const url = new URL('https://www.instagram.com/oauth/authorize');
    url.searchParams.set('client_id', input.appId);
    url.searchParams.set('redirect_uri', input.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', input.scopes.join(','));
    url.searchParams.set('state', input.state);
    url.searchParams.set('enable_fb_login', '0');
    url.searchParams.set('force_authentication', '1');
    url.searchParams.set('version', this.graphApiVersion);

    return url.toString();
  }

  async exchangeCodeForShortLivedToken(input: {
    appId: string;
    appSecret: string;
    redirectUri: string;
    code: string;
  }): Promise<InstagramTokenResponse> {
    const form = new URLSearchParams({
      client_id: input.appId,
      client_secret: input.appSecret,
      grant_type: 'authorization_code',
      redirect_uri: input.redirectUri,
      code: input.code,
    });

    const response = await fetch('https://api.instagram.com/oauth/access_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });

    const data = (await response.json()) as any;
    if (!response.ok || !data.access_token) {
      throw new Error(`Short-lived token exchange failed: ${JSON.stringify(data)}`);
    }

    return {
      accessToken: data.access_token,
      userId: data.user_id ? String(data.user_id) : undefined,
    };
  }

  async exchangeForLongLivedToken(input: {
    appSecret: string;
    shortLivedToken: string;
  }): Promise<InstagramTokenResponse> {
    const url = new URL(`https://graph.instagram.com/${this.graphApiVersion}/access_token`);
    url.searchParams.set('grant_type', 'ig_exchange_token');
    url.searchParams.set('client_secret', input.appSecret);
    url.searchParams.set('access_token', input.shortLivedToken);

    const response = await fetch(url);
    const data = (await response.json()) as any;
    if (!response.ok || !data.access_token) {
      throw new Error(`Long-lived token exchange failed: ${JSON.stringify(data)}`);
    }

    return {
      accessToken: data.access_token,
      expiresIn: data.expires_in,
    };
  }

  async getConnectedProfile(accessToken: string): Promise<InstagramProfile> {
    const url = new URL(`https://graph.instagram.com/${this.graphApiVersion}/me`);
    url.searchParams.set('fields', 'id,username,account_type');
    url.searchParams.set('access_token', accessToken);

    const response = await fetch(url);
    const data = (await response.json()) as any;
    if (!response.ok || !data.id || !data.username) {
      throw new Error(`Instagram profile fetch failed: ${JSON.stringify(data)}`);
    }

    return {
      id: String(data.id),
      username: data.username,
      accountType: data.account_type || 'UNKNOWN',
    };
  }

  async subscribeAppToWebhooks(input: {
    instagramUserId: string;
    accessToken: string;
    fields?: string[];
  }): Promise<void> {
    const fields = input.fields || ['comments', 'live_comments', 'messages', 'messaging_postbacks'];
    const url = new URL(
      `https://graph.instagram.com/${this.graphApiVersion}/${input.instagramUserId}/subscribed_apps`
    );
    url.searchParams.set('subscribed_fields', fields.join(','));
    url.searchParams.set('access_token', input.accessToken);

    const response = await fetch(url, { method: 'POST' });
    const data = (await response.json()) as any;
    if (!response.ok || data.success !== true) {
      throw new Error(`Webhook subscription failed: ${JSON.stringify(data)}`);
    }
  }
}

export async function sendDirectMessage({ instagramUserId = 'me', recipientId, message, accessToken }: SendDmParams) {
  const version = process.env.META_GRAPH_API_VERSION || 'v25.0';
  const url = `https://graph.instagram.com/${version}/${instagramUserId}/messages`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      recipient: { id: recipientId },
      message: { text: message },
    }),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Meta Graph API error (${response.status}): ${errorText}`);
  }

  return response.json();
}