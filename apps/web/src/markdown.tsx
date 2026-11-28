import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

/** Model output as GitHub-flavored Markdown. Raw HTML stays inert; links open in a new tab. */
export function MessageMarkdown({ children }: { children: string }) {
  return (
    <Markdown
      remarkPlugins={[remarkGfm]}
      components={{
        a: ({ node: _node, ...props }) => (
          <a {...props} target="_blank" rel="noreferrer noopener" />
        ),
      }}
    >
      {children}
    </Markdown>
  );
}
