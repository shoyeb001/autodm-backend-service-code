import type { APIGatewayProxyEventV2 } from "aws-lambda";
import { and, eq } from "drizzle-orm";
import { auth } from "./auth.js";
import { getDb, schema } from "../database/client.js";
import { AppError } from "../../shared/errors/app-error.js";

export interface AuthenticatedContext {
    authUserId: string;
    userId: string; // UUID from public.users
    email: string;
    defaultOrganizationId: string;
}

export async function requireAuth(event: APIGatewayProxyEventV2) {
    const headers = new Headers();
    for (const [key, value] of Object.entries(event.headers || {})) {
        if (value) headers.set(key, value);
    }
    if (event.cookies && event.cookies.length > 0) {
        headers.set('cookie', event.cookies.join(';'));
    }

    const session = await auth.api.getSession({ headers });

    if (!session?.user) {
        throw new AppError('Authentication required.', 401, 'UNAUTHORIZED');
    }
    const db = getDb();

    let appUser = await db.query.users.findFirst({
        where: eq(schema.users.authUserId, session.user.id),
    });
    if (!appUser) {
        const [inserted] = await db
            .insert(schema.users)
            .values({
                authUserId: session.user.id,
                email: session.user.email,
                displayName: session.user.name,
                avatarUrl: session.user.image ?? null,
                lastSignInAt: new Date(),
            })
            .onConflictDoUpdate({
                target: schema.users.email,
                set: {
                    authUserId: session.user.id,
                    displayName: session.user.name,
                    lastSignInAt: new Date(),
                },
            })
            .returning();
        appUser = inserted;
    }
    // 2. Find or create default organization for this user
    let membership = await db.query.organizationMembers.findFirst({
        where: eq(schema.organizationMembers.userId, appUser.id),
    });
    if (!membership) {
        const [org] = await db
            .insert(schema.organizations)
            .values({ name: `${session.user.name}'s Workspace` })
            .returning();
        const [createdMembership] = await db
            .insert(schema.organizationMembers)
            .values({
                organizationId: org.id,
                userId: appUser.id,
                role: 'OWNER',
            })
            .returning();
        membership = createdMembership;
    }
    return {
        authUserId: session.user.id,
        userId: appUser.id,
        email: appUser.email,
        defaultOrganizationId: membership.organizationId,
    };

}

export async function ensureOrgAccess(userId: string, organizationId: string): Promise<void> {
    const db = getDb();
    const membership = await db.query.organizationMembers.findFirst({
        where: and(
            eq(schema.organizationMembers.userId, userId),
            eq(schema.organizationMembers.organizationId, organizationId)
        ),
    });
    if (!membership) {
        throw new AppError('You do not have access to this organization.', 403, 'ORGANIZATION_ACCESS_DENIED');
    }
}