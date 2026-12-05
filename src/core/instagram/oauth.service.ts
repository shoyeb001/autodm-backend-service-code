import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { getDb, schema } from '../../infra/database/client.js';
import { MetaInstagramClient } from '../../infra/instagram/graph-api.client.js';
import { TokenEncryptionService } from '../../shared/utils/token-encryption.js';
import { OAuthStateService } from './oauth-state.service.js';
import { AppError } from '../../shared/errors/app-error.js';

const META_SCOPES = [
  'instagram_business_basic',
  'instagram_business_manage_comments',
  'instagram_business_manage_messages',
];

export class OAuthService {
  private static getClient() {
    return new MetaInstagramClient(process.env.META_GRAPH_API_VERSION || 'v25.0');
  }

  private static getEncryptionService() {
    return new TokenEncryptionService(process.env.ENCRYPTION_KEY || '');
  }

  private static getRedirectUri() {
    const uri = process.env.META_OAUTH_REDIRECT_URI;
    if (!uri) {
      throw new AppError('META_OAUTH_REDIRECT_URI is not configured.', 500, 'CONFIG_MISSING');
    }
    return uri;
  }

  static buildConnectUrl(input: { userId: string; organizationId: string }): string {
    const appId = process.env.META_INSTAGRAM_APP_ID || process.env.META_APP_ID;
    if (!appId) {
      throw new AppError('META_INSTAGRAM_APP_ID is not configured.', 500, 'CONFIG_MISSING');
    }

    const stateService = new OAuthStateService();
    const state = stateService.sign({
      userId: input.userId,
      organizationId: input.organizationId,
      nonce: randomUUID(),
    });

    return this.getClient().buildAuthorizationUrl({
      appId,
      redirectUri: this.getRedirectUri(),
      state,
      scopes: META_SCOPES,
    });
  }

  static async completeConnection(input: { code: string; state: string }) {
    const stateService = new OAuthStateService();
    const verifiedState = stateService.verify(input.state);

    const appId = process.env.META_INSTAGRAM_APP_ID || process.env.META_APP_ID;
    const appSecret = process.env.META_INSTAGRAM_APP_SECRET || process.env.META_APP_SECRET;
    if (!appId || !appSecret) {
      throw new AppError('Instagram App ID and Secret are required.', 500, 'CONFIG_MISSING');
    }

    const client = this.getClient();
    const redirectUri = this.getRedirectUri();

    // 1. Exchange code -> short-lived token
    const shortToken = await client.exchangeCodeForShortLivedToken({
      appId,
      appSecret,
      redirectUri,
      code: input.code,
    });

    // 2. Exchange short-lived -> 60-day long-lived token
    const longToken = await client.exchangeForLongLivedToken({
      appSecret,
      shortLivedToken: shortToken.accessToken,
    });

    // 3. Fetch Instagram profile
    const profile = await client.getConnectedProfile(longToken.accessToken);

    // 4. Subscribe app to receive comment & DM webhooks for this account
    await client.subscribeAppToWebhooks({
      instagramUserId: profile.id,
      accessToken: longToken.accessToken,
    });

    // 5. Encrypt token and save into Supabase `instagram_accounts`
    const encryptedAccessToken = this.getEncryptionService().encrypt(longToken.accessToken);
    const tokenExpiresAt = longToken.expiresIn
      ? new Date(Date.now() + longToken.expiresIn * 1000)
      : null;

    const db = getDb();
    const [account] = await db
      .insert(schema.instagramAccounts)
      .values({
        organizationId: verifiedState.organizationId,
        instagramUserId: profile.id,
        username: profile.username,
        accountType: profile.accountType,
        connectionType: 'INSTAGRAM_LOGIN',
        encryptedAccessToken,
        tokenExpiresAt,
      })
      .onConflictDoUpdate({
        target: [schema.instagramAccounts.organizationId, schema.instagramAccounts.instagramUserId],
        set: {
          username: profile.username,
          accountType: profile.accountType,
          encryptedAccessToken,
          tokenExpiresAt,
        },
      })
      .returning({
        id: schema.instagramAccounts.id,
        organizationId: schema.instagramAccounts.organizationId,
        instagramUserId: schema.instagramAccounts.instagramUserId,
        username: schema.instagramAccounts.username,
        accountType: schema.instagramAccounts.accountType,
        connectionType: schema.instagramAccounts.connectionType,
        tokenExpiresAt: schema.instagramAccounts.tokenExpiresAt,
        createdAt: schema.instagramAccounts.createdAt,
      });

    return account;
  }

  static buildFrontendRedirect(status: 'connected' | 'error', reason?: string): string {
    const baseUrl = process.env.FRONTEND_URL || 'http://localhost:3000';
    const url = new URL(baseUrl);
    url.searchParams.set('instagram', status);
    if (reason) {
      url.searchParams.set('reason', reason);
    }
    return url.toString();
  }

  static async listConnectedAccounts(organizationId: string) {
    const db = getDb();
    return db
      .select({
        id: schema.instagramAccounts.id,
        organizationId: schema.instagramAccounts.organizationId,
        instagramUserId: schema.instagramAccounts.instagramUserId,
        username: schema.instagramAccounts.username,
        accountType: schema.instagramAccounts.accountType,
        connectionType: schema.instagramAccounts.connectionType,
        tokenExpiresAt: schema.instagramAccounts.tokenExpiresAt,
        createdAt: schema.instagramAccounts.createdAt,
      })
      .from(schema.instagramAccounts)
      .where(eq(schema.instagramAccounts.organizationId, organizationId));
  }

  static async disconnectAccount(organizationId: string, instagramAccountId: string) {
    const db = getDb();
    const deleted = await db
      .delete(schema.instagramAccounts)
      .where(
        and(
          eq(schema.instagramAccounts.organizationId, organizationId),
          eq(schema.instagramAccounts.id, instagramAccountId)
        )
      )
      .returning({ id: schema.instagramAccounts.id });

    if (deleted.length === 0) {
      throw new AppError('Instagram account not found in this organization.', 404, 'INSTAGRAM_ACCOUNT_NOT_FOUND');
    }
  }

  static async listAccountMedia(organizationId: string, instagramAccountId: string) {
    const { account, accessToken } = await this.getAccountWithToken(organizationId, instagramAccountId);
    const items = await this.getClient().listMedia({
      instagramUserId: account.instagramUserId,
      accessToken
    });

    return items.filter((item) => item.mediaProductType == 'FEED' || item.mediaProductType === 'REELS');
  }

  static async listAccountStories(organizationId: string, instagramAccountId: string) {
    const { account, accessToken } = await this.getAccountWithToken(organizationId, instagramAccountId);
    const items = await this.getClient().listStories({
      instagramUserId: account.instagramUserId,
      accessToken,
    });
    return items.filter((item) => item.mediaProductType === 'STORY');
  }

  private static async getAccountWithToken(organizationId: string, instagramAccountId: string) {
    const db = getDb();
    const account = await db.query.instagramAccounts.findFirst({
      where: and(
        eq(schema.instagramAccounts.organizationId, organizationId),
        eq(schema.instagramAccounts.id, instagramAccountId)
      )
    });

    if (!account) {
      throw new AppError('Instagram account not found in this organization', 404, 'INSTAGRAM_ACCOUNT_NOT_FOUND');
    }

    const accessToken = this.getEncryptionService().decrypt(account.encryptedAccessToken);
    return { account, accessToken };
  }


}