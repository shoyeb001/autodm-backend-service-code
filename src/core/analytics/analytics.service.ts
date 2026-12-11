import { and, desc, eq, gte, isNotNull, sql, type SQL } from 'drizzle-orm';
import { getDb, schema } from '../../infra/database/client.js';
import type { AnalyticsQueryInput } from '../../shared/schemas/analytics.schema.js';
import { sanitizeLogMessage } from '../../shared/utils/logger.js';

function getSinceDate(range: AnalyticsQueryInput['range']): Date | null {
    if (range === 'all') return null;
    const days = range === '7d' ? 7 : 30;
    const date = new Date();
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCDate(date.getUTCDate() - (days - 1));
    return date;
}

function zeroFillDailySeries(
    range: AnalyticsQueryInput['range'],
    rows: Array<{ date: string; delivered: number; failed: number; retrying: number }>
) {
    if (range === 'all') return rows;

    const days = range === '7d' ? 7 : 30;
    const byDate = new Map(rows.map((r) => [r.date, r]));
    const result: Array<{ date: string; delivered: number; failed: number; retrying: number }> = [];

    const cursor = new Date();
    cursor.setUTCHours(0, 0, 0, 0);
    cursor.setUTCDate(cursor.getUTCDate() - (days - 1));

    for (let i = 0; i < days; i += 1) {
        const key = cursor.toISOString().slice(0, 10);
        const existing = byDate.get(key);
        result.push(existing ?? { date: key, delivered: 0, failed: 0, retrying: 0 });
        cursor.setUTCDate(cursor.getUTCDate() + 1);
    }

    return result;
}

export class AnalyticsService {
    static async getDashboardAnalytics(organizationId: string, query: AnalyticsQueryInput) {
        const db = getDb();
        const sinceDate = getSinceDate(query.range);

        const execConditions: SQL[] = [eq(schema.automationExecutions.organizationId, organizationId)];
        if (sinceDate) {
            execConditions.push(gte(schema.automationExecutions.startedAt, sinceDate));
        }
        if (query.instagramAccountId) {
            execConditions.push(eq(schema.automations.instagramAccountId, query.instagramAccountId));
        }

        const execWhere = and(...execConditions);

        // 1. Overall summary counts
        const [summaryRow] = await db
            .select({
                totalExecutions: sql<number>`count(*)::int`,
                delivered: sql<number>`count(*) filter (where ${schema.automationExecutions.status} = 'SUCCESS')::int`,
                failed: sql<number>`count(*) filter (where ${schema.automationExecutions.status} = 'FAILED')::int`,
                retrying: sql<number>`count(*) filter (where ${schema.automationExecutions.status} = 'RETRYING')::int`,
                pending: sql<number>`count(*) filter (where ${schema.automationExecutions.status} in ('PENDING', 'PROCESSING'))::int`,
                skipped: sql<number>`count(*) filter (where ${schema.automationExecutions.status} = 'SKIPPED')::int`,
            })
            .from(schema.automationExecutions)
            .innerJoin(
                schema.automations,
                eq(schema.automationExecutions.automationId, schema.automations.id)
            )
            .where(execWhere);

        const totalExecutions = summaryRow?.totalExecutions ?? 0;
        const delivered = summaryRow?.delivered ?? 0;
        const failed = summaryRow?.failed ?? 0;
        const settled = delivered + failed;
        const deliveryRate = settled > 0 ? Math.round((delivered / settled) * 1000) / 10 : 0;

        // 2. Daily delivery time series (UTC days)
        const dayExpr = sql<string>`to_char(date_trunc('day', ${schema.automationExecutions.startedAt} AT TIME ZONE 'UTC'), 'YYYY-MM-DD')`;
        const dailyRows = await db
            .select({
                date: dayExpr,
                delivered: sql<number>`count(*) filter (where ${schema.automationExecutions.status} = 'SUCCESS')::int`,
                failed: sql<number>`count(*) filter (where ${schema.automationExecutions.status} = 'FAILED')::int`,
                retrying: sql<number>`count(*) filter (where ${schema.automationExecutions.status} in ('RETRYING', 'PENDING', 'PROCESSING'))::int`,
            })
            .from(schema.automationExecutions)
            .innerJoin(
                schema.automations,
                eq(schema.automationExecutions.automationId, schema.automations.id)
            )
            .where(and(execWhere, isNotNull(schema.automationExecutions.startedAt)))
            .groupBy(dayExpr)
            .orderBy(dayExpr);

        const dailySeries = zeroFillDailySeries(query.range, dailyRows);

        // 3. Per-automation stats (includes automations with 0 runs in range)
        const autoWhere = query.instagramAccountId
            ? and(
                eq(schema.automations.organizationId, organizationId),
                eq(schema.automations.instagramAccountId, query.instagramAccountId)
            )
            : eq(schema.automations.organizationId, organizationId);

        const automationsList = await db
            .select({
                id: schema.automations.id,
                name: schema.automations.name,
                status: schema.automations.status,
                trigger: schema.automations.trigger,
                action: schema.automations.action,
                instagramAccountId: schema.automations.instagramAccountId,
                accountUsername: schema.instagramAccounts.username,
                createdAt: schema.automations.createdAt,
            })
            .from(schema.automations)
            .innerJoin(
                schema.instagramAccounts,
                eq(schema.automations.instagramAccountId, schema.instagramAccounts.id)
            )
            .where(autoWhere)
            .orderBy(desc(schema.automations.createdAt));

        const perAutoRows = await db
            .select({
                automationId: schema.automationExecutions.automationId,
                totalRuns: sql<number>`count(*)::int`,
                delivered: sql<number>`count(*) filter (where ${schema.automationExecutions.status} = 'SUCCESS')::int`,
                failed: sql<number>`count(*) filter (where ${schema.automationExecutions.status} = 'FAILED')::int`,
                retrying: sql<number>`count(*) filter (where ${schema.automationExecutions.status} in ('RETRYING', 'PENDING', 'PROCESSING'))::int`,
                lastTriggeredAt: sql<string | null>`max(${schema.automationExecutions.startedAt})`,
            })
            .from(schema.automationExecutions)
            .innerJoin(
                schema.automations,
                eq(schema.automationExecutions.automationId, schema.automations.id)
            )
            .where(execWhere)
            .groupBy(schema.automationExecutions.automationId);

        const statsByAutoId = new Map(perAutoRows.map((row) => [row.automationId, row]));

        let commentRuns = 0;
        let storyRuns = 0;

        const byAutomation = automationsList.map((auto) => {
            const trigger = (auto.trigger ?? {}) as Record<string, any>;
            const action = (auto.action ?? {}) as Record<string, any>;
            const stats = statsByAutoId.get(auto.id);

            const runs = stats?.totalRuns ?? 0;
            const autoDelivered = stats?.delivered ?? 0;
            const autoFailed = stats?.failed ?? 0;
            const autoSettled = autoDelivered + autoFailed;

            if (trigger.type === 'STORY_INTERACTION') {
                storyRuns += runs;
            } else {
                commentRuns += runs;
            }

            return {
                automationId: auto.id,
                name: auto.name,
                status: auto.status,
                triggerType: String(trigger.type || 'COMMENT_CONTAINS'),
                dmType: String(action.dmType || 'MESSAGE'),
                mediaId: typeof trigger.mediaId === 'string' ? trigger.mediaId : null,
                mediaProductType:
                    typeof trigger.mediaProductType === 'string' ? trigger.mediaProductType : null,
                accountId: auto.instagramAccountId,
                accountUsername: auto.accountUsername,
                totalRuns: runs,
                delivered: autoDelivered,
                failed: autoFailed,
                retrying: stats?.retrying ?? 0,
                deliveryRate:
                    autoSettled > 0 ? Math.round((autoDelivered / autoSettled) * 1000) / 10 : 0,
                lastTriggeredAt: stats?.lastTriggeredAt ? new Date(stats.lastTriggeredAt).toISOString() : null,
            };
        });

        // Sort top performing / active runs first
        byAutomation.sort((a, b) => b.totalRuns - a.totalRuns);

        // 4. Recent execution logs (privacy-safe: excludes raw comment text & tokens)
        const logConditions: SQL[] = [...execConditions];
        if (query.status) {
            logConditions.push(eq(schema.automationExecutions.status, query.status));
        }

        const recentRows = await db
            .select({
                id: schema.automationExecutions.id,
                automationId: schema.automationExecutions.automationId,
                automationName: schema.automations.name,
                accountId: schema.automations.instagramAccountId,
                accountUsername: schema.instagramAccounts.username,
                status: schema.automationExecutions.status,
                attemptCount: schema.automationExecutions.attemptCount,
                startedAt: schema.automationExecutions.startedAt,
                completedAt: schema.automationExecutions.completedAt,
                errorCode: schema.automationExecutions.errorCode,
                errorMessage: schema.automationExecutions.errorMessage,
                webhookPayload: schema.webhookEvents.payload,
            })
            .from(schema.automationExecutions)
            .innerJoin(
                schema.automations,
                eq(schema.automationExecutions.automationId, schema.automations.id)
            )
            .innerJoin(
                schema.instagramAccounts,
                eq(schema.automations.instagramAccountId, schema.instagramAccounts.id)
            )
            .innerJoin(
                schema.webhookEvents,
                eq(schema.automationExecutions.sourceEventId, schema.webhookEvents.id)
            )
            .where(and(...logConditions))
            .orderBy(desc(schema.automationExecutions.startedAt))
            .limit(query.limit);

        const recentExecutions = recentRows.map((row) => {
            const payload = (row.webhookPayload ?? {}) as Record<string, any>;
            const durationMs =
                row.startedAt && row.completedAt
                    ? Math.max(0, row.completedAt.getTime() - row.startedAt.getTime())
                    : null;

            return {
                id: row.id,
                automationId: row.automationId,
                automationName: row.automationName,
                accountId: row.accountId,
                accountUsername: row.accountUsername,
                status: row.status,
                attemptCount: row.attemptCount,
                startedAt: row.startedAt ? row.startedAt.toISOString() : null,
                completedAt: row.completedAt ? row.completedAt.toISOString() : null,
                durationMs,
                errorCode: row.errorCode,
                errorMessage: row.errorMessage ? sanitizeLogMessage(row.errorMessage) : null,
                eventField: typeof payload.field === 'string' ? payload.field : 'comments',
                mediaId: typeof payload.mediaId === 'string' ? payload.mediaId : null,
                mediaProductType:
                    typeof payload.mediaProductType === 'string' ? payload.mediaProductType : null,
                commenterUsername:
                    typeof payload.commenterUsername === 'string' ? payload.commenterUsername : null,
            };
        });

        const activeAutomations = automationsList.filter((a) => a.status === 'ACTIVE').length;

        return {
            range: query.range,
            summary: {
                totalExecutions,
                delivered,
                failed,
                retrying: summaryRow?.retrying ?? 0,
                pending: summaryRow?.pending ?? 0,
                skipped: summaryRow?.skipped ?? 0,
                deliveryRate,
                activeAutomations,
                totalAutomations: automationsList.length,
            },
            byChannel: {
                comments: commentRuns,
                stories: storyRuns,
            },
            dailySeries,
            byAutomation,
            recentExecutions,
        };
    }
}