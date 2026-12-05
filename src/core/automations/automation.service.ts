import { eq, and, desc } from 'drizzle-orm';
import { getDb, schema } from '../../infra/database/client.js';
import { AppError } from '../../shared/errors/app-error.js';
import type {
  CreateAutomationInput,
  UpdateAutomationInput,
} from '../../shared/schemas/automation.schema.js';

export class AutomationService {
  static async listByOrg(organizationId: string) {
    const db = getDb();
    return db
      .select()
      .from(schema.automations)
      .where(eq(schema.automations.organizationId, organizationId))
      .orderBy(desc(schema.automations.createdAt));
  }
  private static async ensureInstagramAccountExists(
    organizationId: string,
    instagramAccountId: string
  ) {
    const db = getDb();
    const account = await db.query.instagramAccounts.findFirst({
      where: and(
        eq(schema.instagramAccounts.organizationId, organizationId),
        eq(schema.instagramAccounts.id, instagramAccountId)
      ),
    });
    if (!account) {
      throw new AppError(
        'Instagram account was not found in this organization.',
        404,
        'INSTAGRAM_ACCOUNT_NOT_FOUND'
      );
    }
  }

  static async create(organizationId: string, input: CreateAutomationInput) {
    const db = getDb();
    await this.ensureInstagramAccountExists(organizationId, input.instagramAccountId);
    const existing = await db
      .select({ id: schema.automations.id })
      .from(schema.automations)
      .where(eq(schema.automations.organizationId, organizationId));
    if (existing.length >= 20) {
      throw new AppError(
        'Plan limit reached. Upgrade to create more automations.',
        403,
        'LIMIT_EXCEEDED'
      );
    }
    const [created] = await db
      .insert(schema.automations)
      .values({
        organizationId,
        instagramAccountId: input.instagramAccountId,
        name: input.name,
        status: input.status ?? 'ACTIVE',
        trigger: input.trigger,
        action: input.action,
      })
      .returning();
    return created;

  }

  static async update(
    organizationId: string,
    automationId: string,
    input: UpdateAutomationInput
  ) {
    const db = getDb();
    await this.ensureInstagramAccountExists(organizationId, input.instagramAccountId);
    const [updated] = await db
      .update(schema.automations)
      .set({
        instagramAccountId: input.instagramAccountId,
        name: input.name,
        status: input.status,
        trigger: input.trigger,
        action: input.action,
      })
      .where(
        and(
          eq(schema.automations.organizationId, organizationId),
          eq(schema.automations.id, automationId)
        )
      )
      .returning();
    if (!updated) {
      throw new AppError(
        'Automation workflow was not found in this organization.',
        404,
        'AUTOMATION_NOT_FOUND'
      );
    }
    return updated;
  }

  static async delete(organizationId: string, automationId: string) {
    const db = getDb();
    const [deleted] = await db
      .delete(schema.automations)
      .where(
        and(
          eq(schema.automations.organizationId, organizationId),
          eq(schema.automations.id, automationId)
        )
      )
      .returning({ id: schema.automations.id });
    if (!deleted) {
      throw new AppError(
        'Automation workflow was not found in this organization.',
        404,
        'AUTOMATION_NOT_FOUND'
      );
    }
    return deleted;
  }
}
