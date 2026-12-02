import { describe, expect, it } from 'vitest';
import { createSecretBox, SealedValueError } from '../../server/standalone/secret-box.ts';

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
    const changed = box.seal('sk-provider').replace(/.$/, (last) => (last === 'A' ? 'B' : 'A'));
    expect(() => box.open(changed)).toThrow(SealedValueError);
    expect(() => box.open('plain text')).toThrow(SealedValueError);
  });
});
