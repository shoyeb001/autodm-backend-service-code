import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../shared/errors/app-error.js';

export interface InstagramOAuthState {
    userId: string;
    organizationId: string;
    nonce: string;
    expiresAt: number;
}

export class OAuthStateService {
    private readonly secret: string;

    constructor(secret = process.env.JWT_SECRET || '') {
        if (!secret) {
            throw new Error('JWT_SECRET is required to sign OAuth state.');
        }
        this.secret = secret;
    }

    sign(payload: Omit<InstagramOAuthState, 'expiresAt'>, ttlMs = 10 * 60 * 1000): string {
        const state: InstagramOAuthState = {
            ...payload,
            expiresAt: Date.now() + ttlMs,
        };
        const encodedPayload = Buffer.from(JSON.stringify(state)).toString('base64url');
        const signature = this.signPayload(encodedPayload);

        return `${encodedPayload}.${signature}`;
    }

    verify(state: string): InstagramOAuthState {
        const [encodedPayload, signature] = state.split('.');
        if (!encodedPayload || !signature) {
            throw new AppError('Instagram OAuth state is invalid.', 401, 'INVALID_OAUTH_STATE');
        }

        const expectedSignature = this.signPayload(encodedPayload);
        const sigBuf = Buffer.from(signature);
        const expectedBuf = Buffer.from(expectedSignature);

        if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
            throw new AppError('Instagram OAuth state signature is invalid.', 401, 'INVALID_OAUTH_STATE');
        }

        const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as InstagramOAuthState;
        if (payload.expiresAt < Date.now()) {
            throw new AppError('Instagram OAuth state has expired.', 401, 'EXPIRED_OAUTH_STATE');
        }

        return payload;
    }

    private signPayload(payload: string): string {
        return createHmac('sha256', this.secret).update(payload).digest('base64url');
    }
}