import type { SseFrame } from '../api/sse';
import type { ChatTurn } from '../types';
import type { StreamEndReason } from './stream';

/**
 * Events of one streamed chat turn — mirrors
 * apps/api/src/ai-chat/streaming/chat-stream-event.ts.
 */
export type ChatStreamEvent =
  | { type: 'delta'; text: string }
  | {
      type: 'tool';
      id: string;
      name: string;
      args: Record<string, unknown>;
      status: 'running' | 'done' | 'error';
    }
  | {
      type: 'done';
      referencedEventIds: string[];
      toolCalls: { name: string; args: Record<string, unknown> }[];
    }
  | { type: 'error'; message: string };

export type ToolStatus = 'running' | 'done' | 'error' | 'interrupted';

export type AssistantPart =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; id: string; name: string; args: Record<string, unknown>; status: ToolStatus };

export type ChatMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; parts: AssistantPart[] };

/** `idle` before the first question; afterwards, how the latest turn went. */
export type ChatPhase = 'idle' | 'streaming' | 'completed' | 'stopped' | 'failed' | 'interrupted';

export interface ChatState {
  messages: ChatMessage[];
  phase: ChatPhase;
  /** What went wrong with the latest turn, when it didn't complete. */
  notice: string | null;
}

export const initialChatState: ChatState = { messages: [], phase: 'idle', notice: null };

export type ChatAction =
  | { type: 'send'; text: string }
  /** Re-ask the latest question: its unfinished answer is replaced. */
  | { type: 'retry' }
  | { type: 'event'; event: ChatStreamEvent }
  | { type: 'end'; reason: StreamEndReason; failure: unknown };

/**
 * Narrows one SSE frame to a chat event. Keep-alives, unknown event names
 * and payloads that don't parse are dropped (null) rather than breaking the
 * turn.
 */
export function decodeChatFrame(frame: SseFrame): ChatStreamEvent | null {
  if (!frame.event || !frame.data) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(frame.data);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const p = payload as Record<string, unknown>;

  switch (frame.event) {
    case 'delta':
      return typeof p.text === 'string' ? { type: 'delta', text: p.text } : null;
    case 'tool':
      if (
        typeof p.id !== 'string' ||
        typeof p.name !== 'string' ||
        (p.status !== 'running' && p.status !== 'done' && p.status !== 'error')
      ) {
        return null;
      }
      return {
        type: 'tool',
        id: p.id,
        name: p.name,
        args: p.args && typeof p.args === 'object' ? (p.args as Record<string, unknown>) : {},
        status: p.status,
      };
    case 'done':
      return {
        type: 'done',
        referencedEventIds: Array.isArray(p.referencedEventIds)
          ? p.referencedEventIds.filter((id): id is string => typeof id === 'string')
          : [],
        toolCalls: Array.isArray(p.toolCalls)
          ? (p.toolCalls as Extract<ChatStreamEvent, { type: 'done' }>['toolCalls'])
          : [],
      };
    case 'error':
      return {
        type: 'error',
        message: typeof p.message === 'string' ? p.message : 'The AI request failed.',
      };
    default:
      return null;
  }
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'send':
      if (state.phase === 'streaming') return state;
      return {
        messages: [
          ...state.messages,
          { role: 'user', content: action.text },
          { role: 'assistant', parts: [] },
        ],
        phase: 'streaming',
        notice: null,
      };

    case 'retry': {
      const last = state.messages.at(-1);
      if (state.phase === 'streaming' || last?.role !== 'assistant') return state;
      return {
        messages: [...state.messages.slice(0, -1), { role: 'assistant', parts: [] }],
        phase: 'streaming',
        notice: null,
      };
    }

    case 'event':
      if (state.phase !== 'streaming') return state;
      return applyEvent(state, action.event);

    case 'end':
      // `done` or `error` already settled the turn; the socket closing after them is expected.
      if (state.phase !== 'streaming') return state;
      return settle(state, ...endOutcome(action.reason, action.failure));
  }
}

function applyEvent(state: ChatState, event: ChatStreamEvent): ChatState {
  switch (event.type) {
    case 'delta':
      return updateAnswer(state, (parts) => {
        const last = parts.at(-1);
        return last?.kind === 'text'
          ? [...parts.slice(0, -1), { kind: 'text', text: last.text + event.text }]
          : [...parts, { kind: 'text', text: event.text }];
      });
    case 'tool':
      return updateAnswer(state, (parts) => {
        const { id, name, args, status } = event;
        const index = parts.findIndex((part) => part.kind === 'tool' && part.id === id);
        if (index < 0) return [...parts, { kind: 'tool', id, name, args, status }];
        return parts.map((part, i) => (i === index ? { kind: 'tool', id, name, args, status } : part));
      });
    case 'done':
      return { ...state, phase: 'completed', notice: null };
    case 'error':
      return settle(state, 'failed', event.message);
  }
}

function endOutcome(reason: StreamEndReason, failure: unknown): [ChatPhase, string | null] {
  switch (reason) {
    case 'stopped':
      return ['stopped', null];
    case 'stalled':
      return ['interrupted', 'The connection went silent before the answer finished.'];
    case 'dropped':
      return failure
        ? ['failed', "Couldn't reach the AI service. Check your connection and try again."]
        : ['interrupted', 'The connection was lost before the answer finished.'];
    case 'eof':
      // Only `done` means success: a stream that just closes was cut short.
      return ['interrupted', 'The answer ended unexpectedly.'];
  }
}

/** Ends the turn; tool calls still running will never report back. */
function settle(state: ChatState, phase: ChatPhase, notice: string | null): ChatState {
  const settled = updateAnswer(state, (parts) =>
    parts.map((part) =>
      part.kind === 'tool' && part.status === 'running' ? { ...part, status: 'interrupted' } : part,
    ),
  );
  return { ...settled, phase, notice };
}

function updateAnswer(state: ChatState, update: (parts: AssistantPart[]) => AssistantPart[]): ChatState {
  const last = state.messages.at(-1);
  if (last?.role !== 'assistant') return state;
  return { ...state, messages: [...state.messages.slice(0, -1), { role: 'assistant', parts: update(last.parts) }] };
}

/** The text of an answer, tool rows left out. */
export function answerText(message: ChatMessage & { role: 'assistant' }): string {
  return message.parts
    .flatMap((part) => (part.kind === 'text' ? [part.text] : []))
    .join('')
    .trim();
}

/**
 * The conversation so far, as the API's history. A question whose answer
 * has no text (stopped before any arrived, or failed) is left out with it,
 * so the model never sees a question without an answer.
 */
export function toHistory(messages: ChatMessage[]): ChatTurn[] {
  const history: ChatTurn[] = [];
  for (let i = 0; i + 1 < messages.length; i += 2) {
    const question = messages[i];
    const answer = messages[i + 1];
    if (question.role !== 'user' || answer.role !== 'assistant') continue;
    const text = answerText(answer);
    if (text) {
      history.push({ role: 'user', content: question.content }, { role: 'assistant', content: text });
    }
  }
  return history;
}
