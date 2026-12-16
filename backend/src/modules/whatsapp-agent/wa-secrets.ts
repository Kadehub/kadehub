import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';

/**
 * Sellers' WhatsApp access tokens and app secrets, encrypted at rest with AES-256-GCM.
 * Key: WA_SECRET_KEY (32+ characters), or COD_COURIER_SECRET when it isn't set.
 * Changing the key means every seller pastes their token again.
 */
const MIN_SECRET = 32;

export class WaSecretMissing extends Error {}

function key(): Buffer {
  const secret = process.env.WA_SECRET_KEY || process.env.COD_COURIER_SECRET || '';
  if (secret.length < MIN_SECRET) throw new WaSecretMissing('WA_SECRET_KEY is not set (32+ characters)');
  return createHash('sha256').update(`wa:${secret}`).digest();
}

export function encryptWaSecret(plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}

export function decryptWaSecret(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const [version, iv, tag, data] = stored.split('.');
  if (version !== 'v1' || !iv || !tag || data === undefined) return null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', key(), Buffer.from(iv, 'base64'));
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(data, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    return null;
  }
}

export const newVerifyToken = () => randomBytes(24).toString('hex');
