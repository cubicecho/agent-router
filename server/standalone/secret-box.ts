import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

// Seals the providers' keys at rest: AES-256-GCM, with a key derived from AGENT_ROUTER_SECRET_KEY. Someone who reads
// the database without that variable reads no provider's key.

/** What a sealed value starts with, so a later scheme can tell its own from this one. */
const VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
/** GCM's recommended nonce length. */
const IV_BYTES = 12;
const KEY_BYTES = 32;
/** Fixed: the secret is the variable, and one salt per host keeps every sealed value readable after a restart. */
const SALT = 'agent-router/standalone-providers';

/** A sealed value can't be opened: the secret changed, or the value is not one this box sealed. */
export class SealedValueError extends Error {
  /**
   * @param message - What is wrong.
   */
  constructor(message: string) {
    super(message);
    this.name = 'SealedValueError';
  }
}

/** Seals and opens short secrets with one key. */
export interface SecretBox {
  seal: (plain: string) => string;
  /** @throws {@link SealedValueError} when the value can't be opened with this box's key. */
  open: (sealed: string) => string;
}

/**
 * Builds a box over a secret, derived once, at boot.
 *
 * @param secret - `AGENT_ROUTER_SECRET_KEY`.
 * @returns The box.
 */
export function createSecretBox(secret: string): SecretBox {
  const key = scryptSync(secret, SALT, KEY_BYTES);
  return {
    seal: (plain) => {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv(ALGORITHM, key, iv);
      const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
      return [VERSION, iv, cipher.getAuthTag(), data]
        .map((part) => (typeof part === 'string' ? part : part.toString('base64url')))
        .join(':');
    },
    open: (sealed) => {
      const [version, iv, tag, data] = sealed.split(':');
      if (version !== VERSION || iv === undefined || tag === undefined || data === undefined) {
        throw new SealedValueError('The value is not sealed by this host.');
      }
      try {
        const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(iv, 'base64url'));
        decipher.setAuthTag(Buffer.from(tag, 'base64url'));
        return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
      } catch {
        throw new SealedValueError('The value was sealed with another AGENT_ROUTER_SECRET_KEY.');
      }
    },
  };
}
