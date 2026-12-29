import { useEffect, useRef, useState } from 'react';
import { renderAsync } from 'docx-preview';

interface DocxViewerProps {
  blob: Blob;
  filename: string;
  onDownload: () => void;
}

export default function DocxViewer({ blob, filename, onDownload }: DocxViewerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(0.95);
  const [pageCount, setPageCount] = useState(1);
  const [currentPage, setCurrentPage] = useState(1);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');

    blob
      .arrayBuffer()
      .then(async buf => {
        if (cancelled || !hostRef.current) return;
        hostRef.current.innerHTML = '';
        await renderAsync(buf, hostRef.current, undefined, {
          className: 'from-docx-rendered',
          inWrapper: true,
          ignoreWidth: false,
          ignoreHeight: false,
          ignoreFonts: false,
          breakPages: true,
          renderHeaders: true,
          renderFooters: true,
          renderFootnotes: true,
          renderEndnotes: true,
          useBase64URL: true,
        });
        if (cancelled || !hostRef.current) return;
        const sections = hostRef.current.querySelectorAll('section.from-docx-rendered');
        setPageCount(Math.max(1, sections.length));
        setCurrentPage(1);
        setLoading(false);
      })
      .catch(err => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : `Unable to preview ${filename}`);
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [blob, filename]);

  useEffect(() => {
    const onFs = () => setIsFullscreen(document.fullscreenElement === rootRef.current);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const scrollToPage = (pageNum: number) => {
    const clamped = Math.max(1, Math.min(pageCount, pageNum));
    setCurrentPage(clamped);
    const sections = hostRef.current?.querySelectorAll('section.from-docx-rendered');
    const target = sections?.[clamped - 1] as HTMLElement | undefined;
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  const toggleFullscreen = () => {
    if (!rootRef.current) return;
    if (document.fullscreenElement === rootRef.current) {
      document.exitFullscreen().catch(() => {});
    } else {
      rootRef.current.requestFullscreen().catch(() => {});
    }
  };

  return (
    <div className="viewer-shell" ref={rootRef}>
      <div className="viewer-toolbar">
        <div className="viewer-toolbar-group">
          <button
            type="button"
            className="viewer-btn"
            disabled={currentPage <= 1}
            onClick={() => scrollToPage(currentPage - 1)}
          >
            ‹
          </button>
          <span className="viewer-zoom-readout">
            Page {currentPage} / {pageCount}
          </span>
          <button
            type="button"
            className="viewer-btn"
            disabled={currentPage >= pageCount}
            onClick={() => scrollToPage(currentPage + 1)}
          >
            ›
          </button>
        </div>

        <div className="viewer-toolbar-group">
          <button type="button" className="viewer-btn" onClick={() => setZoom(z => Math.max(0.55, Number((z - 0.1).toFixed(2))))}>
            −
          </button>
          <span className="viewer-zoom-readout">{Math.round(zoom * 100)}%</span>
          <button type="button" className="viewer-btn" onClick={() => setZoom(z => Math.min(1.6, Number((z + 0.1).toFixed(2))))}>
            +
          </button>
          <button type="button" className="viewer-btn" onClick={() => setZoom(0.95)}>
            Reset
          </button>
        </div>

        <div className="viewer-toolbar-group">
          <button type="button" className="viewer-btn" onClick={toggleFullscreen}>
            {isFullscreen ? 'Exit Full' : 'Full Screen'}
          </button>
          <button type="button" className="viewer-btn viewer-btn--primary" onClick={onDownload}>
            Download DOCX
          </button>
        </div>
      </div>

      <div className="docx-stage" ref={stageRef}>
        {loading ? <div className="viewer-state">Rendering Word document…</div> : null}
        {error ? <div className="viewer-state viewer-state--error">{error}</div> : null}
        <div
          className="docx-zoom-wrap"
          style={{
            transform: `scale(${zoom})`,
            transformOrigin: 'top center',
            display: error ? 'none' : 'block',
          }}
        >
          <div ref={hostRef} className="docx-host" />
        </div>
      </div>
    </div>
  );
}
