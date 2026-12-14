import { memo } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Box } from '@mui/material';

const plugins = [remarkGfm];

/**
 * Assistant text as Markdown (ported from streaming-agent-console's
 * views/Markdown.tsx). Raw HTML in the source stays text (react-markdown's
 * default). Partial syntax from a half-streamed answer renders as whatever
 * it parses to so far and fills in as the rest arrives.
 */
export const Markdown = memo(function Markdown({ content }: { content: string }) {
  return (
    <Box
      sx={{
        typography: 'body2',
        overflowWrap: 'anywhere',
        '& > :first-of-type': { mt: 0 },
        '& > :last-child': { mb: 0 },
        '& p, & ul, & ol, & pre, & table': { my: 1 },
        '& ul, & ol': { pl: 2.5 },
        '& li + li': { mt: 0.25 },
        '& h1, & h2, & h3, & h4': { fontSize: '1rem', fontWeight: 600, mt: 1.5, mb: 0.5 },
        '& code': { fontFamily: 'monospace', fontSize: '0.85em', bgcolor: 'grey.200', px: 0.5, borderRadius: 0.5 },
        '& pre': { bgcolor: 'grey.200', p: 1, borderRadius: 1, overflowX: 'auto' },
        '& pre code': { bgcolor: 'transparent', p: 0 },
        '& table': { borderCollapse: 'collapse' },
        '& th, & td': { border: 1, borderColor: 'divider', px: 1, py: 0.5, textAlign: 'left' },
        '& a': { color: 'primary.main' },
      }}
    >
      <ReactMarkdown
        components={{
          a: ({ children, href }) => (
            <a href={href} rel="noreferrer noopener" target="_blank">
              {children}
            </a>
          ),
          table: ({ children }) => (
            <Box sx={{ overflowX: 'auto' }}>
              <table>{children}</table>
            </Box>
          ),
        }}
        remarkPlugins={plugins}
      >
        {content}
      </ReactMarkdown>
    </Box>
  );
});
