import { describe, expect, it } from 'vitest';
import { createSecretBox, SealedValueError } from '../../server/standalone/secret-box.ts';

/**
 * Flips one bit of a sealed value's ciphertext. Changing its last base64 character instead may touch only padding bits,
 * which decode to the same bytes.
 *
 * @param sealed - A sealed value.
 * @returns The same value with one ciphertext byte changed.
 */
function tampered(sealed: string): string {
  const parts = sealed.split(':');
  const data = Buffer.from(parts[3] ?? '', 'base64url');
  data[0] = (data[0] ?? 0) ^ 1;
  parts[3] = data.toString('base64url');
  return parts.join(':');
}

describe("the providers' secret box", () => {
  const box = createSecretBox('a-secret-of-sixteen-or-more');

  it('opens what it sealed, and never seals one value the same way twice', () => {
    const first = box.seal('sk-provider');
    expect(first).not.toContain('sk-provider');
    expect(box.seal('sk-provider')).not.toBe(first);
    expect(box.open(first)).toBe('sk-provider');
  });

  it('refuses a value sealed with another secret, or changed', () => {
    const sealed = createSecretBox('another-secret-entirely').seal('sk-provider');
    expect(() => box.open(sealed)).toThrow(SealedValueError);
    expect(() => box.open(tampered(box.seal('sk-provider')))).toThrow(SealedValueError);
    expect(() => box.open('plain text')).toThrow(SealedValueError);
  });
});
