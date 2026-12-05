import { isRecord } from '../core/is-record.ts';
import { SESSION_META_KEY } from '../core/wire.ts';
import { SESSION_HEADER } from '../models/affinity.ts';
import { isUsableKey, readKeyHeader } from './conversation.ts';

/**
 * Works out the session a run belongs to, which the runs screen groups its runs by.
 *
 * @param conversationKey - The conversation the request names, if any.
 * @param sessionHeader - The `X-Session-Id` header, if sent: agent-core sends its loop's `session` in it.
 * @returns The conversation's key, else the session header's, else null.
 * @throws {@link RequestRefusal} For an `X-Session-Id` that is empty, too long or unprintable.
 *
 * @remarks
 * Only a label: it changes nothing about the run. The conversation wins because it is the app's own name for the
 * same chat, and its history is the router's.
 */
export function readSessionKey(conversationKey: string | null, sessionHeader: string | undefined): string | null {
  return conversationKey ?? readKeyHeader(SESSION_HEADER, sessionHeader);
}

/**
 * Reads the session a tool call says it was made in, from its `_meta`: an agent's run calling another agent through
 * `/mcp` names its own, so both runs group under one session.
 *
 * @param meta - The call's `_meta`, as it arrived.
 * @returns The key under `SESSION_META_KEY`, trimmed; null where none is named or it breaks the key rules.
 *
 * @remarks
 * Unlike `X-Session-Id`, an unusable key is left out rather than refused: it is only a label, and the call is still
 * one to answer.
 */
export function readSessionMeta(meta: unknown): string | null {
  const named = isRecord(meta) ? meta[SESSION_META_KEY] : undefined;
  const key = typeof named === 'string' ? named.trim() : '';
  return isUsableKey(key) ? key : null;
}
