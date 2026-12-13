import { z } from 'zod';

export const automationStatuses = ['DRAFT', 'ACTIVE', 'PAUSED', 'ARCHIVED'] as const;

const buttonSchema = z.object({
  label: z.string().trim().min(1, 'Button label is required').max(40),
  url: z.string().trim().url('Button URL must be valid').max(2048),
});

const cardSchema = z.object({
  headline: z.string().trim().min(1, 'Card headline is required').max(80),
  description: z.string().trim().min(1, 'Card description is required').max(100),
  imageUrl: z.string().trim().max(2048).optional(),
  buttonLabel: z.string().trim().min(1, 'Button label is required').max(20),
  buttonUrl: z.string().trim().url('Button URL must be valid').max(2048),
});

const followGateSchema = z.object({
  enabled: z.boolean().default(false),
  requireFollow: z.boolean().default(true),
  message: z.string().trim().min(1).max(1000).optional(),
  profileButtonLabel: z.string().trim().min(1).max(20).optional(),
  confirmButtonLabel: z.string().trim().min(1).max(20).optional(),
  notFollowingMessage: z.string().trim().min(1).max(1000).optional(),
});

export const createAutomationSchema = z.object({
  organizationId: z.string().uuid('Invalid Organization ID').optional(),
  instagramAccountId: z.string().uuid('Invalid Instagram Account ID'),
  name: z.string().trim().min(1, 'Name is required').max(120),
  status: z.enum(['DRAFT', 'ACTIVE', 'PAUSED']).default('ACTIVE'),
  trigger: z.object({
    type: z.enum(['COMMENT_CONTAINS', 'COMMENT_EXACT', 'ALL_COMMENTS', 'STORY_INTERACTION']),
    keyword: z.string().trim().min(1, 'Keyword is required').max(120),
    keywords: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    excludeKeywords: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    mentionsOnly: z.boolean().optional(),
    mediaId: z.string().trim().min(1).max(120).optional(),
    mediaProductType: z.enum(['FEED', 'REELS', 'STORY']).optional(),
    storyReplies: z.boolean().optional(),
    storyReplyMode: z.enum(['KEYWORDS', 'ALL_REPLIES']).optional(),
  }),
  action: z.object({
    type: z.literal('SEND_DM').default('SEND_DM'),
    message: z.string().trim().min(1, 'Message is required').max(1000),
    dmType: z.enum(['BUTTON', 'MESSAGE', 'CAROUSEL']).optional(),
    headline: z.string().trim().min(1).max(120).optional(),
    description: z.string().trim().min(1).max(1000).optional(),
    buttons: z.array(buttonSchema).max(3).optional(),
    cards: z.array(cardSchema).max(3).optional(),
    imageUrl: z.string().trim().url().max(2048).optional(),
    delaySeconds: z.number().int().min(0).max(86400).optional(),
    replyToComment: z.boolean().optional(),
    commentReplies: z
      .array(z.string().trim().min(1, 'Comment reply cannot be empty').max(300))
      .max(10)
      .optional(),
    followGate: followGateSchema.optional(),
  }),
});

export const updateAutomationSchema = createAutomationSchema.extend({
  status: z.enum(automationStatuses).default('ACTIVE'),
});
export type CreateAutomationInput = z.infer<typeof createAutomationSchema>;
export type UpdateAutomationInput = z.infer<typeof updateAutomationSchema>;