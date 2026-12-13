import { createHmac, timingSafeEqual } from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import { getDb, schema } from '../../infra/database/client.js';
import { MetaInstagramClient } from '../../infra/instagram/graph-api.client.js';
import { enqueueWebhookEvent } from '../../infra/sqs/queue.client.js';
import { logger, sanitizeLogMessage } from '../../shared/utils/logger.js';
import { TokenEncryptionService } from '../../shared/utils/token-encryption.js';

export interface ParsedWebhookEvent {
  field: 'comments' | 'live_comments' | 'messages' | 'postbacks';
  instagramUserId: string;
  commentId: string; // For messages/postbacks, this is mid
  parentId: string | null;
  postbackPayload: string | null;
  text: string;
  commenterId: string | null;
  commenterUsername: string | null;
  mediaId: string | null;
  mediaProductType: string | null;
  occurredAt: Date | null;
  rawValue: unknown;
}

const SIGNATURE_PREFIX = 'sha256=';
export const FOLLOW_GATE_PAYLOAD_PREFIX = 'AUTODM_GATE:';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseCommentValue(
  field: string,
  value: unknown,
  entry: Record<string, unknown>
): ParsedWebhookEvent | null {
  if (field !== 'comments' && field !== 'live_comments') return null;
  if (!isRecord(value)) return null;

  const commentId = stringValue(value.id);
  const text = stringValue(value.text);
  const instagramUserId = stringValue(value.recipient_id) ?? stringValue(entry.id);

  if (!commentId || !text || !instagramUserId) {
    logger.warn('webhook.parse.comment_incomplete', {
      field,
      hasCommentId: Boolean(commentId),
      hasText: Boolean(text),
      hasInstagramUserId: Boolean(instagramUserId),
    });
    return null;
  }

  const from = isRecord(value.from) ? value.from : undefined;
  const media = isRecord(value.media) ? value.media : undefined;
  const entryTime = typeof entry.time === 'number' ? new Date(entry.time * 1000) : null;

  return {
    field,
    instagramUserId,
    commentId,
    parentId: stringValue(value.parent_id),
    postbackPayload: null,
    text,
    commenterId: stringValue(value.sender_id) ?? stringValue(from?.id),
    commenterUsername: stringValue(from?.username),
    mediaId: stringValue(media?.id),
    mediaProductType: stringValue(media?.media_product_type),
    occurredAt: entryTime && !Number.isNaN(entryTime.getTime()) ? entryTime : null,
    rawValue: value,
  };
}

function parseMessageValue(
  messaging: Record<string, unknown>,
  entry: Record<string, unknown>
): ParsedWebhookEvent | null {
  const recipient = isRecord(messaging.recipient) ? messaging.recipient : null;
  const instagramUserId = stringValue(recipient?.id) ?? stringValue(entry.id);
  if (!instagramUserId) return null;

  const sender = isRecord(messaging.sender) ? messaging.sender : null;
  const commenterId = stringValue(sender?.id);
  const timestamp = typeof messaging.timestamp === 'number' ? new Date(messaging.timestamp) : null;
  const occurredAt = timestamp && !Number.isNaN(timestamp.getTime()) ? timestamp : null;

  // 1) Handle messaging_postbacks button clicks (e.g. "I'm following")
  const postback = isRecord(messaging.postback) ? messaging.postback : null;
  if (postback) {
    const postbackPayload = stringValue(postback.payload);
    if (!postbackPayload) return null;

    const mid =
      stringValue(postback.mid) ??
      `postback:${commenterId ?? 'unknown'}:${typeof messaging.timestamp === 'number' ? messaging.timestamp : Date.now()}`;

    return {
      field: 'postbacks',
      instagramUserId,
      commentId: mid,
      parentId: null,
      postbackPayload,
      text: stringValue(postback.title) ?? '',
      commenterId,
      commenterUsername: null,
      mediaId: null,
      mediaProductType: null,
      occurredAt,
      rawValue: messaging,
    };
  }

  // 2) Handle standard messages / story replies / quick replies
  const message = isRecord(messaging.message) ? messaging.message : null;
  if (!message) return null;

  if (message.is_echo === true) {
    logger.info('webhook.parse.message_echo_skipped', { entryId: stringValue(entry.id) });
    return null;
  }

  const commentId = stringValue(message.mid);
  if (!commentId) return null;

  const quickReplyPayload = isRecord(message.quick_reply)
    ? stringValue(message.quick_reply.payload)
    : null;

  let mediaId: string | null = null;
  let isStoryInteraction = false;

  if (isRecord(message.reply_to) && isRecord(message.reply_to.story)) {
    mediaId = stringValue(message.reply_to.story.id);
    isStoryInteraction = true;
  } else if (isRecord(message.story_mention)) {
    mediaId = stringValue(message.story_mention.id);
    isStoryInteraction = true;
  } else if (Array.isArray(message.attachments)) {
    for (const att of message.attachments) {
      if (!isRecord(att)) continue;
      if (att.type === 'story_mention') {
        isStoryInteraction = true;
        if (isRecord(att.payload)) {
          mediaId = stringValue(att.payload.story_id) ?? stringValue(att.payload.id) ?? mediaId;
        }
      }
    }
  }

  const text = stringValue(message.text) ?? '';

  return {
    field: quickReplyPayload?.startsWith(FOLLOW_GATE_PAYLOAD_PREFIX) ? 'postbacks' : 'messages',
    instagramUserId,
    commentId,
    parentId: null,
    postbackPayload: quickReplyPayload,
    text,
    commenterId,
    commenterUsername: null,
    mediaId,
    mediaProductType: isStoryInteraction || mediaId ? 'STORY' : null,
    occurredAt,
    rawValue: messaging,
  };
}

function parseEntry(entry: unknown): ParsedWebhookEvent[] {
  if (!isRecord(entry)) return [];

  const events: ParsedWebhookEvent[] = [];

  if (typeof entry.field === 'string') {
    const ev = parseCommentValue(entry.field, entry.value, entry);
    if (ev) events.push(ev);
  }

  if (Array.isArray(entry.changes)) {
    for (const change of entry.changes) {
      if (!isRecord(change) || typeof change.field !== 'string') continue;
      const ev = parseCommentValue(change.field, change.value, entry);
      if (ev) events.push(ev);
    }
  }

  if (Array.isArray(entry.messaging)) {
    for (const msg of entry.messaging) {
      if (!isRecord(msg)) continue;
      const ev = parseMessageValue(msg, entry);
      if (ev) events.push(ev);
    }
  }

  return events;
}

export function parseInstagramWebhookEvents(payload: unknown): ParsedWebhookEvent[] {
  if (!isRecord(payload) || payload.object !== 'instagram' || !Array.isArray(payload.entry)) {
    logger.warn('webhook.parse.ignored_payload_shape', {
      isRecord: isRecord(payload),
      objectType: isRecord(payload) ? payload.object : null,
      hasEntries: isRecord(payload) && Array.isArray(payload.entry),
    });
    return [];
  }
  return payload.entry.flatMap((entry) => parseEntry(entry));
}

export class WebhookService {
  static verifySignature(rawBody: string, signatureHeader?: string): boolean {
    const secrets = [
      process.env.META_WEBHOOK_APP_SECRET,
      process.env.META_INSTAGRAM_APP_SECRET,
      process.env.META_APP_SECRET,
    ]
      .map((s) => s?.trim())
      .filter((s): s is string => Boolean(s));

    if (secrets.length === 0) {
      const isProd = process.env.NODE_ENV === 'production' || process.env.STAGE === 'prod';
      if (isProd) {
        logger.error('webhook.signature.no_secret_configured');
        return false;
      }
      logger.warn('webhook.signature.bypassed_non_prod');
      return true;
    }

    if (!signatureHeader || !signatureHeader.startsWith(SIGNATURE_PREFIX)) {
      logger.warn('webhook.signature.missing_or_bad_prefix', {
        hasHeader: Boolean(signatureHeader),
      });
      return false;
    }

    const providedHex = signatureHeader.slice(SIGNATURE_PREFIX.length);
    if (!/^[a-f\d]{64}$/i.test(providedHex)) {
      logger.warn('webhook.signature.invalid_hex_format');
      return false;
    }

    const provided = Buffer.from(providedHex, 'hex');
    const rawBuffer = Buffer.from(rawBody, 'utf8');

    const matched = secrets.some((secret) => {
      const expected = createHmac('sha256', secret).update(rawBuffer).digest();
      return provided.length === expected.length && timingSafeEqual(provided, expected);
    });

    if (!matched) {
      logger.warn('webhook.signature.hmac_mismatch', { configuredSecretCount: secrets.length });
    }

    return matched;
  }

  private static extractGateSessionId(event: ParsedWebhookEvent): string | null {
    if (!event.postbackPayload?.startsWith(FOLLOW_GATE_PAYLOAD_PREFIX)) return null;
    const id = event.postbackPayload.slice(FOLLOW_GATE_PAYLOAD_PREFIX.length).trim();
    return id.length > 0 ? id : null;
  }

  private static async resolveInstagramAccounts(event: ParsedWebhookEvent, providerEventId: string) {
    const db = getDb();

    // Direct lookup via dm_gate_sessions for postback callbacks (1-query exact resolution)
    const gateSessionId = this.extractGateSessionId(event);
    if (gateSessionId) {
      const gateSession = await db.query.dmGateSessions.findFirst({
        where: eq(schema.dmGateSessions.id, gateSessionId),
      });
      if (gateSession) {
        const account = await db.query.instagramAccounts.findFirst({
          where: eq(schema.instagramAccounts.id, gateSession.instagramAccountId),
        });
        if (account) {
          logger.info('webhook.account.resolved', {
            providerEventId,
            strategy: 'gate_session',
            matchedCount: 1,
            accountIds: [account.id],
          });
          return [account];
        }
      }
    }

    const directAccounts = await db.query.instagramAccounts.findMany({
      where: (fields, { eq: eqField }) => eqField(fields.instagramUserId, event.instagramUserId),
      orderBy: (fields) => [desc(fields.createdAt)],
    });

    if (directAccounts.length > 0) {
      logger.info('webhook.account.resolved', {
        providerEventId,
        strategy: 'direct',
        matchedCount: directAccounts.length,
        accountIds: directAccounts.map((a) => a.id),
      });
      return directAccounts;
    }

    if (!event.mediaId) {
      logger.warn('webhook.account.not_found_no_media_fallback', {
        providerEventId,
        instagramUserId: event.instagramUserId,
        field: event.field,
      });
      return [];
    }

    const encryptionKey = process.env.ENCRYPTION_KEY;
    if (!encryptionKey) {
      logger.error('webhook.account.missing_encryption_key_for_fallback', { providerEventId });
      return [];
    }

    const encryption = new TokenEncryptionService(encryptionKey);
    const metaClient = new MetaInstagramClient(process.env.META_GRAPH_API_VERSION || 'v25.0');
    const candidates = await db.query.instagramAccounts.findMany({
      orderBy: (fields) => [desc(fields.createdAt)],
    });

    logger.info('webhook.account.fallback_lookup_started', {
      providerEventId,
      mediaId: event.mediaId,
      mediaProductType: event.mediaProductType,
      candidateCount: candidates.length,
    });

    for (const candidate of candidates) {
      try {
        const accessToken = encryption.decrypt(candidate.encryptedAccessToken);

        const owner = await metaClient.getMediaOwner({ mediaId: event.mediaId, accessToken });
        if (owner?.id === candidate.instagramUserId) {
          const allMatching = candidates.filter((c) => c.instagramUserId === owner.id);
          logger.info('webhook.account.resolved', {
            providerEventId,
            strategy: 'media_owner',
            matchedCount: allMatching.length,
            accountIds: allMatching.map((a) => a.id),
          });
          return allMatching;
        }

        if (event.mediaProductType === 'STORY') {
          const stories = await metaClient.listStories({
            instagramUserId: candidate.instagramUserId,
            accessToken,
            limit: 50,
          });
          if (stories.some((story) => story.id === event.mediaId)) {
            const allMatching = candidates.filter(
              (c) => c.instagramUserId === candidate.instagramUserId
            );
            logger.info('webhook.account.resolved', {
              providerEventId,
              strategy: 'story_list_match',
              matchedCount: allMatching.length,
              accountIds: allMatching.map((a) => a.id),
            });
            return allMatching;
          }
        }
      } catch {
        // Ignore token/permission mismatches for non-owning accounts
      }
    }

    logger.warn('webhook.account.not_found_after_fallback', {
      providerEventId,
      instagramUserId: event.instagramUserId,
      mediaId: event.mediaId,
      mediaProductType: event.mediaProductType,
    });
    return [];
  }

  static async ingestWebhook(payload: unknown) {
    const db = getDb();
    const events = parseInstagramWebhookEvents(payload);

    let storedEvents = 0;
    let duplicateEvents = 0;
    let queuedEvents = 0;
    let unknownAccounts = 0;
    let failedEvents = 0;

    logger.info('webhook.ingest.events_parsed', { count: events.length });

    for (const event of events) {
      const providerEventId = `instagram:${event.field}:${event.instagramUserId}:${event.commentId}`;

      logger.info('webhook.event.processing_started', {
        providerEventId,
        field: event.field,
        instagramUserId: event.instagramUserId,
        commentId: event.commentId,
        parentId: event.parentId,
        mediaId: event.mediaId,
        mediaProductType: event.mediaProductType,
        hasPostback: Boolean(event.postbackPayload),
        textLength: event.text.length,
      });

      try {
        const accounts = await this.resolveInstagramAccounts(event, providerEventId);
        const primaryOrgId = accounts[0]?.organizationId ?? null;

        const [eventRecord] = await db
          .insert(schema.webhookEvents)
          .values({
            provider: 'instagram',
            providerEventId,
            organizationId: primaryOrgId,
            payload: {
              ...event,
              occurredAt: event.occurredAt?.toISOString() ?? null,
            },
          })
          .onConflictDoNothing()
          .returning();

        if (!eventRecord) {
          duplicateEvents += 1;
          logger.info('webhook.event.duplicate_dropped', { providerEventId });
          continue;
        }

        storedEvents += 1;
        logger.info('webhook.event.stored', {
          webhookEventId: eventRecord.id,
          providerEventId,
        });

        if (accounts.length === 0) {
          unknownAccounts += 1;
          logger.warn('webhook.event.unknown_account', {
            webhookEventId: eventRecord.id,
            providerEventId,
            instagramUserId: event.instagramUserId,
          });
          continue;
        }

        const gateSessionId = this.extractGateSessionId(event);

        for (const account of accounts) {
          if (gateSessionId) {
            await enqueueWebhookEvent(
              {
                type: 'VERIFY_FOLLOW_GATE',
                webhookEventId: eventRecord.id,
                instagramAccountId: account.id,
                organizationId: account.organizationId,
                gateSessionId,
                senderIgsid: event.commenterId,
              },
              `${eventRecord.id}:${gateSessionId}`
            );
          } else {
            await enqueueWebhookEvent(
              {
                type: 'PROCESS_INSTAGRAM_COMMENT',
                webhookEventId: eventRecord.id,
                instagramAccountId: account.id,
                organizationId: account.organizationId,
                event: {
                  field: event.field,
                  commentId: event.commentId,
                  parentId: event.parentId,
                  webhookInstagramUserId: event.instagramUserId,
                  commenterId: event.commenterId,
                  commenterUsername: event.commenterUsername,
                  text: event.text,
                  mediaId: event.mediaId,
                  mediaProductType: event.mediaProductType,
                },
              },
              `${eventRecord.id}:${account.id}`
            );
          }

          queuedEvents += 1;
          logger.info('webhook.event.queued_for_worker', {
            webhookEventId: eventRecord.id,
            providerEventId,
            instagramAccountId: account.id,
            organizationId: account.organizationId,
            jobType: gateSessionId ? 'VERIFY_FOLLOW_GATE' : 'PROCESS_INSTAGRAM_COMMENT',
          });
        }
      } catch (err) {
        failedEvents += 1;
        logger.error('webhook.event.ingest_failed', {
          providerEventId,
          errorName: err instanceof Error ? err.name : 'UnknownError',
          errorMessage: sanitizeLogMessage(err),
        });
      }
    }

    return {
      receivedEvents: events.length,
      storedEvents,
      duplicateEvents,
      queuedEvents,
      unknownAccounts,
      failedEvents,
    };
  }
}
