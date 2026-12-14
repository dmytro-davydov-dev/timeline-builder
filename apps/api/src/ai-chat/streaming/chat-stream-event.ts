/**
 * Events of one streamed chat turn, sent to the browser as SSE frames named
 * after `type` (POST /cases/:caseId/chat/stream). A turn is complete only
 * once `done` arrives — a stream that ends without it was interrupted.
 */
export type ChatStreamEvent =
  /** A piece of the assistant's answer text, to append in arrival order. */
  | { type: 'delta'; text: string }
  /** The model asked for a tool; `status` moves running → done | error under the same `id`. */
  | {
      type: 'tool';
      id: string;
      name: string;
      args: Record<string, unknown>;
      status: 'running' | 'done' | 'error';
    }
  /** The turn finished; ids are the events the answer was grounded in. */
  | {
      type: 'done';
      referencedEventIds: string[];
      toolCalls: { name: string; args: Record<string, unknown> }[];
    }
  /** The turn failed; output already sent stays valid. */
  | { type: 'error'; message: string };
