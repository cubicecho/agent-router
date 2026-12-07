import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// What a worker that joined keeps in its work root: its join secret while it waits, then the key it collected. Both
// are read only by the worker's own user.

/** The folder under the work root they are kept in. */
const SAVED_FOLDER = '.agent-router';
/** The key the worker collected once an admin approved it. */
const KEY_FILE = 'worker-key';
/** The secret the worker asked to join with, kept until it has its key. */
const SECRET_FILE = 'join-secret';
/** Random bytes in a join secret, before encoding. */
const SECRET_BYTES = 32;
/** Only the worker's own user may read or write the files. */
const FILE_MODE = 0o600;
/** Only the worker's own user may list the folder. */
const FOLDER_MODE = 0o700;

/**
 * Where the saved key is.
 *
 * @param root - The work root.
 * @returns The file's path.
 */
export function savedKeyPath(root: string): string {
  return join(root, SAVED_FOLDER, KEY_FILE);
}

/**
 * Where the join secret is.
 *
 * @param root - The work root.
 * @returns The file's path.
 */
export function joinSecretPath(root: string): string {
  return join(root, SAVED_FOLDER, SECRET_FILE);
}

/**
 * Reads a saved file.
 *
 * @param path - The file.
 * @returns Its text, trimmed, or null when it is missing or empty.
 */
function readSaved(path: string): string | null {
  try {
    const text = readFileSync(path, 'utf8').trim();
    return text === '' ? null : text;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/**
 * Writes a saved file, readable only by the worker's user.
 *
 * @param path - The file.
 * @param text - What it holds.
 */
function writeSaved(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: FOLDER_MODE });
  writeFileSync(path, `${text}\n`, { mode: FILE_MODE });
}

/**
 * Reads the key the worker collected when it joined.
 *
 * @param root - The work root.
 * @returns The key, or null when none is saved.
 */
export function readSavedKey(root: string): string | null {
  return readSaved(savedKeyPath(root));
}

/**
 * Saves the key the worker collected, for every start after this one.
 *
 * @param root - The work root.
 * @param key - The worker key.
 */
export function saveKey(root: string, key: string): void {
  writeSaved(savedKeyPath(root), key);
}

/**
 * Deletes the saved key, once the router has refused it.
 *
 * @param root - The work root.
 */
export function forgetKey(root: string): void {
  rmSync(savedKeyPath(root), { force: true });
}

/**
 * Reads the join secret, or makes and saves one, so a worker that restarts while it waits asks with the same secret.
 *
 * @param root - The work root.
 * @returns The secret.
 */
export function joinSecret(root: string): string {
  const saved = readSaved(joinSecretPath(root));
  if (saved !== null) {
    return saved;
  }
  const secret = randomBytes(SECRET_BYTES).toString('base64url');
  writeSaved(joinSecretPath(root), secret);
  return secret;
}

/**
 * Deletes the join secret, once its request has ended: with the key collected, or refused.
 *
 * @param root - The work root.
 */
export function forgetJoinSecret(root: string): void {
  rmSync(joinSecretPath(root), { force: true });
}
