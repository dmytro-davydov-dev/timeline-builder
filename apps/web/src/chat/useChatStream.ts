import { useCallback, useEffect, useLayoutEffect, useReducer, useRef } from 'react';
import { streamChat } from '../api/sse';
import type { ChatTurn } from '../types';
import { chatReducer, decodeChatFrame, initialChatState, toHistory } from './chatState';
import { consumeStream, type AbortReason } from './stream';

/**
 * One case's streamed chat. `send` asks a question and streams the answer
 * into `state`; `stop` keeps what arrived and closes the connection, which
 * cancels the provider request on the API; `retry` re-asks the latest
 * question after a turn that didn't complete. `onReferencedEventIds` gets
 * the events a completed answer was grounded in.
 *
 * Unmounting aborts the stream as `superseded`: nobody is listening, so
 * nothing is recorded.
 */
export function useChatStream(caseId: string, onReferencedEventIds: (eventIds: string[]) => void) {
  const [state, dispatch] = useReducer(chatReducer, initialChatState);
  const abortRef = useRef<AbortController | null>(null);
  const onReferencedRef = useRef(onReferencedEventIds);

  useLayoutEffect(() => {
    onReferencedRef.current = onReferencedEventIds;
  }, [onReferencedEventIds]);

  useEffect(
    () => () => {
      abortRef.current?.abort('superseded' satisfies AbortReason);
    },
    [],
  );

  const run = useCallback(
    async (message: string, history: ChatTurn[]) => {
      const abort = new AbortController();
      abortRef.current = abort;
      const result = await consumeStream(
        (signal) => streamChat(caseId, { message, history }, signal),
        abort,
        (frame) => {
          const event = decodeChatFrame(frame);
          if (!event) return;
          dispatch({ type: 'event', event });
          if (event.type === 'done') onReferencedRef.current(event.referencedEventIds);
        },
      );
      if (abortRef.current === abort) abortRef.current = null;
      if (result.reason !== 'superseded') {
        dispatch({ type: 'end', reason: result.reason, failure: result.failure });
      }
    },
    [caseId],
  );

  const streaming = state.phase === 'streaming';

  const send = useCallback(
    (text: string) => {
      const message = text.trim();
      if (!message || streaming) return;
      const history = toHistory(state.messages);
      dispatch({ type: 'send', text: message });
      void run(message, history);
    },
    [run, state.messages, streaming],
  );

  const retry = useCallback(() => {
    const question = state.messages.at(-2);
    if (streaming || question?.role !== 'user') return;
    const history = toHistory(state.messages.slice(0, -2));
    dispatch({ type: 'retry' });
    void run(question.content, history);
  }, [run, state.messages, streaming]);

  const stop = useCallback(() => {
    abortRef.current?.abort('stopped' satisfies AbortReason);
  }, []);

  return { state, streaming, send, stop, retry };
}
