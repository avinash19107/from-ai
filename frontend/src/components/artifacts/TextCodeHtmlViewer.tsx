import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';

const MarkdownView = lazy(() => import('../MarkdownView'));

interface TextCodeHtmlViewerProps {
  blob: Blob;
  filename: string;
  format: string;
  onDownload: () => void;
}

export default function TextCodeHtmlViewer({ blob, filename, format, onDownload }: TextCodeHtmlViewerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const fmt = format.toLowerCase().replace(/^\./, '');
  const isImage = ['png', 'jpg', 'jpeg', 'webp'].includes(fmt);
  const isSvg = fmt === 'svg';
  const isHtml = fmt === 'html' || fmt === 'htm';
  const isMd = fmt === 'md' || fmt === 'markdown';
  const isJson = fmt === 'json';

  const [textContent, setTextContent] = useState('');
  const [imgUrl, setImgUrl] = useState('');
  const [mode, setMode] = useState<'rendered' | 'source'>('rendered');
  const [zoom, setZoom] = useState(1);
  const [copied, setCopied] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    let createdUrl = '';

    if (isImage || isSvg) {
      createdUrl = URL.createObjectURL(blob);
      setImgUrl(createdUrl);
      if (isSvg) {
        blob
          .text()
          .then(t => {
            if (!cancelled) setTextContent(t);
          })
          .catch(() => {});
      }
      setLoading(false);
    } else {
      blob
        .text()
        .then(txt => {
          if (!cancelled) {
            setTextContent(txt);
            setLoading(false);
          }
        })
        .catch(err => {
          if (!cancelled) {
            setError(err instanceof Error ? err.message : `Unable to read ${filename}`);
            setLoading(false);
          }
        });
    }

    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [blob, filename, isImage, isSvg]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(document.fullscreenElement === rootRef.current);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const formattedJson = useMemo(() => {
    if (!isJson || !textContent) return textContent;
    try {
      return JSON.stringify(JSON.parse(textContent), null, 2);
    } catch {
      return textContent;
    }
  }, [isJson, textContent]);

  const toggleFullscreen = () => {
    if (!rootRef.current) return;
    if (document.fullscreenElement === rootRef.current) {
      document.exitFullscreen().catch(() => {});
    } else {
      rootRef.current.requestFullscreen().catch(() => {});
    }
  };

  const handleCopy = async () => {
    if (!textContent) return;
    await navigator.clipboard.writeText(isJson ? formattedJson : textContent).catch(() => {});
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div className="viewer-shell" ref={rootRef}>
      <div className="viewer-toolbar">
        <div className="viewer-toolbar-group">
          {isHtml || isMd || isSvg ? (
            <>
              <button
                type="button"
                className={`viewer-btn${mode === 'rendered' ? ' viewer-btn--active' : ''}`}
                onClick={() => setMode('rendered')}
              >
                Preview
              </button>
              <button
                type="button"
                className={`viewer-btn${mode === 'source' ? ' viewer-btn--active' : ''}`}
                onClick={() => setMode('source')}
              >
                Source
              </button>
            </>
          ) : null}
          {isImage || (isSvg && mode === 'rendered') ? (
            <>
              <button type="button" className="viewer-btn" onClick={() => setZoom(z => Math.max(0.4, Number((z - 0.15).toFixed(2))))}>
                −
              </button>
              <span className="viewer-zoom-readout">{Math.round(zoom * 100)}%</span>
              <button type="button" className="viewer-btn" onClick={() => setZoom(z => Math.min(2.5, Number((z + 0.15).toFixed(2))))}>
                +
              </button>
            </>
          ) : null}
        </div>

        <div className="viewer-toolbar-group">
          {!isImage ? (
            <button type="button" className="viewer-btn" onClick={handleCopy}>
              {copied ? 'Copied' : 'Copy'}
            </button>
          ) : null}
          <button type="button" className="viewer-btn" onClick={toggleFullscreen}>
            {isFullscreen ? 'Exit Full' : 'Full Screen'}
          </button>
          <button type="button" className="viewer-btn viewer-btn--primary" onClick={onDownload}>
            Download {fmt.toUpperCase()}
          </button>
        </div>
      </div>

      <div className="text-viewer-stage">
        {loading ? (
          <div className="viewer-state">Loading preview…</div>
        ) : error ? (
          <div className="viewer-state viewer-state--error">{error}</div>
        ) : isImage || (isSvg && mode === 'rendered') ? (
          <div className="img-viewer-wrap">
            <img
              src={imgUrl}
              alt={filename}
              style={{ transform: `scale(${zoom})`, transformOrigin: 'center center', maxWidth: '100%', borderRadius: 10 }}
            />
          </div>
        ) : isHtml && mode === 'rendered' ? (
          <iframe
            title={filename}
            className="html-sandbox-frame"
            sandbox="allow-scripts"
            srcDoc={textContent}
          />
        ) : isMd && mode === 'rendered' ? (
          <div className="md-preview-wrap">
            <Suspense fallback={<pre className="code-viewer-pre">{textContent}</pre>}>
              <MarkdownView content={textContent} />
            </Suspense>
          </div>
        ) : (
          <pre className="code-viewer-pre">{isJson ? formattedJson : textContent}</pre>
        )}
      </div>
    </div>
  );
}
