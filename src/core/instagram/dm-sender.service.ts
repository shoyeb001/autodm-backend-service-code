import { and, eq, sql } from 'drizzle-orm';
import { getDb, schema } from '../../infra/database/client.js';
import {
  InstagramApiError,
  MetaInstagramClient,
  type DmButton,
  type DmCarouselCard,
} from '../../infra/instagram/graph-api.client.js';
import { enqueueWebhookEvent } from '../../infra/sqs/queue.client.js';
import { logger, sanitizeLogMessage } from '../../shared/utils/logger.js';
import { TokenEncryptionService } from '../../shared/utils/token-encryption.js';

interface StoredTrigger {
  type: 'COMMENT_CONTAINS' | 'COMMENT_EXACT' | 'ALL_COMMENTS' | 'STORY_INTERACTION';
  keyword: string;
  keywords?: string[];
  excludeKeywords?: string[];
  mentionsOnly?: boolean;
  mediaId?: string;
  mediaProductType?: 'FEED' | 'REELS' | 'STORY';
  storyReplies?: boolean;
  storyReplyMode?: 'KEYWORDS' | 'ALL_REPLIES';
}

interface StoredAction {
  type?: 'SEND_DM';
  message: string;
  dmType?: 'BUTTON' | 'MESSAGE' | 'CAROUSEL';
  headline?: string;
  description?: string;
  buttons?: DmButton[];
  cards?: DmCarouselCard[];
  imageUrl?: string;
  delaySeconds?: number;
  replyToComment?: boolean;
  commentReplies?: string[];
}

interface CommentEventInput {
  field: 'comments' | 'live_comments' | 'messages';
  commentId: string;
  parentId?: string | null;
  webhookInstagramUserId?: string | null;
  commenterId: string | null;
  commenterUsername: string | null;
  text: string;
  mediaId: string | null;
  mediaProductType: string | null;
}

interface ProcessCommentMessage {
  type?: 'PROCESS_INSTAGRAM_COMMENT';
  webhookEventId?: string;
  eventId?: string;
  instagramAccountId?: string;
  organizationId?: string;
  event?: CommentEventInput;
  commentData?: Record<string, any>;
}

interface SendDmMessage {
  type: 'SEND_INSTAGRAM_DM';
  webhookEventId: string;
  instagramAccountId: string;
  organizationId: string;
  automationId: string;
  eventField?: 'comments' | 'live_comments' | 'messages';
  commentId: string;
  recipientId?: string;
  action: StoredAction;
}

export type WorkerQueueMessage = ProcessCommentMessage | SendDmMessage;

const MAX_DM_ATTEMPTS = 5;
const DEFAULT_PUBLIC_COMMENT_REPLY = 'Sent you a DM! Check your requests 📩';

function computeRateLimitBackoffSeconds(attemptCount: number, retryAfterSeconds?: number): number {
  if (retryAfterSeconds && retryAfterSeconds > 0) {
    const jitter = Math.floor(Math.random() * 5);
    return Math.min(900, retryAfterSeconds + jitter);
  }
  const baseSeconds = 10 * Math.pow(2, Math.max(0, attemptCount - 1));
  const jitter = Math.floor(Math.random() * 10);
  return Math.min(900, baseSeconds + jitter);
}

function pickPublicCommentReply(action: StoredAction): string {
  const candidates = (action.commentReplies ?? [])
    .map((reply) => reply.trim())
    .filter(Boolean);

  if (candidates.length === 0) {
    return DEFAULT_PUBLIC_COMMENT_REPLY;
  }

  return candidates[Math.floor(Math.random() * candidates.length)]!;
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase();
}

function evaluateAutomationMatch(
  input: CommentEventInput,
  trigger: StoredTrigger
): { matched: boolean; reason?: string } {
  if (trigger.mediaId && trigger.mediaId !== input.mediaId) {
    return { matched: false, reason: 'media_id_mismatch' };
  }

  if (trigger.type === 'STORY_INTERACTION') {
    if (input.field !== 'messages') {
      return { matched: false, reason: 'expected_story_message_field' };
    }
    if (input.mediaProductType !== 'STORY') {
      return { matched: false, reason: 'media_product_not_story' };
    }
    if (trigger.storyReplyMode === 'ALL_REPLIES') {
      return { matched: true };
    }
  } else if (input.field === 'messages') {
    return { matched: false, reason: 'comment_trigger_ignored_message_field' };
  }

  const normalizedComment = normalizeText(input.text);
  const excludeKeywords = (trigger.excludeKeywords ?? []).map(normalizeText);
  if (excludeKeywords.some((k) => k && normalizedComment.includes(k))) {
    return { matched: false, reason: 'excluded_keyword_present' };
  }

  if (trigger.mentionsOnly && !input.text.includes('@')) {
    return { matched: false, reason: 'missing_mention' };
  }

  if (trigger.type === 'ALL_COMMENTS') {
    return { matched: true };
  }

  const keywords = trigger.keywords?.length ? trigger.keywords : [trigger.keyword];
  const normalizedKeywords = keywords.map(normalizeText).filter(Boolean);

  if (trigger.type === 'COMMENT_EXACT') {
    const ok = normalizedKeywords.some((k) => normalizedComment === k);
    return ok ? { matched: true } : { matched: false, reason: 'exact_keyword_mismatch' };
  }

  const ok = normalizedKeywords.some((k) => normalizedComment.includes(k));
  return ok ? { matched: true } : { matched: false, reason: 'keyword_mismatch' };
}

function normalizeLegacyEvent(message: ProcessCommentMessage): CommentEventInput | null {
  if (message.event) return message.event;
  if (!message.commentData) return null;

  const raw = message.commentData;
  const commentId = typeof raw.id === 'string' ? raw.id : null;
  if (!commentId) return null;

  return {
    field: 'comments',
    commentId,
    parentId: typeof raw.parent_id === 'string' ? raw.parent_id : null,
    commenterId: typeof raw.from?.id === 'string' ? raw.from.id : null,
    commenterUsername: typeof raw.from?.username === 'string' ? raw.from.username : null,
    text: typeof raw.text === 'string' ? raw.text : '',
    mediaId: typeof raw.media?.id === 'string' ? raw.media.id : null,
    mediaProductType:
      typeof raw.media?.media_product_type === 'string' ? raw.media.media_product_type : null,
  };
}

export class DmSenderService {
  private static getClients() {
    const encryptionKey = process.env.ENCRYPTION_KEY;
    if (!encryptionKey) {
      throw new Error('ENCRYPTION_KEY environment variable is not defined');
    }
    return {
      encryption: new TokenEncryptionService(encryptionKey),
      instagramClient: new MetaInstagramClient(process.env.META_GRAPH_API_VERSION || 'v25.0'),
    };
  }

  static async handleQueueMessage(message: WorkerQueueMessage): Promise<void> {
    if (message.type === 'SEND_INSTAGRAM_DM') {
      logger.info('worker.message.route_dm_dispatch', {
        webhookEventId: message.webhookEventId,
        automationId: message.automationId,
        instagramAccountId: message.instagramAccountId,
      });
      await this.executeDmDispatch(message);
      return;
    }

    logger.info('worker.message.route_comment_eval', {
      webhookEventId: message.webhookEventId ?? message.eventId ?? null,
      instagramAccountId: message.instagramAccountId ?? null,
    });
    await this.processCommentEvent(message);
  }

  static async processCommentEvent(message: ProcessCommentMessage): Promise<void> {
    const webhookEventId = message.webhookEventId ?? message.eventId;
    const { instagramAccountId, organizationId } = message;
    const event = normalizeLegacyEvent(message);

    if (!webhookEventId || !instagramAccountId || !organizationId || !event) {
      logger.warn('worker.comment.malformed_message_skipped', {
        hasWebhookEventId: Boolean(webhookEventId),
        hasInstagramAccountId: Boolean(instagramAccountId),
        hasOrganizationId: Boolean(organizationId),
        hasEvent: Boolean(event),
      });
      return;
    }

    const db = getDb();

    // Infinite-loop guard: skip child replies posted by our own connected account
    if (event.field === 'comments' && event.parentId) {
      const ownAccount = await db.query.instagramAccounts.findFirst({
        where: and(
          eq(schema.instagramAccounts.id, instagramAccountId),
          eq(schema.instagramAccounts.organizationId, organizationId)
        ),
        columns: {
          instagramUserId: true,
          username: true,
        },
      });

      const isSelfById =
        Boolean(event.commenterId) &&
        (event.commenterId === ownAccount?.instagramUserId ||
          event.commenterId === event.webhookInstagramUserId);

      const isSelfByUsername =
        Boolean(event.commenterUsername) &&
        Boolean(ownAccount?.username) &&
        event.commenterUsername!.toLowerCase() === ownAccount!.username.toLowerCase();

      if (isSelfById || isSelfByUsername) {
        logger.info('worker.comment.self_reply_skipped', {
          webhookEventId,
          instagramAccountId,
          commentId: event.commentId,
          parentId: event.parentId,
        });
        return;
      }
    }

    const activeAutomations = await db.query.automations.findMany({
      where: and(
        eq(schema.automations.instagramAccountId, instagramAccountId),
        eq(schema.automations.organizationId, organizationId),
        eq(schema.automations.status, 'ACTIVE')
      ),
    });

    logger.info('worker.comment.automations_loaded', {
      webhookEventId,
      instagramAccountId,
      organizationId,
      field: event.field,
      commentId: event.commentId,
      mediaId: event.mediaId,
      mediaProductType: event.mediaProductType,
      textLength: event.text.length,
      activeCount: activeAutomations.length,
    });

    let matchedCount = 0;

    for (const auto of activeAutomations) {
      const trigger = auto.trigger as StoredTrigger;
      const action = auto.action as StoredAction;

      const matchResult = evaluateAutomationMatch(event, trigger);
      if (!matchResult.matched) {
        logger.info('worker.automation.not_matched', {
          webhookEventId,
          automationId: auto.id,
          triggerType: trigger.type,
          reason: matchResult.reason,
        });
        continue;
      }

      matchedCount += 1;

      const executionState = await this.claimExecution({
        organizationId,
        automationId: auto.id,
        sourceEventId: webhookEventId,
      });

      if (!executionState.shouldExecute) {
        logger.info('worker.execution.already_handled', {
          webhookEventId,
          automationId: auto.id,
          executionId: executionState.executionId,
          status: executionState.status,
        });
        continue;
      }

      logger.info('worker.automation.matched', {
        webhookEventId,
        automationId: auto.id,
        triggerType: trigger.type,
        executionId: executionState.executionId,
        dmType: action.dmType || 'MESSAGE',
        replyToComment: Boolean(action.replyToComment),
      });

      const isLiveComment = event.field === 'live_comments';
      const configuredDelay = action.delaySeconds ?? 0;
      const effectiveDelay = isLiveComment ? 0 : configuredDelay;

      if (isLiveComment && configuredDelay > 0) {
        logger.warn('worker.live_comment.delay_overridden', {
          webhookEventId,
          automationId: auto.id,
          configuredDelay,
        });
      }

      if (effectiveDelay > 0) {
        if (effectiveDelay > 900) {
          logger.warn('worker.dm.delay_clamped', {
            webhookEventId,
            automationId: auto.id,
            configuredDelay,
            clampedDelay: 900,
          });
        }

        await db
          .update(schema.automationExecutions)
          .set({ status: 'PENDING' })
          .where(eq(schema.automationExecutions.id, executionState.executionId));

        await enqueueWebhookEvent(
          {
            type: 'SEND_INSTAGRAM_DM',
            webhookEventId,
            instagramAccountId,
            organizationId,
            automationId: auto.id,
            eventField: event.field,
            commentId: event.commentId,
            ...(event.field === 'messages' && event.commenterId
              ? { recipientId: event.commenterId }
              : {}),
            action,
          },
          `${webhookEventId}:${auto.id}:dm`,
          effectiveDelay
        );

        logger.info('worker.dm.delayed_scheduled', {
          webhookEventId,
          automationId: auto.id,
          executionId: executionState.executionId,
          delaySeconds: Math.min(effectiveDelay, 900),
        });
        continue;
      }

      await this.executeDmDispatch({
        type: 'SEND_INSTAGRAM_DM',
        webhookEventId,
        instagramAccountId,
        organizationId,
        automationId: auto.id,
        eventField: event.field,
        commentId: event.commentId,
        ...(event.field === 'messages' && event.commenterId
          ? { recipientId: event.commenterId }
          : {}),
        action,
      });
    }

    logger.info('worker.comment.evaluation_completed', {
      webhookEventId,
      evaluatedCount: activeAutomations.length,
      matchedCount,
    });
  }

  private static async claimExecution(input: {
    organizationId: string;
    automationId: string;
    sourceEventId: string;
  }): Promise<{ shouldExecute: boolean; executionId: string; status: string }> {
    const db = getDb();

    const [inserted] = await db
      .insert(schema.automationExecutions)
      .values({
        organizationId: input.organizationId,
        automationId: input.automationId,
        sourceEventId: input.sourceEventId,
        status: 'PROCESSING',
        startedAt: new Date(),
        attemptCount: 1,
      })
      .onConflictDoNothing()
      .returning();

    if (inserted) {
      return { shouldExecute: true, executionId: inserted.id, status: inserted.status };
    }

    const existing = await db.query.automationExecutions.findFirst({
      where: and(
        eq(schema.automationExecutions.automationId, input.automationId),
        eq(schema.automationExecutions.sourceEventId, input.sourceEventId)
      ),
    });

    if (!existing) {
      throw new Error('Failed to load existing automation execution record');
    }

    if (existing.status === 'SUCCESS' || existing.status === 'SKIPPED') {
      return { shouldExecute: false, executionId: existing.id, status: existing.status };
    }

    const [updated] = await db
      .update(schema.automationExecutions)
      .set({
        status: 'PROCESSING',
        startedAt: new Date(),
        attemptCount: sql`${schema.automationExecutions.attemptCount} + 1`,
      })
      .where(eq(schema.automationExecutions.id, existing.id))
      .returning();

    return {
      shouldExecute: true,
      executionId: updated?.id ?? existing.id,
      status: 'PROCESSING',
    };
  }

  private static async executeDmDispatch(job: SendDmMessage): Promise<void> {
    const startedAt = Date.now();
    const db = getDb();

    let execution = await db.query.automationExecutions.findFirst({
      where: and(
        eq(schema.automationExecutions.automationId, job.automationId),
        eq(schema.automationExecutions.sourceEventId, job.webhookEventId)
      ),
    });

    if (execution?.status === 'SUCCESS' || execution?.status === 'SKIPPED') {
      logger.info('worker.dm.already_completed', {
        webhookEventId: job.webhookEventId,
        automationId: job.automationId,
        executionId: execution.id,
        status: execution.status,
      });
      return;
    }

    if (execution && execution.status !== 'PROCESSING') {
      const shouldIncrement = execution.status === 'RETRYING' || execution.status === 'FAILED';
      const [updated] = await db
        .update(schema.automationExecutions)
        .set({
          status: 'PROCESSING',
          startedAt: execution.startedAt ?? new Date(),
          ...(shouldIncrement
            ? { attemptCount: sql`${schema.automationExecutions.attemptCount} + 1` }
            : {}),
        })
        .where(eq(schema.automationExecutions.id, execution.id))
        .returning();
      if (updated) execution = updated;
    }

    const attemptCount = execution?.attemptCount ?? 1;

    logger.info('worker.dm.dispatch_started', {
      webhookEventId: job.webhookEventId,
      automationId: job.automationId,
      executionId: execution?.id ?? null,
      instagramAccountId: job.instagramAccountId,
      attemptCount,
      dmType: job.action.dmType || 'MESSAGE',
      recipientMode: job.recipientId ? 'recipient_id' : 'comment_id',
    });

    try {
      const igAccount = await db.query.instagramAccounts.findFirst({
        where: and(
          eq(schema.instagramAccounts.id, job.instagramAccountId),
          eq(schema.instagramAccounts.organizationId, job.organizationId)
        ),
      });

      if (!igAccount) {
        throw new Error('Connected Instagram account for automation was not found.');
      }

      const { encryption, instagramClient } = this.getClients();
      const accessToken = encryption.decrypt(igAccount.encryptedAccessToken);

      const reply = await instagramClient.sendPrivateReply({
        instagramUserId: igAccount.instagramUserId,
        accessToken,
        commentId: job.commentId,
        ...(job.recipientId ? { recipientId: job.recipientId } : {}),
        message: job.action.message,
        ...(job.action.dmType ? { dmType: job.action.dmType } : {}),
        ...(job.action.headline ? { headline: job.action.headline } : {}),
        ...(job.action.description ? { description: job.action.description } : {}),
        ...(job.action.buttons ? { buttons: job.action.buttons } : {}),
        ...(job.action.imageUrl ? { imageUrl: job.action.imageUrl } : {}),
        ...(job.action.cards ? { cards: job.action.cards } : {}),
      });

      if (execution) {
        await db
          .update(schema.automationExecutions)
          .set({
            status: 'SUCCESS',
            completedAt: new Date(),
            errorCode: null,
            errorMessage: null,
          })
          .where(eq(schema.automationExecutions.id, execution.id));
      }

      logger.info('worker.dm.dispatch_succeeded', {
        webhookEventId: job.webhookEventId,
        automationId: job.automationId,
        executionId: execution?.id ?? null,
        attemptCount,
        messageId: reply.message_id ?? null,
        hasRecipientId: Boolean(reply.recipient_id),
        durationMs: Date.now() - startedAt,
      });

      // Public comment auto-reply runs after DM succeeds (standard feed/reel comments only)
      const isStandardComment = !job.eventField || job.eventField === 'comments';
      if (job.action.replyToComment && isStandardComment && !job.recipientId) {
        try {
          const replyText = pickPublicCommentReply(job.action);
          const commentReplyResult = await instagramClient.replyToComment({
            commentId: job.commentId,
            message: replyText,
            accessToken,
          });

          logger.info('worker.comment_reply.succeeded', {
            webhookEventId: job.webhookEventId,
            automationId: job.automationId,
            commentId: job.commentId,
            replyId: commentReplyResult.id,
          });
        } catch (replyErr) {
          // Do not throw: DM already delivered, so retrying would send a duplicate DM
          logger.warn('worker.comment_reply.failed', {
            webhookEventId: job.webhookEventId,
            automationId: job.automationId,
            commentId: job.commentId,
            errorCode: replyErr instanceof InstagramApiError ? String(replyErr.code) : 'UNKNOWN_ERROR',
            errorMessage: sanitizeLogMessage(replyErr),
          });
        }
      }
    } catch (err: any) {
      const isApiError = err instanceof InstagramApiError;
      const retryable = isApiError ? err.retryable : false;
      const rateLimited = isApiError ? err.rateLimited : false;
      const hasAttemptsRemaining = attemptCount < MAX_DM_ATTEMPTS;

      const errorCode = isApiError ? String(err.code) : err?.name || 'UNKNOWN_ERROR';
      const errorMessage = sanitizeLogMessage(err);

      if (rateLimited && hasAttemptsRemaining) {
        const delaySeconds = computeRateLimitBackoffSeconds(attemptCount, err.retryAfterSeconds);

        if (execution) {
          await db
            .update(schema.automationExecutions)
            .set({
              status: 'RETRYING',
              completedAt: null,
              errorCode,
              errorMessage,
            })
            .where(eq(schema.automationExecutions.id, execution.id));
        }

        await enqueueWebhookEvent(
          job as unknown as Record<string, unknown>,
          `${job.webhookEventId}:${job.automationId}:retry:${attemptCount}`,
          delaySeconds
        );

        logger.warn('worker.dm.rate_limit_retry_scheduled', {
          webhookEventId: job.webhookEventId,
          automationId: job.automationId,
          executionId: execution?.id ?? null,
          attemptCount,
          delaySeconds,
          errorCode,
          durationMs: Date.now() - startedAt,
        });
        return;
      }

      const willRetryViaSqs = retryable && !rateLimited && hasAttemptsRemaining;

      logger.error('worker.dm.dispatch_failed', {
        webhookEventId: job.webhookEventId,
        automationId: job.automationId,
        executionId: execution?.id ?? null,
        attemptCount,
        rateLimited,
        willRetryViaSqs,
        errorCode,
        errorMessage,
        durationMs: Date.now() - startedAt,
      });

      if (execution) {
        await db
          .update(schema.automationExecutions)
          .set({
            status: willRetryViaSqs ? 'RETRYING' : 'FAILED',
            completedAt: willRetryViaSqs ? null : new Date(),
            errorCode,
            errorMessage,
          })
          .where(eq(schema.automationExecutions.id, execution.id));
      }

      if (willRetryViaSqs) {
        throw err;
      }
    }
  }
}