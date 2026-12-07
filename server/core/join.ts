import { createHash } from 'node:crypto';

// Joining: a worker with no key asks the router for one, and an admin approves it. The words and the code here are
// shared by the router and the worker program, which imports this folder without the rest of the router.

/** Where a join request is, as the router keeps it and as its collect door answers. */
export const JoinStatus = {
  /** Asked, and waiting for an admin. */
  Waiting: 'waiting',
  /** Approved: its worker is made, and the next collect hands over the key. */
  Approved: 'approved',
  /** An admin rejected it. */
  Rejected: 'rejected',
  /** Not approved, or approved and not collected, in time. Never stored: it is read from the request's expiry. */
  Expired: 'expired',
  /** Its key was handed over, once. */
  Collected: 'collected',
} as const;
export type JoinStatus = (typeof JoinStatus)[keyof typeof JoinStatus];

/** The letters a join code is written in: Crockford's base 32, which leaves out I, L, O and U. */
const CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** Bits one letter of the code holds. */
const BITS_PER_LETTER = 5;
/** Bits one hex digit holds. */
const BITS_PER_HEX_DIGIT = 4;
/** Letters in a join code. 40 bits: too many to guess while a request waits. */
const CODE_LETTERS = 8;
/** Letters before the dash, which makes the code easier to read out. */
const CODE_GROUP = 4;
/** Hex digits of the secret's hash the code is read from: the 40 bits it holds. */
const CODE_HEX_DIGITS = (CODE_LETTERS * BITS_PER_LETTER) / BITS_PER_HEX_DIGIT;
/** What the base of a hex number is. */
const HEX = 16;
/** What a code may be written with besides its letters, and is read past: a dash, or spaces. */
const CODE_SEPARATORS = /[\s-]/g;

/**
 * Hashes a join secret, as the worker sends it when it asks and the router finds it again when it collects.
 *
 * @param secret - The join secret.
 * @returns Its SHA-256, in hex.
 */
export function hashJoinSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/**
 * The short code a join secret goes by: the worker logs it, and the admin types it in to approve the request.
 *
 * @param secretHash - The secret's hash, from {@link hashJoinSecret}.
 * @returns Eight letters with a dash in the middle, such as `K7QF-3M2X`.
 *
 * @remarks
 * It is read from the hash, so the router, which never sees the secret, makes the same code the worker does.
 */
export function joinCode(secretHash: string): string {
  // 40 bits fit a number whole, so plain division reads them five at a time.
  let value = Number.parseInt(secretHash.slice(0, CODE_HEX_DIGITS), HEX);
  const letters: string[] = [];
  for (let index = 0; index < CODE_LETTERS; index += 1) {
    letters.unshift(CODE_ALPHABET[value % CODE_ALPHABET.length] ?? '');
    value = Math.floor(value / CODE_ALPHABET.length);
  }
  return `${letters.slice(0, CODE_GROUP).join('')}-${letters.slice(CODE_GROUP).join('')}`;
}

/**
 * Whether a code an admin typed is a request's, whatever its case, dash or spaces.
 *
 * @param typed - The code as typed.
 * @param secretHash - The request's secret's hash.
 * @returns True when they are the same code.
 */
export function isJoinCode(typed: string, secretHash: string): boolean {
  const normal = (code: string): string => code.replace(CODE_SEPARATORS, '').toUpperCase();
  return normal(typed) === normal(joinCode(secretHash));
}
