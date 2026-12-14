import type { SseFrame } from '../api/sse';

/**
 * The API sends a keep-alive comment every 5 s while a turn is working
 * (apps/api/src/ai-chat/streaming/sse.ts KEEP_ALIVE_MS), however long the
 * model or a tool takes. Three missed in a row means the connection is dead
 * even though the socket is still open.
 */
export const STALL_MS = 15_000;

/** Why the caller aborted. Anything else that ends the stream is the transport's doing. */
export type AbortReason = 'stopped' | 'superseded' | 'stalled';

/** How a stream ended, from the transport's point of view. */
export type StreamEndReason = 'eof' | 'stopped' | 'stalled' | 'dropped';

export type StreamResult =
  /** Unmounted or replaced: nobody is listening, so nothing should be reported. */
  | { reason: 'superseded' }
  /** `failure` is set when the stream broke before a single frame arrived — there is no turn to call interrupted. */
  | { reason: StreamEndReason; failure: unknown };

/**
 * Reads one stream to its end — ported from streaming-agent-console
 * (app/src/transcript/stream.ts). Every dispatched frame counts as a sign of
 * life, including the empty ones keep-alive comments produce, so a long
 * silent wait is fine as long as the keep-alives keep coming. When they
 * stop, the stream is aborted as `stalled` rather than left hanging.
 */
export async function consumeStream(
  open: (signal: AbortSignal) => AsyncIterable<SseFrame>,
  abort: AbortController,
  onFrame: (frame: SseFrame) => void,
  stallMs = STALL_MS,
): Promise<StreamResult> {
  let lastActivity = Date.now();
  const watchdog = setInterval(
    () => {
      if (Date.now() - lastActivity >= stallMs) {
        abort.abort('stalled' satisfies AbortReason);
      }
    },
    Math.min(1000, stallMs / 4),
  );

  let received = false;
  let failure: unknown = null;
  try {
    for await (const frame of open(abort.signal)) {
      lastActivity = Date.now();
      // A frame that was already buffered when the caller aborted must not slip through.
      if (abort.signal.aborted) {
        break;
      }
      received = true;
      onFrame(frame);
    }
  } catch (cause) {
    failure = cause;
  } finally {
    clearInterval(watchdog);
  }

  if (abort.signal.aborted) {
    const reason: unknown = abort.signal.reason;
    if (reason === 'superseded') {
      return { reason };
    }
    return { failure: null, reason: reason === 'stalled' ? 'stalled' : 'stopped' };
  }
  if (failure !== null) {
    return { failure: received ? null : failure, reason: 'dropped' };
  }
  return { failure: null, reason: 'eof' };
}
