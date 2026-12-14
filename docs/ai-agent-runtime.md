# AI Agent Runtime — How the "Ask AI" Chat Is Wired

> 🗺️ [[MOC|Map of Content]]

**Status:** Describes the current implementation
**Date:** 2026-11-25
**Related docs:** [[PRD-AI-Chat]] (requirements), [[Architecture]] §10 (design), [[AI-Chat-Spot-Check]] (manual verification)

## 1. TL;DR

- The chat is **not a fake API**. The backend calls a real LLM (**Gemini** or **OpenAI**) over HTTPS and uses **tool calling** to query the real case data in the database.
- The LLM never sees the database directly. It asks for tools, the backend runs them through `MedicalEventsService`, and the results go back to the model. A grounding system prompt forbids the model from stating facts that didn't come from a tool result.
- **If neither `GEMINI_API_KEY` nor `OPENAI_API_KEY` is set**, the endpoint returns a fixed "AI chat is not configured yet" message instead of making up an answer.
- The only stub is `semantic_search_events`: it's a plain keyword/LIKE search, not vector search, and the code says so.

## 2. Component Diagram

```mermaid
flowchart LR
    subgraph WEB["🖥️ apps/web (React + MUI)"]
        BTN["SharedToolbar<br/><i>'Ask AI about this case'</i>"]
        PAGE["CaseViewPage<br/>chatOpen state + Drawer"]
        PANEL["ChatPanel<br/>history in local state"]
        HOOK["useChat(caseId)<br/>React Query mutation"]
        VIEWS["Body Map + Calendar<br/>highlighted events"]
        BTN -- onOpenChat --> PAGE
        PAGE -- renders --> PANEL
        PANEL -- mutateAsync --> HOOK
        PANEL -- onReferencedEventIds --> PAGE
        PAGE -- highlight ids --> VIEWS
    end

    subgraph API["⚙️ apps/api (NestJS) — AiChatModule"]
        CTRL["AiChatController<br/>POST /cases/:caseId/chat"]
        SVC["AiChatService<br/>tool-calling loop<br/>(max 4 iterations)"]
        DEFS["tool-definitions.ts<br/>schemas + GROUNDING_SYSTEM_PROMPT"]
        EXEC["ToolExecutor<br/>tool name → service call"]
        CTRL --> SVC
        SVC -. uses .-> DEFS
        SVC -- execute(caseId, name, args) --> EXEC
    end

    subgraph DATA["🗄️ MedicalEventsModule"]
        MES["MedicalEventsService"]
        DB[("Database<br/>medical events")]
        MES --> DB
    end

    subgraph LLM["☁️ LLM provider (one of)"]
        GEM["Google Gemini<br/>generateContent<br/><i>priority 1</i>"]
        OAI["OpenAI<br/>chat/completions<br/><i>priority 2</i>"]
    end

    HOOK -- "HTTP POST {message, history}" --> CTRL
    CTRL -- "{reply, referencedEventIds, toolCalls}" --> HOOK
    EXEC --> MES
    SVC <-- "fetch() + tool schemas" --> GEM
    SVC <-- "fetch() + tool schemas" --> OAI
```

## 3. Request Lifecycle (Sequence)

```mermaid
sequenceDiagram
    autonumber
    actor U as User
    participant CP as ChatPanel
    participant API as AiChatController
    participant S as AiChatService
    participant L as LLM (Gemini / OpenAI)
    participant T as ToolExecutor
    participant M as MedicalEventsService

    U->>CP: Types question, presses Send
    CP->>API: POST /cases/:caseId/chat {message, history}
    API->>S: chat(caseId, message, history)

    alt No API key configured
        S-->>API: "AI chat is not configured yet…"
    else Key present (Gemini preferred)
        loop up to MAX_ITERATIONS = 4
            S->>L: system prompt + history + message + tool schemas
            alt Model asks for tool calls
                L-->>S: tool_calls / functionCall parts
                S->>T: execute(caseId, name, args)
                T->>M: findByFilters / getStatistics / findTreatmentGaps …
                M-->>T: rows from DB
                T-->>S: result (event ids collected)
                S->>L: tool results appended to conversation
            else Model returns final text
                L-->>S: grounded answer
            end
        end
        S-->>API: {reply, referencedEventIds, toolCalls}
    end

    API-->>CP: JSON response
    CP->>CP: Append assistant turn to history
    CP->>U: Show reply + highlight referenced events in Body Map / Calendar
```

## 4. Frontend

| Step | Where | What happens |
|---|---|---|
| Open | `apps/web/src/components/CaseView/SharedToolbar.tsx:185` | The "Ask AI about this case" button calls `onOpenChat`. |
| Drawer | `apps/web/src/pages/CaseViewPage.tsx:205`, `:286` | `setChatOpen(true)` opens a Drawer that renders `<ChatPanel>`. |
| Chat UI | `apps/web/src/components/CaseView/ChatPanel.tsx` | Keeps the conversation `history` in local React state. On Send, it calls `useChat(caseId).mutateAsync({ message, history })`, appends the reply, and passes `referencedEventIds` up to the page. |
| HTTP | `apps/web/src/api/cases.ts:153` (`useChat`) | A React Query mutation that sends `POST /cases/:caseId/chat` through the shared axios `apiClient`. |
| Highlight | `CaseViewPage` | Uses the returned event ids to highlight matching events in the Body Map and Calendar panels. |

History lives only in the browser. Closing the page loses it, and the server stores no chat state; the client sends the whole history with each request.

## 5. Backend (`apps/api/src/ai-chat/`)

### 5.1 Files

| File | Role |
|---|---|
| `ai-chat.module.ts` | Imports `MedicalEventsModule` and registers the controller, `AiChatService` and `ToolExecutor`. |
| `ai-chat.controller.ts` | `POST cases/:caseId/chat` checks the body against `ChatMessageDto` and calls `AiChatService.chat()`. |
| `dto/chat-message.dto.ts` | `message: string`, optional `history: { role: 'user' \| 'assistant', content }[]`. |
| `ai-chat.service.ts` | Picks the provider, runs the tool-calling loop, collects referenced event ids. |
| `tools/tool-definitions.ts` | Tool schemas in OpenAI format (`TOOL_DEFINITIONS`) and Gemini format (`GEMINI_TOOL_DEFINITIONS`), plus `GROUNDING_SYSTEM_PROMPT`. |
| `tools/tool-executor.ts` | Maps each tool name to a `MedicalEventsService` method. |
| `*.spec.ts` | Unit tests for the service and executor (external calls mocked). |

### 5.2 Provider selection

```
GEMINI_API_KEY set?  ── yes ──▶ Gemini   (model: GEMINI_MODEL, default "gemini-flash-lite-latest")
        │ no
OPENAI_API_KEY set?  ── yes ──▶ OpenAI   (model: OPENAI_MODEL, default "gpt-4o-mini")
        │ no
        ▼
Fixed reply: "AI chat is not configured yet — set GEMINI_API_KEY or OPENAI_API_KEY…"
```

Both providers are called with plain `fetch`. No SDKs are used.

| Provider | Endpoint | Notes |
|---|---|---|
| Gemini | `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent?key=…` | The grounding prompt goes in `systemInstruction`. Assistant turns map to role `model`. Function responses go back under role `user`, because this API version rejects role `function`. |
| OpenAI | `https://api.openai.com/v1/chat/completions` | The grounding prompt is the first `system` message. Tool results go back as `role: 'tool'` messages with the matching `tool_call_id`. |

### 5.3 The tool-calling loop

For up to `MAX_ITERATIONS = 4` rounds:

1. Send the conversation and tool schemas to the LLM.
2. If the response has **no tool calls**, return its text as the final `reply`.
3. Otherwise, run each requested tool with `ToolExecutor.execute(caseId, name, args)`, record it in `toolCalls`, collect the `id` of every returned event into `referencedEventIds`, and append the results to the conversation.
4. Repeat.

If the loop runs out of rounds, the reply is: *"I wasn't able to reach a grounded answer within the tool-call budget for this question — try narrowing it."*

Response shape:

```ts
interface ChatResponse {
  reply: string;                 // final model text
  referencedEventIds: string[];  // ids of events returned by any tool → UI highlight
  toolCalls: { name: string; args: Record<string, unknown> }[]; // audit trail
}
```

### 5.4 Tools

All tools are scoped to the `caseId` from the URL, so the model can't reach other cases.

| Tool | Backed by | Purpose |
|---|---|---|
| `find_events` | `MedicalEventsService.findByFilters` | Events matching `dateFrom`, `dateTo`, `provider`, `bodyPart`, `medicineType`, `recordType`, `keyword`. |
| `count_events` | `findByFilters` (count only) | Same filters, returns only the count. |
| `get_event_details` | single-event lookup | Full record for one `eventId`. |
| `get_case_statistics` | statistics query | Totals and breakdowns for the case. |
| `find_treatment_gaps` | treatment-gap query | Gaps between visits, with an optional `thresholdDays`. |
| `semantic_search_events` | `findByFilters({ q })` | **Phase 1 stub:** keyword/LIKE match, not real semantic search. |

> ⚠️ The tool argument `keyword` maps to the DTO field `q`. Passing `keyword` straight through used to switch the filter off silently and return every event. `ToolExecutor.toFilters` handles the mapping.

### 5.5 Grounding prompt (summary)

1. Never state a fact about the case that didn't come from a tool result. If no tool covers the question, say so.
2. Always call a tool before answering a factual question about events, counts, dates, gaps or statistics.
3. `semantic_search_events` is only a keyword match, so don't overstate how precise it is.
4. Include event ids when referencing specific events so the UI can highlight them.

## 6. Configuration

| Variable | Required | Default | Notes |
|---|---|---|---|
| `GEMINI_API_KEY` | one of the two | — | Takes priority when both are set. |
| `OPENAI_API_KEY` | one of the two | — | Used only if there's no Gemini key. |
| `GEMINI_MODEL` | no | `gemini-flash-lite-latest` | The `-latest` alias is used because pinned 2.x models had zero free-tier quota on this project's key. |
| `OPENAI_MODEL` | no | `gpt-4o-mini` | |

`ConfigModule.forRoot({ isGlobal: true })` reads a `.env` file from the API process's working directory, plus real environment variables. In the repo's root `.env`, both keys are currently **empty**, so the chat replies with the "not configured" message until a key is set. After setting one, restart the API.

## 7. What's Real vs. Stubbed

| Part | Status |
|---|---|
| LLM calls | ✅ Real (Gemini / OpenAI over HTTPS) once a key is set |
| Case data in answers | ✅ Real, from the database through `MedicalEventsService` |
| Event highlighting | ✅ Real, driven by `referencedEventIds` |
| `semantic_search_events` | 🟡 Stub: keyword/LIKE match |
| No key configured | ⚪ Fixed "not configured" message, never a fabricated answer |
| Streaming responses | ❌ Not implemented; the reply arrives all at once |
| Server-side chat history | ❌ Not stored; the client resends history each time |
| Unit tests | Mock `fetch` and services, which affects tests only |
