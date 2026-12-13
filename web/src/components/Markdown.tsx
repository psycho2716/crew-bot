import { Children, memo, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MentionInline } from './MentionText';

function mentionChildren(children: ReactNode): ReactNode {
  return Children.map(children, (child) => (typeof child === 'string' ? <MentionInline text={child} /> : child));
}

const components: Components = {
  a: ({ node: _n, children, ...props }) => <a {...props} target="_blank" rel="noreferrer noopener">{mentionChildren(children)}</a>,
  p: ({ node: _n, children, ...props }) => <p {...props}>{mentionChildren(children)}</p>,
  li: ({ node: _n, children, ...props }) => <li {...props}>{mentionChildren(children)}</li>,
  blockquote: ({ node: _n, children, ...props }) => <blockquote {...props}>{mentionChildren(children)}</blockquote>,
  h1: ({ node: _n, children, ...props }) => <h1 {...props}>{mentionChildren(children)}</h1>,
  h2: ({ node: _n, children, ...props }) => <h2 {...props}>{mentionChildren(children)}</h2>,
  h3: ({ node: _n, children, ...props }) => <h3 {...props}>{mentionChildren(children)}</h3>,
  h4: ({ node: _n, children, ...props }) => <h4 {...props}>{mentionChildren(children)}</h4>,
  h5: ({ node: _n, children, ...props }) => <h5 {...props}>{mentionChildren(children)}</h5>,
  h6: ({ node: _n, children, ...props }) => <h6 {...props}>{mentionChildren(children)}</h6>,
  strong: ({ node: _n, children, ...props }) => <strong {...props}>{mentionChildren(children)}</strong>,
  em: ({ node: _n, children, ...props }) => <em {...props}>{mentionChildren(children)}</em>,
  del: ({ node: _n, children, ...props }) => <del {...props}>{mentionChildren(children)}</del>,
  td: ({ node: _n, children, ...props }) => <td {...props}>{mentionChildren(children)}</td>,
  th: ({ node: _n, children, ...props }) => <th {...props}>{mentionChildren(children)}</th>,
  table: ({ node: _n, ...props }) => (
    <div className="md-table"><table {...props} /></div>
  ),
};

/** Assistant message markdown: paragraphs, lists, blockquotes, inline code, code blocks (screen 02), tables. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>{text}</ReactMarkdown>
    </div>
  );
});
