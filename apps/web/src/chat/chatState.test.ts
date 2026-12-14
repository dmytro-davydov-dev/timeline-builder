import { describe, expect, it } from 'vitest';

import type { ChatAction, ChatState, ChatStreamEvent } from './chatState';

import { chatReducer, decodeChatFrame, initialChatState, toHistory } from './chatState';

const run = (...actions: ChatAction[]): ChatState => actions.reduce(chatReducer, initialChatState);
const ev = (event: ChatStreamEvent): ChatAction => ({ type: 'event', event });
const delta = (text: string) => ev({ type: 'delta', text });
const tool = (status: 'running' | 'done' | 'error', id = 'c1') =>
  ev({ type: 'tool', id, name: 'find_events', args: { keyword: 'MRI' }, status });
const done = ev({ type: 'done', referencedEventIds: ['e1'], toolCalls: [] });
const send = (text: string): ChatAction => ({ type: 'send', text });

describe('chatReducer', () => {
  it('appends streamed deltas to one text part', () => {
    const state = run(send('First MRI?'), delta('The first '), delta('MRI was in May.'), done);
    expect(state.phase).toBe('completed');
    expect(state.messages).toEqual([
      { role: 'user', content: 'First MRI?' },
      { role: 'assistant', parts: [{ kind: 'text', text: 'The first MRI was in May.' }] },
    ]);
  });

  it('settles a tool row in place and starts new text after it', () => {
    const state = run(send('q'), delta('Let me check.'), tool('running'), tool('done'), delta('Found it.'));
    const answer = state.messages[1];
    expect(answer.role === 'assistant' && answer.parts).toEqual([
      { kind: 'text', text: 'Let me check.' },
      { kind: 'tool', id: 'c1', name: 'find_events', args: { keyword: 'MRI' }, status: 'done' },
      { kind: 'text', text: 'Found it.' },
    ]);
  });

  it('ignores a second question while a turn is streaming', () => {
    const state = run(send('one'), send('two'));
    expect(state.messages).toHaveLength(2);
  });

  it('keeps partial output on stop, and marks running tools interrupted', () => {
    const state = run(send('q'), delta('Partial'), tool('running'), { type: 'end', reason: 'stopped', failure: null });
    expect(state.phase).toBe('stopped');
    expect(state.notice).toBeNull();
    const answer = state.messages[1];
    expect(answer.role === 'assistant' && answer.parts.map((p) => (p.kind === 'tool' ? p.status : p.text))).toEqual([
      'Partial',
      'interrupted',
    ]);
  });

  it('never treats a stream that closes without done as success', () => {
    expect(run(send('q'), delta('Half'), { type: 'end', reason: 'eof', failure: null }).phase).toBe('interrupted');
  });

  it('calls a connection that broke before anything arrived failed, and one that broke later interrupted', () => {
    const before = run(send('q'), { type: 'end', reason: 'dropped', failure: new TypeError('fetch failed') });
    expect(before.phase).toBe('failed');
    const later = run(send('q'), delta('Half'), { type: 'end', reason: 'dropped', failure: null });
    expect(later.phase).toBe('interrupted');
    expect(run(send('q'), { type: 'end', reason: 'stalled', failure: null }).notice).toMatch(/silent/);
  });

  it('keeps the outcome done or error set when the socket closes afterwards', () => {
    expect(run(send('q'), done, { type: 'end', reason: 'eof', failure: null }).phase).toBe('completed');
    const failed = run(send('q'), ev({ type: 'error', message: 'Provider failed' }), {
      type: 'end',
      reason: 'eof',
      failure: null,
    });
    expect(failed.phase).toBe('failed');
    expect(failed.notice).toBe('Provider failed');
  });

  it('drops frames that arrive after the turn settled', () => {
    const state = run(send('q'), delta('A'), { type: 'end', reason: 'stopped', failure: null }, delta('late'));
    const answer = state.messages[1];
    expect(answer.role === 'assistant' && answer.parts).toEqual([{ kind: 'text', text: 'A' }]);
  });

  it('retry replaces the unfinished answer and streams again', () => {
    const state = run(send('q'), delta('Half'), { type: 'end', reason: 'eof', failure: null }, { type: 'retry' });
    expect(state.phase).toBe('streaming');
    expect(state.messages).toEqual([
      { role: 'user', content: 'q' },
      { role: 'assistant', parts: [] },
    ]);
  });
});

describe('toHistory', () => {
  it('sends answered questions and leaves out ones without answer text', () => {
    const state = run(
      send('one'),
      delta('Answer one'),
      done,
      send('two'),
      tool('running'),
      { type: 'end', reason: 'stopped', failure: null },
      send('three'),
    );
    expect(toHistory(state.messages)).toEqual([
      { role: 'user', content: 'one' },
      { role: 'assistant', content: 'Answer one' },
    ]);
  });
});

describe('decodeChatFrame', () => {
  it('decodes each event type', () => {
    expect(decodeChatFrame({ event: 'delta', data: '{"type":"delta","text":"Hi"}' })).toEqual({ type: 'delta', text: 'Hi' });
    expect(
      decodeChatFrame({
        event: 'done',
        data: '{"type":"done","referencedEventIds":["e1",2],"toolCalls":[]}',
      }),
    ).toEqual({ type: 'done', referencedEventIds: ['e1'], toolCalls: [] });
  });

  it('drops keep-alives, unknown events and malformed payloads', () => {
    expect(decodeChatFrame({ event: '', data: '' })).toBeNull();
    expect(decodeChatFrame({ event: 'metadata', data: '{}' })).toBeNull();
    expect(decodeChatFrame({ event: 'delta', data: '{not json' })).toBeNull();
    expect(decodeChatFrame({ event: 'tool', data: '{"id":"c1","name":"x","status":"weird"}' })).toBeNull();
  });
});
