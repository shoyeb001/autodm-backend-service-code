import { z } from 'zod';
import { executionStatusEnum } from '../../infra/database/schema.js';

export const analyticsQuerySchema = z.object({
    organizationId: z.string().uuid('Invalid Organization ID').optional(),
    instagramAccountId: z.string().uuid('Invalid Instagram Account ID').optional(),
    range: z.enum(['7d', '30d', 'all']).default('30d'),
    status: z.enum(executionStatusEnum.enumValues).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type AnalyticsQueryInput = z.infer<typeof analyticsQuerySchema>;