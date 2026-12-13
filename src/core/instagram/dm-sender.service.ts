import { and, eq, sql } from 'drizzle-orm';
import { getDb, schema } from '../../infra/database/client.js';
import {
  InstagramApiError,
  MetaInstagramClient,
  type DmButton,
  type DmCarouselCard,
  type GatePromptButton,
} from '../../infra/instagram/graph-api.client.js';
import { enqueueWebhookEvent } from '../../infra/sqs/queue.client.js';
import { logger, sanitizeLogMessage } from '../../shared/utils/logger.js';
import { TokenEncryptionService } from '../../shared/utils/token-encryption.js';
import { FOLLOW_GATE_PAYLOAD_PREFIX } from '../webhooks/webhook.service.js';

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

interface StoredFollowGate {
  enabled?: boolean;
  requireFollow?: boolean;
  message?: string;
  profileButtonLabel?: string;
  confirmButtonLabel?: string;
  notFollowingMessage?: string;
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
  followGate?: StoredFollowGate;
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

interface VerifyFollowGateMessage {
  type: 'VERIFY_FOLLOW_GATE';
  webhookEventId: string;
  instagramAccountId: string;
  organizationId: string;
  gateSessionId: string;
  senderIgsid?: string | null;
}

export type WorkerQueueMessage = ProcessCommentMessage | SendDmMessage | VerifyFollowGateMessage;

const MAX_DM_ATTEMPTS = 5;
const MAX_FOLLOW_CHECK_RETRIES = 5;
const GATE_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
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

function buildGateButtons(input: {
  gateSessionId: string;
  username: string;
  followGate?: StoredFollowGate;
}): GatePromptButton[] {
  const requireFollow = input.followGate?.requireFollow ?? true;
  const confirmTitle = (
    input.followGate?.confirmButtonLabel || (requireFollow ? "I'm following ✅" : 'Send me the link')
  )
    .trim()
    .slice(0, 20);

  const buttons: GatePromptButton[] = [];

  if (requireFollow && input.username) {
    const profileTitle = (input.followGate?.profileButtonLabel || 'Visit Profile')
      .trim()
      .slice(0, 20);
    buttons.push({
      type: 'web_url',
      url: `https://instagram.com/${input.username}`,
      title: profileTitle,
    });
  }

  buttons.push({
    type: 'postback',
    title: confirmTitle,
    payload: `${FOLLOW_GATE_PAYLOAD_PREFIX}${input.gateSessionId}`,
  });

  return buttons;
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
    if (message.type === 'VERIFY_FOLLOW_GATE') {
      logger.info('worker.message.route_follow_gate', {
        webhookEventId: message.webhookEventId,
        gateSessionId: message.gateSessionId,
        instagramAccountId: message.instagramAccountId,
      });
      await this.verifyAndUnlockFollowGate(message);
      return;
    }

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
        followGateEnabled: Boolean(action.followGate?.enabled),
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

  private static async sendCommentPublicReplyIfConfigured(input: {
    job: SendDmMessage;
    accessToken: string;
    instagramClient: MetaInstagramClient;
  }): Promise<void> {
    const isStandardComment = !input.job.eventField || input.job.eventField === 'comments';
    if (!input.job.action.replyToComment || !isStandardComment || input.job.recipientId) {
      return;
    }

    try {
      const replyText = pickPublicCommentReply(input.job.action);
      const result = await input.instagramClient.replyToComment({
        commentId: input.job.commentId,
        message: replyText,
        accessToken: input.accessToken,
      });

      logger.info('worker.comment_reply.succeeded', {
        webhookEventId: input.job.webhookEventId,
        automationId: input.job.automationId,
        commentId: input.job.commentId,
        replyId: result.id,
      });
    } catch (replyErr) {
      logger.warn('worker.comment_reply.failed', {
        webhookEventId: input.job.webhookEventId,
        automationId: input.job.automationId,
        commentId: input.job.commentId,
        errorCode: replyErr instanceof InstagramApiError ? String(replyErr.code) : 'UNKNOWN_ERROR',
        errorMessage: sanitizeLogMessage(replyErr),
      });
    }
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
      followGateEnabled: Boolean(job.action.followGate?.enabled),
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

      const gateConfig = job.action.followGate;
      let shouldSendGate = Boolean(gateConfig?.enabled);

      // Story replies / DM triggers already have an IGSID with messaging consent:
      // skip the gate immediately if the user is already following.
      if (shouldSendGate && gateConfig?.requireFollow !== false && job.recipientId) {
        const followCheck = await instagramClient.checkUserFollowsBusiness({
          igsid: job.recipientId,
          accessToken,
        });
        if (followCheck.known && followCheck.isFollowing) {
          shouldSendGate = false;
          logger.info('worker.follow_gate.bypassed_existing_follower', {
            webhookEventId: job.webhookEventId,
            automationId: job.automationId,
            executionId: execution?.id ?? null,
          });
        }
      }

      if (shouldSendGate && execution) {
        const expiresAt = new Date(Date.now() + GATE_SESSION_TTL_MS);

        const [gateSession] = await db
          .insert(schema.dmGateSessions)
          .values({
            organizationId: job.organizationId,
            instagramAccountId: job.instagramAccountId,
            automationId: job.automationId,
            executionId: execution.id,
            recipientIgsid: job.recipientId ?? null,
            status: 'AWAITING_ACTION',
            checkAttempts: 0,
            expiresAt,
          })
          .onConflictDoUpdate({
            target: schema.dmGateSessions.executionId,
            set: {
              expiresAt,
            },
          })
          .returning();

        const requireFollow = gateConfig?.requireFollow ?? true;
        const promptText =
          gateConfig?.message?.trim() ||
          (requireFollow
            ? `Hey! Follow @${igAccount.username} first, then tap below to get your link 👇`
            : 'Hey! Thanks for commenting 👋 Tap below and I will send your link right over!');

        const gateReply = await instagramClient.sendGatePrompt({
          instagramUserId: igAccount.instagramUserId,
          accessToken,
          ...(job.recipientId ? { recipientId: job.recipientId } : { commentId: job.commentId }),
          message: promptText,
          buttons: buildGateButtons({
            gateSessionId: gateSession!.id,
            username: igAccount.username,
            followGate: gateConfig,
          }),
        });

        if (gateReply.recipient_id && !gateSession!.recipientIgsid) {
          await db
            .update(schema.dmGateSessions)
            .set({ recipientIgsid: gateReply.recipient_id })
            .where(eq(schema.dmGateSessions.id, gateSession!.id));
        }

        // Keep execution PENDING until the user completes the gate and receives the main DM
        await db
          .update(schema.automationExecutions)
          .set({ status: 'PENDING', errorCode: null, errorMessage: null })
          .where(eq(schema.automationExecutions.id, execution.id));

        logger.info('worker.follow_gate.opening_dm_sent', {
          webhookEventId: job.webhookEventId,
          automationId: job.automationId,
          executionId: execution.id,
          gateSessionId: gateSession!.id,
          requireFollow,
          durationMs: Date.now() - startedAt,
        });

        await this.sendCommentPublicReplyIfConfigured({ job, accessToken, instagramClient });
        return;
      }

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

      await this.sendCommentPublicReplyIfConfigured({ job, accessToken, instagramClient });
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

  private static async verifyAndUnlockFollowGate(job: VerifyFollowGateMessage): Promise<void> {
    const startedAt = Date.now();
    const db = getDb();

    const gateSession = await db.query.dmGateSessions.findFirst({
      where: and(
        eq(schema.dmGateSessions.id, job.gateSessionId),
        eq(schema.dmGateSessions.instagramAccountId, job.instagramAccountId),
        eq(schema.dmGateSessions.organizationId, job.organizationId)
      ),
    });

    if (!gateSession) {
      logger.warn('worker.follow_gate.session_not_found', {
        webhookEventId: job.webhookEventId,
        gateSessionId: job.gateSessionId,
      });
      return;
    }

    if (gateSession.status === 'UNLOCKED') {
      logger.info('worker.follow_gate.already_unlocked', {
        webhookEventId: job.webhookEventId,
        gateSessionId: gateSession.id,
      });
      return;
    }

    if (gateSession.expiresAt <= new Date()) {
      await db
        .update(schema.dmGateSessions)
        .set({ status: 'EXPIRED' })
        .where(eq(schema.dmGateSessions.id, gateSession.id));
      logger.warn('worker.follow_gate.session_expired', {
        webhookEventId: job.webhookEventId,
        gateSessionId: gateSession.id,
      });
      return;
    }

    const automation = await db.query.automations.findFirst({
      where: eq(schema.automations.id, gateSession.automationId),
    });

    const igAccount = await db.query.instagramAccounts.findFirst({
      where: eq(schema.instagramAccounts.id, gateSession.instagramAccountId),
    });

    if (!automation || !igAccount) {
      logger.warn('worker.follow_gate.missing_automation_or_account', {
        webhookEventId: job.webhookEventId,
        gateSessionId: gateSession.id,
      });
      return;
    }

    const senderIgsid = job.senderIgsid || gateSession.recipientIgsid;
    if (!senderIgsid) {
      logger.warn('worker.follow_gate.missing_sender_igsid', {
        webhookEventId: job.webhookEventId,
        gateSessionId: gateSession.id,
      });
      return;
    }

    const action = automation.action as StoredAction;
    const gateConfig = action.followGate;
    const requireFollow = gateConfig?.requireFollow ?? true;
    const { encryption, instagramClient } = this.getClients();
    const accessToken = encryption.decrypt(igAccount.encryptedAccessToken);

    try {
      if (requireFollow) {
        const followCheck = await instagramClient.checkUserFollowsBusiness({
          igsid: senderIgsid,
          accessToken,
        });

        if (followCheck.known && !followCheck.isFollowing) {
          const nextAttempts = gateSession.checkAttempts + 1;
          await db
            .update(schema.dmGateSessions)
            .set({ checkAttempts: nextAttempts, recipientIgsid: senderIgsid })
            .where(eq(schema.dmGateSessions.id, gateSession.id));

          if (nextAttempts > MAX_FOLLOW_CHECK_RETRIES) {
            logger.warn('worker.follow_gate.max_retries_reached', {
              webhookEventId: job.webhookEventId,
              gateSessionId: gateSession.id,
              attempts: nextAttempts,
            });
            return;
          }

          const retryPrompt =
            gateConfig?.notFollowingMessage?.trim() ||
            `Looks like you aren't following @${igAccount.username} yet! Tap Visit Profile to follow, then tap below 👇`;

          await instagramClient.sendGatePrompt({
            instagramUserId: igAccount.instagramUserId,
            accessToken,
            recipientId: senderIgsid,
            message: retryPrompt,
            buttons: buildGateButtons({
              gateSessionId: gateSession.id,
              username: igAccount.username,
              followGate: gateConfig,
            }),
          });

          logger.info('worker.follow_gate.not_following_reprompt_sent', {
            webhookEventId: job.webhookEventId,
            gateSessionId: gateSession.id,
            attempts: nextAttempts,
            durationMs: Date.now() - startedAt,
          });
          return;
        }
      }

      const reply = await instagramClient.sendPrivateReply({
        instagramUserId: igAccount.instagramUserId,
        accessToken,
        commentId: senderIgsid,
        recipientId: senderIgsid,
        message: action.message,
        ...(action.dmType ? { dmType: action.dmType } : {}),
        ...(action.headline ? { headline: action.headline } : {}),
        ...(action.description ? { description: action.description } : {}),
        ...(action.buttons ? { buttons: action.buttons } : {}),
        ...(action.imageUrl ? { imageUrl: action.imageUrl } : {}),
        ...(action.cards ? { cards: action.cards } : {}),
      });

      await db
        .update(schema.dmGateSessions)
        .set({ status: 'UNLOCKED', recipientIgsid: senderIgsid })
        .where(eq(schema.dmGateSessions.id, gateSession.id));

      await db
        .update(schema.automationExecutions)
        .set({
          status: 'SUCCESS',
          completedAt: new Date(),
          errorCode: null,
          errorMessage: null,
        })
        .where(eq(schema.automationExecutions.id, gateSession.executionId));

      logger.info('worker.follow_gate.unlocked_and_delivered', {
        webhookEventId: job.webhookEventId,
        gateSessionId: gateSession.id,
        automationId: automation.id,
        executionId: gateSession.executionId,
        messageId: reply.message_id ?? null,
        durationMs: Date.now() - startedAt,
      });
    } catch (err: any) {
      const isApiError = err instanceof InstagramApiError;
      const retryable = isApiError ? err.retryable : false;
      const errorCode = isApiError ? String(err.code) : err?.name || 'UNKNOWN_ERROR';
      const errorMessage = sanitizeLogMessage(err);

      logger.error('worker.follow_gate.unlock_failed', {
        webhookEventId: job.webhookEventId,
        gateSessionId: gateSession.id,
        automationId: automation.id,
        retryable,
        errorCode,
        errorMessage,
        durationMs: Date.now() - startedAt,
      });

      await db
        .update(schema.automationExecutions)
        .set({
          status: retryable ? 'RETRYING' : 'FAILED',
          completedAt: retryable ? null : new Date(),
          errorCode,
          errorMessage,
        })
        .where(eq(schema.automationExecutions.id, gateSession.executionId));

      if (retryable) {
        throw err;
      }
    }
  }
}
