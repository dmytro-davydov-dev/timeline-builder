import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ChatHistoryTurn } from './dto/chat-message.dto';
import {
  GEMINI_TOOL_DEFINITIONS,
  GROUNDING_SYSTEM_PROMPT,
  TOOL_DEFINITIONS,
} from './tools/tool-definitions';
import { ToolExecutor } from './tools/tool-executor';
import { ChatStreamEvent } from './streaming/chat-stream-event';
import { readSse } from './streaming/sse';

const MAX_ITERATIONS = 4; // per Medical-Timeline-Phase1-Implementation-Plan.md §5

const NOT_CONFIGURED_REPLY =
  'AI chat is not configured yet — set GEMINI_API_KEY or OPENAI_API_KEY in the API environment to enable grounded Q&A.';
const BUDGET_EXCEEDED_REPLY =
  "I wasn't able to reach a grounded answer within the tool-call budget for this question — try narrowing it.";

export interface ChatResponse {
  reply: string;
  referencedEventIds: string[];
  toolCalls: { name: string; args: Record<string, unknown> }[];
}

interface PendingToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/**
 * One conversation with an LLM provider. `step` streams a single model call:
 * it yields answer text as it arrives and returns the tool calls the model
 * requested (none means the answer is final). `addToolResults` feeds the
 * executed calls back before the next step.
 */
interface ProviderSession {
  step(): AsyncGenerator<string, PendingToolCall[]>;
  addToolResults(results: { call: PendingToolCall; result: unknown }[]): void;
}

/**
 * Tool-calling orchestrator: send message + tool schemas to the LLM,
 * execute requested tool calls, feed results back, repeat until a final
 * answer or MAX_ITERATIONS (docs/Architecture.md §10).
 *
 * `stream` is the orchestrator itself and emits the turn as it happens —
 * answer text token by token, each tool call as it starts and settles — for
 * the SSE endpoint. `chat` collects the same stream into one response.
 *
 * If no LLM provider key is configured, responds honestly that AI chat is
 * unavailable rather than fabricating an answer — consistent with the
 * grounding rule this module exists to enforce.
 */
@Injectable()
export class AiChatService {
  constructor(
    private readonly config: ConfigService,
    private readonly toolExecutor: ToolExecutor,
  ) {}

  async chat(
    caseId: string,
    message: string,
    history: ChatHistoryTurn[] = [],
  ): Promise<ChatResponse> {
    let reply = '';
    for await (const event of this.stream(caseId, message, history)) {
      if (event.type === 'delta') {
        reply += event.text;
      } else if (event.type === 'done') {
        return {
          reply,
          referencedEventIds: event.referencedEventIds,
          toolCalls: event.toolCalls,
        };
      }
    }
    throw new Error('Chat stream ended without completing');
  }

  /**
   * Streams one chat turn. Provider and tool failures are thrown (after any
   * output already yielded); `signal` aborts the in-flight provider request
   * and stops before the next tool call.
   */
  async *stream(
    caseId: string,
    message: string,
    history: ChatHistoryTurn[] = [],
    signal?: AbortSignal,
  ): AsyncGenerator<ChatStreamEvent> {
    const session = this.openSession(message, history, signal);
    if (!session) {
      yield { type: 'delta', text: NOT_CONFIGURED_REPLY };
      yield { type: 'done', referencedEventIds: [], toolCalls: [] };
      return;
    }

    const toolCallLog: { name: string; args: Record<string, unknown> }[] = [];
    const referencedEventIds = new Set<string>();
    let wroteText = false;

    // Text from separate model calls is separate paragraphs, not one run-on sentence.
    const paragraph = (text: string, firstInStep: boolean) =>
      firstInStep && wroteText ? `\n\n${text}` : text;

    for (let i = 0; i < MAX_ITERATIONS; i++) {
      const step = session.step();
      let firstInStep = true;
      let next = await step.next();
      while (!next.done) {
        if (next.value) {
          yield { type: 'delta', text: paragraph(next.value, firstInStep) };
          firstInStep = false;
          wroteText = true;
        }
        next = await step.next();
      }

      const calls = next.value;
      if (calls.length === 0) {
        yield {
          type: 'done',
          referencedEventIds: [...referencedEventIds],
          toolCalls: toolCallLog,
        };
        return;
      }

      const results: { call: PendingToolCall; result: unknown }[] = [];
      for (const call of calls) {
        signal?.throwIfAborted();
        toolCallLog.push({ name: call.name, args: call.args });
        yield { type: 'tool', ...call, status: 'running' };

        let result: unknown;
        try {
          result = await this.toolExecutor.execute(
            caseId,
            call.name,
            call.args,
          );
        } catch (err) {
          yield { type: 'tool', ...call, status: 'error' };
          throw err;
        }
        this.collectEventIds(result, referencedEventIds);
        yield { type: 'tool', ...call, status: 'done' };
        results.push({ call, result });
      }
      session.addToolResults(results);
    }

    yield { type: 'delta', text: paragraph(BUDGET_EXCEEDED_REPLY, true) };
    yield {
      type: 'done',
      referencedEventIds: [...referencedEventIds],
      toolCalls: toolCallLog,
    };
  }

  private openSession(
    message: string,
    history: ChatHistoryTurn[],
    signal?: AbortSignal,
  ): ProviderSession | null {
    // Gemini takes priority when both keys happen to be set — the resolved
    // Open Question in docs/PRD-AI-Chat.md §11 (Architecture.md §16).
    const geminiKey = this.config.get<string>('GEMINI_API_KEY');
    if (geminiKey) {
      return this.geminiSession(geminiKey, message, history, signal);
    }

    const openAiKey = this.config.get<string>('OPENAI_API_KEY');
    if (openAiKey) {
      return this.openAiSession(openAiKey, message, history, signal);
    }

    return null;
  }

  private openAiSession(
    apiKey: string,
    message: string,
    history: ChatHistoryTurn[],
    signal?: AbortSignal,
  ): ProviderSession {
    const messages: Array<Record<string, unknown>> = [
      { role: 'system', content: GROUNDING_SYSTEM_PROMPT },
      ...history.map((turn) => ({ role: turn.role, content: turn.content })),
      { role: 'user', content: message },
    ];
    const model = this.config.get<string>('OPENAI_MODEL', 'gpt-4o-mini');

    return {
      async *step() {
        const response = await fetch(
          'https://api.openai.com/v1/chat/completions',
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
              model,
              messages,
              tools: TOOL_DEFINITIONS,
              stream: true,
            }),
            signal,
          },
        );
        if (!response.ok || !response.body) {
          const text = await response.text();
          throw new Error(
            `OpenAI request failed (${response.status}): ${text}`,
          );
        }

        // Tool calls arrive as fragments keyed by `index`: the id and name
        // once, the JSON arguments spread over many chunks.
        let content = '';
        const toolCalls = new Map<
          number,
          { id: string; name: string; arguments: string }
        >();

        for await (const frame of readSse(response.body)) {
          if (frame.data === '[DONE]') break;
          const chunk = JSON.parse(frame.data) as OpenAiChunk;
          if (chunk.error) {
            throw new Error(
              `OpenAI stream failed: ${chunk.error.message ?? 'unknown error'}`,
            );
          }
          const delta = chunk.choices?.[0]?.delta;
          if (!delta) continue;

          if (delta.content) {
            content += delta.content;
            yield delta.content;
          }
          for (const fragment of delta.tool_calls ?? []) {
            const call = toolCalls.get(fragment.index) ?? {
              id: '',
              name: '',
              arguments: '',
            };
            if (fragment.id) call.id = fragment.id;
            if (fragment.function?.name) call.name += fragment.function.name;
            if (fragment.function?.arguments)
              call.arguments += fragment.function.arguments;
            toolCalls.set(fragment.index, call);
          }
        }

        if (toolCalls.size === 0) return [];

        const calls = [...toolCalls.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, call]) => call);
        messages.push({
          role: 'assistant',
          content: content || null,
          tool_calls: calls.map((call) => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
          })),
        });
        return calls.map((call) => ({
          id: call.id,
          name: call.name,
          args: parseArgs(call.arguments),
        }));
      },

      addToolResults(results) {
        for (const { call, result } of results) {
          messages.push({
            role: 'tool',
            tool_call_id: call.id,
            content: JSON.stringify(result),
          });
        }
      },
    };
  }

  private geminiSession(
    apiKey: string,
    message: string,
    history: ChatHistoryTurn[],
    signal?: AbortSignal,
  ): ProviderSession {
    // Gemini's `contents` array has no separate system-message role — the
    // grounding prompt goes in the request's top-level `systemInstruction`
    // instead, and history maps assistant → 'model'.
    const contents: Array<Record<string, unknown>> = [
      ...history.map((turn) => ({
        role: turn.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: turn.content }],
      })),
      { role: 'user', parts: [{ text: message }] },
    ];
    // 'gemini-flash-lite-latest' rather than a pinned version: this key's
    // project has $0/zero free-tier quota on gemini-2.0-flash/2.5-flash
    // (confirmed via a live 429 RESOURCE_EXHAUSTED with "limit: 0"), and the
    // "-latest" alias is what actually has quota available on this account.
    const model = this.config.get<string>(
      'GEMINI_MODEL',
      'gemini-flash-lite-latest',
    );
    // Gemini function calls carry no id; the browser needs one to settle the right row.
    let callCounter = 0;

    return {
      async *step() {
        const response = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${model}:streamGenerateContent?alt=sse&key=${apiKey}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: GROUNDING_SYSTEM_PROMPT }] },
              contents,
              tools: [{ functionDeclarations: GEMINI_TOOL_DEFINITIONS }],
            }),
            signal,
          },
        );
        if (!response.ok || !response.body) {
          const text = await response.text();
          throw new Error(
            `Gemini request failed (${response.status}): ${text}`,
          );
        }

        // Every part is kept verbatim for the follow-up request: function
        // calls from thinking models carry a `thoughtSignature` Gemini
        // expects back.
        const parts: GeminiPart[] = [];
        for await (const frame of readSse(response.body)) {
          const chunk = JSON.parse(frame.data) as GeminiChunk;
          if (chunk.error) {
            throw new Error(
              `Gemini stream failed: ${chunk.error.message ?? 'unknown error'}`,
            );
          }
          for (const part of chunk.candidates?.[0]?.content?.parts ?? []) {
            parts.push(part);
            if (part.text && !part.thought) yield part.text;
          }
        }

        const functionCalls = parts.filter((p) => p.functionCall);
        if (functionCalls.length === 0) return [];

        contents.push({ role: 'model', parts });
        return functionCalls.map((part) => ({
          id: `call-${++callCounter}`,
          name: part.functionCall?.name ?? '',
          args: part.functionCall?.args ?? {},
        }));
      },

      addToolResults(results) {
        // This API version rejects role 'function' ("Role 'function' is not
        // supported... use SYSTEM, USER, MODEL, ...", confirmed via a live
        // 400) despite older Gemini docs describing that role — function
        // responses go back under 'user' instead.
        contents.push({
          role: 'user',
          parts: results.map(({ call, result }) => ({
            functionResponse: { name: call.name, response: { result } },
          })),
        });
      },
    };
  }

  private collectEventIds(result: unknown, into: Set<string>) {
    if (Array.isArray(result)) {
      for (const item of result) {
        if (item && typeof item === 'object' && 'id' in item) {
          into.add(String((item as { id: unknown }).id));
        }
      }
    } else if (result && typeof result === 'object' && 'id' in result) {
      into.add(String((result as { id: unknown }).id));
    }
  }
}

interface OpenAiChunk {
  error?: { message?: string };
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
}

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: { name: string; args?: Record<string, unknown> };
}

interface GeminiChunk {
  error?: { message?: string };
  candidates?: Array<{ content?: { parts?: GeminiPart[] } }>;
}

function parseArgs(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw || '{}');
    return parsed && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
