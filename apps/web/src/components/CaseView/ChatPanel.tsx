import { useState } from 'react';
import { Box, Button, CircularProgress, Stack, TextField, Typography } from '@mui/material';
import { keyframes } from '@mui/material/styles';
import { Markdown } from '../../chat/Markdown';
import { useChatStream } from '../../chat/useChatStream';
import { useFollowScroll } from '../../chat/useFollowScroll';
import type { AssistantPart, ChatPhase, ChatMessage, ToolStatus } from '../../chat/chatState';

interface ChatPanelProps {
  caseId: string;
  onReferencedEventIds: (eventIds: string[]) => void;
}

/**
 * Streamed chat: the answer appears token by token as Markdown, with a row
 * for each case lookup the model makes along the way. Once an answer
 * completes, its referencedEventIds go to the parent CaseView, which
 * highlights them on the Body Map / Calendar panels
 * (docs/Architecture.md §7.1, §10).
 */
export function ChatPanel({ caseId, onReferencedEventIds }: ChatPanelProps) {
  const [input, setInput] = useState('');
  const { state, streaming, send, stop, retry } = useChatStream(caseId, onReferencedEventIds);
  const { boxRef, contentRef, following, jumpToLatest } = useFollowScroll(streaming);

  const submit = () => {
    if (!input.trim() || streaming) return;
    send(input);
    setInput('');
  };

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, height: '100%', minHeight: 0 }}>
      <Box sx={{ position: 'relative', flexGrow: 1, minHeight: 0 }}>
        <Box ref={boxRef} sx={{ height: '100%', overflowY: 'auto', overflowAnchor: 'none' }}>
          <Stack ref={contentRef} spacing={1} sx={{ pb: 0.5 }}>
            {state.messages.length === 0 && (
              <Typography variant="body2" color="text.secondary">
                Try: "When was the first MRI?" or "Were there any treatment gaps?"
              </Typography>
            )}
            {state.messages.map((message, i) => (
              <MessageView
                key={i}
                message={message}
                live={streaming && i === state.messages.length - 1}
              />
            ))}
            <TurnStatus phase={state.phase} notice={state.notice} onRetry={retry} />
          </Stack>
        </Box>
        {!following && (
          <Button
            size="small"
            variant="contained"
            color="inherit"
            onClick={jumpToLatest}
            sx={{
              position: 'absolute',
              bottom: 8,
              left: '50%',
              transform: 'translateX(-50%)',
              borderRadius: 4,
              bgcolor: 'background.paper',
              boxShadow: 2,
            }}
          >
            ↓ Jump to latest
          </Button>
        )}
      </Box>

      <Stack direction="row" spacing={1}>
        <TextField
          size="small"
          fullWidth
          placeholder="Ask a question about this case…"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) submit();
          }}
        />
        {streaming ? (
          <Button variant="outlined" color="inherit" onClick={stop}>
            Stop
          </Button>
        ) : (
          <Button variant="contained" onClick={submit} disabled={!input.trim()}>
            Send
          </Button>
        )}
      </Stack>
    </Box>
  );
}

function MessageView({ message, live }: { message: ChatMessage; live: boolean }) {
  if (message.role === 'user') {
    return (
      <Box
        sx={{
          alignSelf: 'flex-end',
          bgcolor: 'primary.main',
          color: 'primary.contrastText',
          px: 1.5,
          py: 1,
          borderRadius: 2,
          maxWidth: '85%',
          whiteSpace: 'pre-wrap',
        }}
      >
        <Typography variant="body2">{message.content}</Typography>
      </Box>
    );
  }

  const last = message.parts.at(-1);
  // Waiting on the model: before anything arrives, and after a lookup until it answers.
  const waiting = live && (!last || (last.kind === 'tool' && last.status !== 'running'));
  if (message.parts.length === 0 && !waiting) return null;

  return (
    <Box
      sx={{
        alignSelf: 'flex-start',
        bgcolor: 'grey.100',
        px: 1.5,
        py: 1,
        borderRadius: 2,
        maxWidth: '85%',
        minWidth: 0,
      }}
    >
      <Stack spacing={0.75}>
        {message.parts.map((part, i) => (
          <PartView key={part.kind === 'tool' ? part.id : `text-${i}`} part={part} />
        ))}
        {waiting && <Thinking />}
      </Stack>
    </Box>
  );
}

function PartView({ part }: { part: AssistantPart }) {
  if (part.kind === 'text') return <Markdown content={part.text} />;

  const details = describeArgs(part.args);
  return (
    <Stack direction="row" spacing={0.75} sx={{ alignItems: 'center', color: 'text.secondary', minWidth: 0 }}>
      <ToolStatusIcon status={part.status} />
      <Typography variant="caption" noWrap title={details || undefined}>
        {TOOL_LABELS[part.name] ?? humanize(part.name)}
        {details && ` · ${details}`}
        {part.status === 'error' && ' — failed'}
        {part.status === 'interrupted' && ' — interrupted'}
      </Typography>
    </Stack>
  );
}

function ToolStatusIcon({ status }: { status: ToolStatus }) {
  if (status === 'running') return <CircularProgress size={11} thickness={6} color="inherit" />;
  const glyph = { done: '✓', error: '✕', interrupted: '⏸' }[status];
  return (
    <Typography
      variant="caption"
      component="span"
      sx={{ width: 11, textAlign: 'center', color: status === 'error' ? 'error.main' : undefined }}
    >
      {glyph}
    </Typography>
  );
}

const pulse = keyframes`
  0%, 100% { opacity: 0.35; }
  50% { opacity: 1; }
`;

function Thinking() {
  return (
    <Typography
      variant="caption"
      color="text.secondary"
      sx={{ animation: `${pulse} 1.4s ease-in-out infinite` }}
    >
      Thinking…
    </Typography>
  );
}

/** A line under the conversation when the latest turn didn't complete. */
function TurnStatus({
  phase,
  notice,
  onRetry,
}: {
  phase: ChatPhase;
  notice: string | null;
  onRetry: () => void;
}) {
  if (phase !== 'stopped' && phase !== 'failed' && phase !== 'interrupted') return null;
  const text = phase === 'stopped' ? 'Stopped.' : notice;
  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
      <Typography variant="caption" color={phase === 'stopped' ? 'text.secondary' : 'error.main'}>
        {text}
      </Typography>
      <Button size="small" onClick={onRetry} sx={{ minWidth: 0, py: 0 }}>
        {phase === 'stopped' ? 'Ask again' : 'Retry'}
      </Button>
    </Stack>
  );
}

/** Names for the case lookups in apps/api/src/ai-chat/tools/tool-definitions.ts. */
const TOOL_LABELS: Record<string, string> = {
  find_events: 'Searching encounters',
  count_events: 'Counting encounters',
  get_event_details: 'Reading encounter details',
  get_case_statistics: 'Reading case statistics',
  find_treatment_gaps: 'Looking for treatment gaps',
  semantic_search_events: 'Searching encounter summaries',
};

function humanize(name: string): string {
  const words = name.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function describeArgs(args: Record<string, unknown>): string {
  return Object.entries(args)
    .filter(([, value]) => typeof value === 'string' || typeof value === 'number')
    .map(([key, value]) => `${key}: ${String(value)}`)
    .join(', ');
}
