import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { createOpenStreams, type StreamingAnswer } from '../../server/core/open-streams.ts';
import { HttpStatus } from '../../server/core/wire.ts';
import { WORKERS_PATH, WorkerDoor } from '../../server/runner/protocol.ts';
import { createWorkerWithKey } from '../helpers.ts';
import { useRunHarness } from './run-harness.ts';

// At shutdown the host ends the streams that never end on their own, so their clients see an end, not a cut.

/** An answer as a stream holds it: open until ended or closed. */
class FakeAnswer extends EventEmitter implements StreamingAnswer {
  destroyed = false;
  writableEnded = false;
  ends = 0;

  end(): void {
    this.ends += 1;
    this.writableEnded = true;
    this.emit('close');
  }
}

describe('open streams', () => {
  it('ends each open stream once, and one added later at once', () => {
    const streams = createOpenStreams();
    const open = new FakeAnswer();
    const gone = new FakeAnswer();
    streams.add(open);
    streams.add(gone);
    gone.destroyed = true;
    gone.emit('close');

    streams.endAll();
    streams.endAll();
    expect(open.ends).toBe(1);
    expect(gone.ends).toBe(0);

    const late = new FakeAnswer();
    streams.add(late);
    expect(late.ends).toBe(1);
  });
});

describe('endStreams', () => {
  const h = useRunHarness();

  it("ends a worker's channel cleanly", async () => {
    const { base, endStreams } = await h.startRouter();
    const { secret } = await createWorkerWithKey(h.db, 'gpu-box');
    await h.snapshot.rebuild();
    const channel = await fetch(`${base}${WORKERS_PATH}${WorkerDoor.Channel}`, {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(channel.status).toBe(HttpStatus.Ok);

    const read = channel.text();
    endStreams();
    // A cut connection rejects; an ended stream reads to its end.
    await expect(read).resolves.toEqual(expect.any(String));
  });
});
