import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

const ALGORITHM = 'aes-256-gcm';

export class TokenEncryptionService {
    private readonly key: Buffer;

    constructor(secret: string) {
        if (!secret) {
            throw new Error('ENCRYPTION_KEY is required for token encryption.');
        }
        this.key = createHash('sha256').update(secret).digest();
    }

    encrypt(plainText: string): string {
        const iv = randomBytes(12);
        const cipher = createCipheriv(ALGORITHM, this.key, iv);
        const encrypted = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
        const authTag = cipher.getAuthTag();
        return [iv, authTag, encrypted].map((v) => v.toString('base64url')).join('.');
    }
    decrypt(payload: string): string {
        const parts = payload.split('.');
        if (parts.length !== 3) {
            throw new Error('Encrypted token payload is invalid.');
        }
        const [iv, authTag, encrypted] = parts.map((v) => Buffer.from(v, 'base64url'));
        if (!iv || !authTag || !encrypted) {
            throw new Error('Encrypted token payload is invalid.');
        }
        const decipher = createDecipheriv(ALGORITHM, this.key, iv);
        decipher.setAuthTag(authTag);
        return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
    }
}