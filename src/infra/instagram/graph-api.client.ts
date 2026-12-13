import { logger, sanitizeLogMessage } from '../../shared/utils/logger.js';

export interface SendDmParams {
  instagramUserId?: string;
  recipientId: string;
  message: string;
  accessToken: string;
}
export interface DmButton {
  label: string;
  url: string;
}

export interface DmCarouselCard {
  headline: string;
  description: string;
  imageUrl?: string;
  buttonLabel: string;
  buttonUrl: string;
}

export interface SendPrivateReplyInput {
  instagramUserId: string;
  accessToken: string;
  commentId: string;
  recipientId?: string;
  message: string;
  dmType?: 'BUTTON' | 'MESSAGE' | 'CAROUSEL';
  headline?: string;
  description?: string;
  buttons?: DmButton[];
  imageUrl?: string;
  cards?: DmCarouselCard[];
}
export interface InstagramMessageResponse {
  recipient_id?: string;
  message_id?: string;
}

export interface GatePromptButton {
  type: 'web_url' | 'postback';
  title: string;
  url?: string;
  payload?: string;
}

export interface SendGatePromptInput {
  instagramUserId: string;
  accessToken: string;
  commentId?: string;
  recipientId?: string;
  message: string;
  buttons: GatePromptButton[];
}

export interface FollowCheckResult {
  known: boolean;
  isFollowing: boolean;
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

export interface InstagramMedia {
  id: string;
  caption: string | null;
  mediaType: string;
  mediaProductType: 'FEED' | 'REELS' | 'STORY' | null;
  mediaUrl: string | null;
  thumbnailUrl: string | null;
  permalink: string | null;
  timestamp: string | null;
}

const META_RATE_LIMIT_CODES = new Set<number>([4, 17, 32, 613]);

export class InstagramApiError extends Error {
  constructor(
    public readonly code: string | number,
    message: string,
    public readonly retryable: boolean,
    public readonly rateLimited = false,
    public readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'InstagramApiError';
  }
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

  //get owner of the media

  async getMediaOwner(input: {
    mediaId: string;
    accessToken: string;
  }): Promise<{ id: string } | null> {
    const startedAt = Date.now();
    const url = new URL(`https://graph.instagram.com/${this.graphApiVersion}/${input.mediaId}`);
    url.searchParams.set('fields', 'id,owner');
    url.searchParams.set('access_token', input.accessToken);
    const response = await fetch(url);
    const data = (await response.json()) as any;
    if (!response.ok || !data?.owner?.id) {
      logger.warn('meta.api.get_media_owner.miss', {
        mediaId: input.mediaId,
        httpStatus: response.status,
        errorCode: data?.error?.code ?? null,
        durationMs: Date.now() - startedAt,
      });
      return null;
    }
    return { id: String(data.owner.id) };
  }

  //list media

  async listMedia(input: {
    instagramUserId: string;
    accessToken: string;
    limit?: number;
  }): Promise<InstagramMedia[]> {
    return this.fetchMediaCollection(`/${input.instagramUserId}/media`, input.accessToken, input.limit);
  }

  async listStories(input: {
    instagramUserId: string;
    accessToken: string;
    limit?: number;
  }): Promise<InstagramMedia[]> {
    return this.fetchMediaCollection(`/${input.instagramUserId}/stories`, input.accessToken, input.limit, 'STORY');
  }

  private async fetchMediaCollection(
    path: string,
    accessToken: string,
    limit = 50,
    fallbackProductType: 'FEED' | 'REELS' | 'STORY' | null = null
  ): Promise<InstagramMedia[]> {
    const url = new URL(`https://graph.instagram.com/${this.graphApiVersion}${path}`);
    url.searchParams.set(
      'fields',
      'id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp'
    );
    url.searchParams.set('limit', String(limit));
    url.searchParams.set('access_token', accessToken);
    const response = await fetch(url);
    const payload = (await response.json()) as any;
    if (!response.ok) {
      throw new Error(payload?.error?.message || `Instagram API request failed (${response.status})`);
    }
    return (payload.data ?? []).flatMap((item: any) => {
      if (!item.id || !item.media_type) return [];
      const rawProduct = item.media_product_type ?? fallbackProductType;
      const mediaProductType =
        rawProduct === 'FEED' || rawProduct === 'REELS' || rawProduct === 'STORY' ? rawProduct : null;
      return [
        {
          id: String(item.id),
          caption: item.caption ?? null,
          mediaType: String(item.media_type),
          mediaProductType,
          mediaUrl: item.media_url ?? null,
          thumbnailUrl: item.thumbnail_url ?? null,
          permalink: item.permalink ?? null,
          timestamp: item.timestamp ?? null,
        },
      ];
    });
  }

  async refreshLongLivedToken(accessToken: string): Promise<InstagramTokenResponse> {
    const startedAt = Date.now();
    const url = new URL(`https://graph.instagram.com/${this.graphApiVersion}/refresh_access_token`);
    url.searchParams.set('grant_type', 'ig_refresh_token');
    url.searchParams.set('access_token', accessToken);

    const response = await fetch(url);
    const rawText = await response.text();
    let data: any = {};
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      data = {};
    }

    if (!response.ok || !data.access_token) {
      const numericCode = Number(data?.error?.code ?? data?.code);
      const code = !Number.isNaN(numericCode) ? numericCode : response.status;
      const safeMessage = sanitizeLogMessage(
        data?.error?.message ?? data?.error_message ?? `Long-lived token refresh failed (${response.status})`
      );
      const rateLimited =
        response.status === 429 ||
        (!Number.isNaN(numericCode) && META_RATE_LIMIT_CODES.has(numericCode));
      const retryable = rateLimited || Boolean(data?.error?.is_transient) || response.status >= 500;

      logger.warn('meta.api.refresh_token.failed', {
        httpStatus: response.status,
        errorCode: code,
        rateLimited,
        retryable,
        errorMessage: safeMessage,
        durationMs: Date.now() - startedAt,
      });

      throw new InstagramApiError(code, safeMessage, retryable, rateLimited);
    }

    return {
      accessToken: String(data.access_token),
      expiresIn: typeof data.expires_in === 'number' ? data.expires_in : undefined,
    };
  }

  async sendPrivateReply(input: SendPrivateReplyInput): Promise<InstagramMessageResponse> {
    const startedAt = Date.now();
    const recipientMode = input.recipientId ? 'recipient_id' : 'comment_id';
    const dmType = input.dmType || 'MESSAGE';
    const url = `https://graph.instagram.com/${this.graphApiVersion}/${input.instagramUserId}/messages`;

    logger.info('meta.api.send_private_reply.started', {
      instagramUserId: input.instagramUserId,
      recipientMode,
      dmType,
      commentId: input.commentId,
    });

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipient: input.recipientId ? { id: input.recipientId } : { comment_id: input.commentId },
        message: buildMessagePayload(input)
      })
    });
    const rawText = await response.text();
    let payload: any = {};
    try {
      payload = rawText ? JSON.parse(rawText) : {};
    } catch {
      payload = {};
    }
    if (!response.ok || payload?.error || payload?.error_message) {
      const numericCode = Number(payload?.error?.code ?? payload?.code);
      const code = !Number.isNaN(numericCode) ? numericCode : response.status;
      const rawMessage =
        payload?.error?.message ??
        payload?.error_message ??
        `Instagram API error (${response.status})`;
      const safeMessage = sanitizeLogMessage(rawMessage);
      const rateLimited =
        response.status === 429 ||
        (!Number.isNaN(numericCode) && META_RATE_LIMIT_CODES.has(numericCode));
      const retryAfterHeader = response.headers.get('retry-after');
      const parsedRetryAfter = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
      const retryAfterSeconds =
        !Number.isNaN(parsedRetryAfter) && parsedRetryAfter > 0
          ? Math.min(900, parsedRetryAfter)
          : undefined;
      const retryable =
        rateLimited || Boolean(payload?.error?.is_transient) || response.status >= 500;

      logger.error('meta.api.send_private_reply.failed', {
        instagramUserId: input.instagramUserId,
        recipientMode,
        dmType,
        httpStatus: response.status,
        errorCode: code,
        errorSubcode: payload?.error?.error_subcode ?? null,
        errorMessage: safeMessage,
        rateLimited,
        retryable,
        retryAfterSeconds: retryAfterSeconds ?? null,
        durationMs: Date.now() - startedAt,
      });

      throw new InstagramApiError(code, safeMessage, retryable, rateLimited, retryAfterSeconds);
    }

    const result = payload as InstagramMessageResponse;

    logger.info('meta.api.send_private_reply.succeeded', {
      instagramUserId: input.instagramUserId,
      recipientMode,
      dmType,
      messageId: result.message_id ?? null,
      hasRecipientId: Boolean(result.recipient_id),
      durationMs: Date.now() - startedAt,
    });

    return result;
  }

  async replyToComment(input: {
    commentId: string;
    message: string;
    accessToken: string;
  }): Promise<{ id: string | null }> {
    const startedAt = Date.now();
    const url = new URL(`https://graph.instagram.com/${this.graphApiVersion}/${input.commentId}/replies`);
    url.searchParams.set('message', input.message.trim().slice(0, 300));
    logger.info('meta.api.reply_to_comment.started', {
      commentId: input.commentId,
      replyLength: input.message.trim().length,
    });

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
      }
    });

    const rawText = await response.text();
    let payload: any = {};
    try {
      payload = rawText ? JSON.parse(rawText) : {};
    } catch (error) {
      payload = {};
    }

    if (!response.ok || payload?.error || payload?.error_message) {
      const numericCode = Number(payload?.error?.code ?? payload?.code);
      const code = !Number.isNaN(numericCode) ? numericCode : response.status;
      const safeMessage = sanitizeLogMessage(
        payload?.error?.message ??
        payload?.error_message ??
        `Instagram comment reply error (${response.status})`
      );
      const rateLimited =
        response.status === 429 ||
        (!Number.isNaN(numericCode) && META_RATE_LIMIT_CODES.has(numericCode));
      const retryable =
        rateLimited || Boolean(payload?.error?.is_transient) || response.status >= 500;
      logger.warn('meta.api.reply_to_comment.failed', {
        commentId: input.commentId,
        httpStatus: response.status,
        errorCode: code,
        errorSubcode: payload?.error?.error_subcode ?? null,
        errorMessage: safeMessage,
        rateLimited,
        durationMs: Date.now() - startedAt,
      });
      throw new InstagramApiError(code, safeMessage, retryable, rateLimited);
    }
    const replyId = payload?.id ? String(payload.id) : null;
    logger.info('meta.api.reply_to_comment.succeeded', {
      commentId: input.commentId,
      replyId,
      durationMs: Date.now() - startedAt,
    });
    return { id: replyId };
  }

  async checkUserFollowsBusiness(input: {
    igsid: string;
    accessToken: string;
  }): Promise<FollowCheckResult> {
    const startedAt = Date.now();
    const url = new URL(`https://graph.instagram.com/${this.graphApiVersion}/${input.igsid}`);
    url.searchParams.set('fields', 'id,is_user_follow_business');

    const response = await fetch(url, {
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
      },
    });

    const rawText = await response.text();
    let payload: any = {};
    try {
      payload = rawText ? JSON.parse(rawText) : {};
    } catch {
      payload = {};
    }

    if (!response.ok || typeof payload?.is_user_follow_business !== 'boolean') {
      logger.warn('meta.api.follow_check.unavailable', {
        igsid: input.igsid,
        httpStatus: response.status,
        errorCode: payload?.error?.code ?? null,
        errorMessage: sanitizeLogMessage(payload?.error?.message ?? 'Follow status unavailable'),
        durationMs: Date.now() - startedAt,
      });
      return { known: false, isFollowing: false };
    }

    logger.info('meta.api.follow_check.succeeded', {
      igsid: input.igsid,
      isFollowing: payload.is_user_follow_business,
      durationMs: Date.now() - startedAt,
    });

    return {
      known: true,
      isFollowing: payload.is_user_follow_business,
    };
  }

  async sendGatePrompt(input: SendGatePromptInput): Promise<InstagramMessageResponse> {
    const startedAt = Date.now();
    const recipientMode = input.recipientId ? 'recipient_id' : 'comment_id';
    const url = `https://graph.instagram.com/${this.graphApiVersion}/${input.instagramUserId}/messages`;

    const cleanText = input.message.trim();
    const title = cleanText.slice(0, 80) || 'Tap below to continue';
    const subtitle = cleanText.length > 80 ? cleanText.slice(80, 160).trim() : undefined;

    const buttons = input.buttons.slice(0, 3).map((btn) =>
      btn.type === 'web_url'
        ? {
            type: 'web_url',
            url: btn.url,
            title: btn.title.trim().slice(0, 20),
          }
        : {
            type: 'postback',
            title: btn.title.trim().slice(0, 20),
            payload: btn.payload,
          }
    );

    const element: Record<string, unknown> = {
      title,
      buttons,
      ...(subtitle ? { subtitle } : {}),
    };

    const recipient = input.recipientId
      ? { id: input.recipientId }
      : { comment_id: input.commentId };

    logger.info('meta.api.send_gate_prompt.started', {
      instagramUserId: input.instagramUserId,
      recipientMode,
      buttonCount: buttons.length,
    });

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        recipient,
        message: {
          attachment: {
            type: 'template',
            payload: {
              template_type: 'generic',
              elements: [element],
            },
          },
        },
      }),
    });

    const rawText = await response.text();
    let payload: any = {};
    try {
      payload = rawText ? JSON.parse(rawText) : {};
    } catch {
      payload = {};
    }

    if (!response.ok || payload?.error || payload?.error_message) {
      const numericCode = Number(payload?.error?.code ?? payload?.code);
      const code = !Number.isNaN(numericCode) ? numericCode : response.status;
      const safeMessage = sanitizeLogMessage(
        payload?.error?.message ??
          payload?.error_message ??
          `Instagram gate prompt error (${response.status})`
      );
      const rateLimited =
        response.status === 429 ||
        (!Number.isNaN(numericCode) && META_RATE_LIMIT_CODES.has(numericCode));
      const retryAfterHeader = response.headers.get('retry-after');
      const parsedRetryAfter = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
      const retryAfterSeconds =
        !Number.isNaN(parsedRetryAfter) && parsedRetryAfter > 0
          ? Math.min(900, parsedRetryAfter)
          : undefined;
      const retryable =
        rateLimited || Boolean(payload?.error?.is_transient) || response.status >= 500;

      logger.error('meta.api.send_gate_prompt.failed', {
        instagramUserId: input.instagramUserId,
        recipientMode,
        httpStatus: response.status,
        errorCode: code,
        errorSubcode: payload?.error?.error_subcode ?? null,
        errorMessage: safeMessage,
        rateLimited,
        retryable,
        durationMs: Date.now() - startedAt,
      });

      throw new InstagramApiError(code, safeMessage, retryable, rateLimited, retryAfterSeconds);
    }

    const result = payload as InstagramMessageResponse;

    logger.info('meta.api.send_gate_prompt.succeeded', {
      instagramUserId: input.instagramUserId,
      recipientMode,
      messageId: result.message_id ?? null,
      hasRecipientId: Boolean(result.recipient_id),
      durationMs: Date.now() - startedAt,
    });

    return result;
  }

}

function buildMessagePayload(input: SendPrivateReplyInput) {
  if (input.dmType === 'CAROUSEL' && input.cards && input.cards.length > 0) {
    const elements = input.cards.slice(0, 3).flatMap((card) => {
      const title = card.headline.trim() || input.message;
      const url = card.buttonUrl.trim();
      const label = card.buttonLabel.trim();
      if (!title || !url || !label) return [];
      const element: Record<string, unknown> = {
        title,
        buttons: [{ type: 'web_url', url, title: label }],
        default_action: { type: 'web_url', url },
      };
      if (card.description?.trim()) {
        element.subtitle = card.description.trim();
      }
      if (card.imageUrl?.trim()) {
        element.image_url = card.imageUrl.trim();
      }
      return [element];
    });
    if (elements.length > 0) {
      return {
        attachment: {
          type: 'template',
          payload: {
            template_type: 'generic',
            elements,
          },
        },
      };
    }
  }
  const buttons = (input.buttons ?? []).slice(0, 3).flatMap((button) => {
    const label = button.label.trim();
    const url = button.url.trim();
    return label && url ? [{ type: 'web_url', url, title: label }] : [];
  });
  if (input.dmType !== 'BUTTON' || buttons.length === 0) {
    return { text: input.message.trim().slice(0, 1000) };
  }
  const title = input.headline?.trim() || input.message.trim().slice(0, 80);
  const element: Record<string, unknown> = {
    title,
    buttons,
    default_action: { type: 'web_url', url: buttons[0]!.url },
  };
  const subtitle = input.description?.trim();
  if (subtitle) {
    element.subtitle = subtitle;
  }
  const imageUrl = input.imageUrl?.trim();
  if (imageUrl) {
    element.image_url = imageUrl;
  }
  return {
    attachment: {
      type: 'template',
      payload: {
        template_type: 'generic',
        elements: [element],
      },
    },
  };
}

export async function sendDirectMessage({
  instagramUserId = 'me',
  recipientId,
  message,
  accessToken,
}: SendDmParams) {
  const client = new MetaInstagramClient();
  return client.sendPrivateReply({
    instagramUserId,
    accessToken,
    commentId: recipientId,
    recipientId,
    message,
    dmType: 'MESSAGE',
  });
}

