import React, { useState, type ReactNode } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeHighlight from 'rehype-highlight';
import { HugeiconsIcon } from '@hugeicons/react';
import { Copy01Icon, Download01Icon, PlayIcon, Tick02Icon } from '@hugeicons/core-free-icons';
import { api } from '../api';
import type { SandboxResult } from '../types';

const LANG_TO_EXT: Record<string, string> = {
  python: 'py',
  py: 'py',
  javascript: 'js',
  js: 'js',
  typescript: 'ts',
  ts: 'ts',
  tsx: 'tsx',
  jsx: 'jsx',
  html: 'html',
  css: 'css',
  json: 'json',
  xml: 'xml',
  csv: 'csv',
  sql: 'sql',
  bash: 'sh',
  sh: 'sh',
  shell: 'sh',
  powershell: 'ps1',
  ps1: 'ps1',
  c: 'c',
  cpp: 'cpp',
  'c++': 'cpp',
  java: 'java',
  markdown: 'md',
  md: 'md',
  yaml: 'yaml',
  yml: 'yml',
  txt: 'txt',
};

function extractText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join('');
  if (React.isValidElement<{ children?: ReactNode }>(node)) {
    return extractText(node.props.children);
  }
  return '';
}

const CodeBlock = React.memo(function CodeBlock({
  className,
  children,
}: {
  className?: string;
  children?: ReactNode;
}) {
  const [copied, setCopied] = useState(false);
  const [running, setRunning] = useState(false);
  const [runResult, setRunResult] = useState<SandboxResult | null>(null);
  const langMatch = /language-([\w+-]+)/.exec(className || '');
  const lang = langMatch ? langMatch[1].toLowerCase() : 'code';
  const isPython = lang === 'python' || lang === 'py';

  const getRaw = () => extractText(children).replace(/\n$/, '');

  const runCode = async () => {
    if (running) return;
    setRunning(true);
    setRunResult(null);
    try {
      const res = await api.runSandbox(getRaw());
      setRunResult(res);
    } catch (err) {
      setRunResult({
        ok: false,
        stdout: '',
        stderr: err instanceof Error ? err.message : 'Sandbox error',
        elapsed_ms: 0,
      });
    } finally {
      setRunning(false);
    }
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(getRaw());
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      /* ignore */
    }
  };

  const downloadCode = () => {
    const raw = getRaw();
    const ext = LANG_TO_EXT[lang] || 'txt';
    // Try to detect a filename comment on the first line (e.g. "# ssh_analyzer.py" or "// app.js")
    const firstLine = raw.split('\n')[0] || '';
    const fnMatch = firstLine.match(/([A-Za-z0-9_-]+\.[A-Za-z0-9]{1,6})/);
    const filename = fnMatch ? fnMatch[1] : `generated.${ext}`;
    const blob = new Blob([raw + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="md-code-block">
      <div className="md-code-header">
        <span className="md-code-lang">{lang}</span>
        <div className="md-code-actions">
          {isPython ? (
            <button
              type="button"
              className="md-code-copy md-code-run"
              disabled={running}
              onClick={runCode}
              title="Run Python in safe isolated sandbox"
            >
              <HugeiconsIcon icon={PlayIcon} size={12} strokeWidth={2.2} />
              <span>{running ? 'Running…' : 'Run'}</span>
            </button>
          ) : null}
          <button type="button" className="md-code-copy" onClick={downloadCode} title="Download file">
            <HugeiconsIcon icon={Download01Icon} size={13} strokeWidth={2} />
            <span>Download</span>
          </button>
          <button type="button" className="md-code-copy" onClick={copy}>
            <HugeiconsIcon icon={copied ? Tick02Icon : Copy01Icon} size={13} strokeWidth={2} />
            <span>{copied ? 'Copied' : 'Copy'}</span>
          </button>
        </div>
      </div>
      <pre className="md-code-pre">
        <code className={className}>{children}</code>
      </pre>
      {runResult ? (
        <div className={`sandbox-output sandbox-output--${runResult.ok ? 'ok' : 'err'}`}>
          <div className="sandbox-output-head">
            <span>{runResult.ok ? 'Sandbox Passed' : 'Sandbox Error'}</span>
            <span>{runResult.elapsed_ms}ms</span>
          </div>
          {runResult.stdout ? <pre className="sandbox-pre">{runResult.stdout}</pre> : null}
          {runResult.stderr ? <pre className="sandbox-pre sandbox-pre--err">{runResult.stderr}</pre> : null}
          {!runResult.stdout && !runResult.stderr ? (
            <pre className="sandbox-pre">(exited cleanly with no output)</pre>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

const REMARK_PLUGINS = [remarkGfm];
const REHYPE_PLUGINS = [[rehypeHighlight, { detect: false, ignoreMissing: true }] as const];
const MARKDOWN_COMPONENTS: React.ComponentProps<typeof ReactMarkdown>['components'] = {
  pre({ children }) {
    return <>{children}</>;
  },
  code({ className, children, ...props }) {
    const isBlock = Boolean(className) || String(children).includes('\n');
    if (isBlock) {
      return <CodeBlock className={className}>{children}</CodeBlock>;
    }
    return (
      <code className="md-inline-code" {...props}>
        {children}
      </code>
    );
  },
  a({ href, children }) {
    const safeHref =
      href && /^(https?:\/\/|mailto:|#|\/)/i.test(href.trim()) ? href.trim() : undefined;
    if (!safeHref) return <span>{children}</span>;
    return (
      <a href={safeHref} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    );
  },
};

const MarkdownView = React.memo(function MarkdownView({ content }: { content: string }) {
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS as never}
        components={MARKDOWN_COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});

export default MarkdownView;
