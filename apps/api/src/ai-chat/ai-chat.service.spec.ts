import { ConfigService } from '@nestjs/config';
import { AiChatService } from './ai-chat.service';
import { ToolExecutor } from './tools/tool-executor';
import { ChatStreamEvent } from './streaming/chat-stream-event';

/** A fetch Response whose body streams `payloads` as SSE `data:` frames, one chunk each. */
function sseResponse(payloads: unknown[], { done = false } = {}) {
  const encoder = new TextEncoder();
  const frames = payloads.map(
    (p) => `data: ${typeof p === 'string' ? p : JSON.stringify(p)}\n\n`,
  );
  if (done) frames.push('data: [DONE]\n\n');
  return {
    ok: true,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    }),
  };
}

/** OpenAI streamed chunks for a reply in several text deltas. */
function openAiText(...pieces: string[]) {
  return sseResponse(
    pieces.map((content) => ({ choices: [{ delta: { content } }] })),
    { done: true },
  );
}

/** OpenAI streamed chunks for one tool call, its arguments split across chunks. */
function openAiToolCall(
  name: string,
  args: Record<string, unknown>,
  id = 'call-1',
) {
  const json = JSON.stringify(args);
  const half = Math.floor(json.length / 2);
  return sseResponse(
    [
      {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id, function: { name, arguments: '' } }],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: json.slice(0, half) } },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            delta: {
              tool_calls: [
                { index: 0, function: { arguments: json.slice(half) } },
              ],
            },
          },
        ],
      },
    ],
    { done: true },
  );
}

function geminiText(...pieces: string[]) {
  return sseResponse(
    pieces.map((text) => ({
      candidates: [{ content: { parts: [{ text }] } }],
    })),
  );
}

function geminiToolCall(name: string, args: Record<string, unknown>) {
  return sseResponse([
    {
      candidates: [
        {
          content: {
            parts: [{ functionCall: { name, args }, thoughtSignature: 'sig' }],
          },
        },
      ],
    },
  ]);
}

function fakeConfig(values: Record<string, string>) {
  return {
    get: jest.fn((key: string, fallback?: string) => values[key] ?? fallback),
  } as unknown as ConfigService;
}

async function collect(stream: AsyncIterable<ChatStreamEvent>) {
  const events: ChatStreamEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

describe('AiChatService', () => {
  let toolExecutor: { execute: jest.Mock };
  let fetchMock: jest.Mock;

  beforeEach(() => {
    toolExecutor = { execute: jest.fn() };
    fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const service = (keys: Record<string, string>) =>
    new AiChatService(
      fakeConfig(keys),
      toolExecutor as unknown as ToolExecutor,
    );

  it('answers honestly instead of calling the LLM when no API key is configured', async () => {
    const result = await service({}).chat('case-1', 'When was the first MRI?');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.toolCalls).toEqual([]);
    expect(result.referencedEventIds).toEqual([]);
    expect(result.reply).toMatch(/not configured/i);
  });

  it('returns the final reply directly when the model answers without any tool calls', async () => {
    fetchMock.mockResolvedValueOnce(
      openAiText("I don't have enough ", 'information to answer that.'),
    );

    const result = await service({ OPENAI_API_KEY: 'test-key' }).chat(
      'case-1',
      'What is the weather today?',
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).stream).toBe(true);
    expect(toolExecutor.execute).not.toHaveBeenCalled();
    expect(result.reply).toBe(
      "I don't have enough information to answer that.",
    );
    expect(result.toolCalls).toEqual([]);
  });

  it('executes a requested tool call, feeds the result back, and collects referenced event ids', async () => {
    fetchMock
      .mockResolvedValueOnce(openAiToolCall('find_events', { keyword: 'MRI' }))
      .mockResolvedValueOnce(
        openAiText('The first MRI was on 2024-01-05 (evt-1).'),
      );
    toolExecutor.execute.mockResolvedValueOnce([
      { id: 'evt-1', date: '2024-01-05', summary: 'MRI lumbar spine' },
    ]);

    const result = await service({ OPENAI_API_KEY: 'test-key' }).chat(
      'case-1',
      'When was the first MRI?',
    );

    expect(toolExecutor.execute).toHaveBeenCalledWith('case-1', 'find_events', {
      keyword: 'MRI',
    });
    expect(result.toolCalls).toEqual([
      { name: 'find_events', args: { keyword: 'MRI' } },
    ]);
    expect(result.referencedEventIds).toEqual(['evt-1']);
    expect(result.reply).toBe('The first MRI was on 2024-01-05 (evt-1).');

    // The follow-up request carries the reassembled call and its result.
    const followUp = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(followUp.messages.at(-2).tool_calls).toEqual([
      {
        id: 'call-1',
        type: 'function',
        function: { name: 'find_events', arguments: '{"keyword":"MRI"}' },
      },
    ]);
    expect(followUp.messages.at(-1)).toMatchObject({
      role: 'tool',
      tool_call_id: 'call-1',
    });
  });

  it('never exceeds the iteration cap even if the model keeps requesting tool calls', async () => {
    fetchMock.mockImplementation(async () =>
      openAiToolCall('count_events', {}),
    );
    toolExecutor.execute.mockResolvedValue({ count: 3 });

    const result = await service({ OPENAI_API_KEY: 'test-key' }).chat(
      'case-1',
      'An intentionally convoluted multi-part question',
    );

    // MAX_ITERATIONS = 4 per PRD-AI-Chat.md §3/§8 — bounds worst-case latency.
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(toolExecutor.execute).toHaveBeenCalledTimes(4);
    expect(result.reply).toMatch(/tool-call budget/i);
  });

  it('prefers Gemini over OpenAI when both keys are configured', async () => {
    fetchMock.mockResolvedValueOnce(
      geminiText('Gemini answered ', 'this one.'),
    );

    const result = await service({
      GEMINI_API_KEY: 'gemini-key',
      OPENAI_API_KEY: 'openai-key',
    }).chat('case-1', 'ping');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toContain(
      'generativelanguage.googleapis.com',
    );
    expect(fetchMock.mock.calls[0][0]).toContain(
      ':streamGenerateContent?alt=sse',
    );
    expect(result.reply).toBe('Gemini answered this one.');
  });

  it('Gemini path executes a tool call, feeds the result back, and collects referenced event ids', async () => {
    fetchMock
      .mockResolvedValueOnce(geminiToolCall('find_events', { keyword: 'MRI' }))
      .mockResolvedValueOnce(
        geminiText('The first MRI was on 2024-01-05 (evt-1).'),
      );
    toolExecutor.execute.mockResolvedValueOnce([
      { id: 'evt-1', date: '2024-01-05', summary: 'MRI lumbar spine' },
    ]);

    const result = await service({ GEMINI_API_KEY: 'gemini-key' }).chat(
      'case-1',
      'When was the first MRI?',
    );

    expect(toolExecutor.execute).toHaveBeenCalledWith('case-1', 'find_events', {
      keyword: 'MRI',
    });
    expect(result.toolCalls).toEqual([
      { name: 'find_events', args: { keyword: 'MRI' } },
    ]);
    expect(result.referencedEventIds).toEqual(['evt-1']);
    expect(result.reply).toBe('The first MRI was on 2024-01-05 (evt-1).');

    // The model's parts go back verbatim, thought signature included.
    const followUp = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(followUp.contents.at(-2).parts[0].thoughtSignature).toBe('sig');
    expect(followUp.contents.at(-1).role).toBe('user');
  });

  it('Gemini path never exceeds the iteration cap either', async () => {
    fetchMock.mockImplementation(async () =>
      geminiToolCall('count_events', {}),
    );
    toolExecutor.execute.mockResolvedValue({ count: 3 });

    const result = await service({ GEMINI_API_KEY: 'gemini-key' }).chat(
      'case-1',
      'convoluted multi-part question',
    );

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(toolExecutor.execute).toHaveBeenCalledTimes(4);
    expect(result.reply).toMatch(/tool-call budget/i);
  });

  describe('stream', () => {
    it('emits text deltas as they arrive, tool calls as they run and settle, then done', async () => {
      fetchMock
        .mockResolvedValueOnce(
          openAiToolCall('find_events', { keyword: 'MRI' }),
        )
        .mockResolvedValueOnce(
          openAiText('The first MRI ', 'was on 2024-01-05.'),
        );
      toolExecutor.execute.mockResolvedValueOnce([{ id: 'evt-1' }]);

      const events = await collect(
        service({ OPENAI_API_KEY: 'k' }).stream('case-1', 'First MRI?'),
      );

      expect(events).toEqual([
        {
          type: 'tool',
          id: 'call-1',
          name: 'find_events',
          args: { keyword: 'MRI' },
          status: 'running',
        },
        {
          type: 'tool',
          id: 'call-1',
          name: 'find_events',
          args: { keyword: 'MRI' },
          status: 'done',
        },
        { type: 'delta', text: 'The first MRI ' },
        { type: 'delta', text: 'was on 2024-01-05.' },
        {
          type: 'done',
          referencedEventIds: ['evt-1'],
          toolCalls: [{ name: 'find_events', args: { keyword: 'MRI' } }],
        },
      ]);
    });

    it('separates text from different model calls into paragraphs', async () => {
      fetchMock
        .mockResolvedValueOnce(
          sseResponse(
            [
              { choices: [{ delta: { content: 'Let me check.' } }] },
              {
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        {
                          index: 0,
                          id: 'c1',
                          function: { name: 'count_events', arguments: '{}' },
                        },
                      ],
                    },
                  },
                ],
              },
            ],
            { done: true },
          ),
        )
        .mockResolvedValueOnce(openAiText('There are 3.'));
      toolExecutor.execute.mockResolvedValueOnce({ count: 3 });

      const result = await service({ OPENAI_API_KEY: 'k' }).chat(
        'case-1',
        'How many?',
      );

      expect(result.reply).toBe('Let me check.\n\nThere are 3.');
    });

    it('marks a failing tool call as error before rethrowing', async () => {
      fetchMock.mockResolvedValueOnce(geminiToolCall('find_events', {}));
      toolExecutor.execute.mockRejectedValueOnce(new Error('db down'));

      const events: ChatStreamEvent[] = [];
      await expect(async () => {
        for await (const event of service({ GEMINI_API_KEY: 'k' }).stream(
          'case-1',
          'q',
        ))
          events.push(event);
      }).rejects.toThrow('db down');
      expect(events.map((e) => e.type === 'tool' && e.status)).toEqual([
        'running',
        'error',
      ]);
    });

    it('throws when the provider reports an error mid-stream', async () => {
      fetchMock.mockResolvedValueOnce(
        sseResponse([{ error: { message: 'overloaded' } }]),
      );

      await expect(
        collect(service({ GEMINI_API_KEY: 'k' }).stream('case-1', 'q')),
      ).rejects.toThrow(/overloaded/);
    });

    it('passes the abort signal to the provider and stops before the next tool call', async () => {
      const abort = new AbortController();
      fetchMock.mockResolvedValueOnce(
        sseResponse([
          {
            candidates: [
              {
                content: {
                  parts: [
                    { functionCall: { name: 'find_events', args: {} } },
                    { functionCall: { name: 'count_events', args: {} } },
                  ],
                },
              },
            ],
          },
        ]),
      );
      toolExecutor.execute.mockImplementationOnce(async () => {
        abort.abort();
        return [];
      });

      await expect(
        collect(
          service({ GEMINI_API_KEY: 'k' }).stream(
            'case-1',
            'q',
            [],
            abort.signal,
          ),
        ),
      ).rejects.toThrow();
      expect(fetchMock.mock.calls[0][1].signal).toBe(abort.signal);
      expect(toolExecutor.execute).toHaveBeenCalledTimes(1);
    });
  });
});
