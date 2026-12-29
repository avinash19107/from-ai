import { useCallback, useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

interface PdfViewerProps {
  blob: Blob;
  filename: string;
  onDownload: () => void;
}

interface TextSpanItem {
  str: string;
  left: number;
  top: number;
  fontSize: number;
  width: number;
  fontFamily: string;
}

interface SearchHit {
  page: number;
  count: number;
}

export default function PdfViewer({ blob, filename, onDownload }: PdfViewerProps) {
  const [pdfDoc, setPdfDoc] = useState<pdfjsLib.PDFDocumentProxy | null>(null);
  const [numPages, setNumPages] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [zoomMode, setZoomMode] = useState<'fit-width' | 'fit-page' | 'custom'>('fit-width');
  const [scale, setScale] = useState(1.1);
  const [showThumbs, setShowThumbs] = useState(true);
  const [thumbs, setThumbs] = useState<Record<number, string>>({});
  const [loading, setLoading] = useState(true);
  const [renderingPage, setRenderingPage] = useState(false);
  const [error, setError] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [activeHitIdx, setActiveHitIdx] = useState(0);
  const [textSpans, setTextSpans] = useState<TextSpanItem[]>([]);
  const [canvasDims, setCanvasDims] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const [isFullscreen, setIsFullscreen] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const renderTaskRef = useRef<pdfjsLib.RenderTask | null>(null);
  const pageTextCacheRef = useRef<Map<number, string>>(new Map());
  const objectUrlRef = useRef<string>('');

  // Load PDF document from Blob
  useEffect(() => {
    let cancelled = false;
    let loadingTask: pdfjsLib.PDFDocumentLoadingTask | null = null;
    setLoading(true);
    setError('');
    setThumbs({});
    pageTextCacheRef.current.clear();

    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    objectUrlRef.current = URL.createObjectURL(blob);

    blob
      .arrayBuffer()
      .then(buf => {
        if (cancelled) return null;
        loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
        return loadingTask.promise;
      })
      .then(doc => {
        if (!doc) return;
        if (cancelled) {
          loadingTask?.destroy().catch(() => {});
          return;
        }
        setPdfDoc(doc);
        setNumPages(doc.numPages);
        setCurrentPage(1);
        setPageInput('1');
        setLoading(false);
      })
      .catch(err => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Unable to render PDF document.');
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
      loadingTask?.destroy().catch(() => {});
    };
  }, [blob]);

  useEffect(() => {
    return () => {
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    };
  }, []);

  // Compute effective scale for Fit-Width / Fit-Page / Custom
  const computeScale = useCallback(
    async (doc: pdfjsLib.PDFDocumentProxy, pageNum: number): Promise<number> => {
      if (zoomMode === 'custom') return scale;
      const page = await doc.getPage(pageNum);
      const baseVp = page.getViewport({ scale: 1 });
      const stage = stageRef.current;
      if (!stage) return 1.1;
      const availW = Math.max(320, stage.clientWidth - 48);
      const availH = Math.max(320, stage.clientHeight - 40);
      if (zoomMode === 'fit-width') {
        return Math.min(2.4, Math.max(0.45, availW / baseVp.width));
      }
      return Math.min(2.4, Math.max(0.45, Math.min(availW / baseVp.width, availH / baseVp.height)));
    },
    [zoomMode, scale]
  );

  // Render active page canvas + selectable text layer
  useEffect(() => {
    if (!pdfDoc || currentPage < 1 || currentPage > numPages) return;
    let cancelled = false;
    setRenderingPage(true);

    (async () => {
      try {
        const effScale = await computeScale(pdfDoc, currentPage);
        if (cancelled) return;
        if (zoomMode !== 'custom') setScale(Number(effScale.toFixed(2)));

        const page = await pdfDoc.getPage(currentPage);
        if (cancelled) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const viewport = page.getViewport({ scale: effScale });
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;

        canvas.width = Math.floor(viewport.width * dpr);
        canvas.height = Math.floor(viewport.height * dpr);
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;
        setCanvasDims({ w: Math.floor(viewport.width), h: Math.floor(viewport.height) });

        if (renderTaskRef.current) {
          try {
            renderTaskRef.current.cancel();
          } catch {
            /* ignore */
          }
        }
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const task = page.render({ canvasContext: ctx, viewport, canvas });
        renderTaskRef.current = task;
        await task.promise;
        if (cancelled) return;

        // Extract positioned text layer spans for genuine text selection & copy
        const tc = await page.getTextContent();
        if (cancelled) return;
        const spans: TextSpanItem[] = [];
        for (const item of tc.items) {
          if (!('str' in item) || !item.str) continue;
          const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
          const fontH = Math.hypot(tx[2], tx[3]) || Math.abs(tx[0]) || 12;
          spans.push({
            str: item.str,
            left: tx[4],
            top: tx[5] - fontH,
            fontSize: Math.max(6, fontH),
            width: Math.max(4, item.width * effScale),
            fontFamily: item.fontName || 'sans-serif',
          });
        }
        setTextSpans(spans);
        pageTextCacheRef.current.set(currentPage, spans.map(s => s.str).join(' '));
      } catch (err) {
        if (!cancelled && (err as { name?: string })?.name !== 'RenderingCancelledException') {
          setError(err instanceof Error ? err.message : 'Failed to render PDF page.');
        }
      } finally {
        if (!cancelled) setRenderingPage(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pdfDoc, currentPage, numPages, zoomMode, zoomMode === 'custom' ? scale : 0, computeScale]);

  // Progressive thumbnail generation (renders around active page in small idle batches so large PDFs stay smooth)
  useEffect(() => {
    if (!pdfDoc || !showThumbs || numPages <= 0) return;
    let cancelled = false;
    const windowStart = Math.max(1, currentPage - 4);
    const windowEnd = Math.min(numPages, Math.max(12, currentPage + 8));

    (async () => {
      for (let p = windowStart; p <= windowEnd; p++) {
        if (cancelled) return;
        if (thumbs[p]) continue;
        try {
          const page = await pdfDoc.getPage(p);
          const vp = page.getViewport({ scale: 0.24 });
          const off = document.createElement('canvas');
          off.width = Math.max(1, Math.floor(vp.width));
          off.height = Math.max(1, Math.floor(vp.height));
          const ctx = off.getContext('2d');
          if (!ctx) continue;
          await page.render({ canvasContext: ctx, viewport: vp, canvas: off }).promise;
          if (cancelled) return;
          const dataUrl = off.toDataURL('image/jpeg', 0.72);
          setThumbs(prev => (prev[p] ? prev : { ...prev, [p]: dataUrl }));
        } catch {
          /* ignore single thumbnail error */
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [pdfDoc, showThumbs, numPages, currentPage, thumbs]);

  // Fullscreen sync
  useEffect(() => {
    const onFs = () => setIsFullscreen(document.fullscreenElement === rootRef.current);
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const toggleFullscreen = () => {
    if (!rootRef.current) return;
    if (document.fullscreenElement === rootRef.current) {
      document.exitFullscreen().catch(() => {});
    } else {
      rootRef.current.requestFullscreen().catch(() => {});
    }
  };

  // Search across all PDF pages (progressive with text caching)
  const runSearch = useCallback(
    async (query: string) => {
      if (!pdfDoc) return;
      const q = query.trim().toLowerCase();
      if (!q) {
        setSearchHits([]);
        setActiveHitIdx(0);
        return;
      }
      const hits: SearchHit[] = [];
      for (let p = 1; p <= Math.min(pdfDoc.numPages, 200); p++) {
        let pageTxt = pageTextCacheRef.current.get(p);
        if (pageTxt === undefined) {
          try {
            const page = await pdfDoc.getPage(p);
            const tc = await page.getTextContent();
            pageTxt = tc.items.map(it => ('str' in it ? it.str : '')).join(' ');
            pageTextCacheRef.current.set(p, pageTxt);
          } catch {
            pageTxt = '';
          }
        }
        const lower = pageTxt.toLowerCase();
        let idx = 0;
        let count = 0;
        while ((idx = lower.indexOf(q, idx)) !== -1) {
          count += 1;
          idx += q.length;
        }
        if (count > 0) hits.push({ page: p, count });
      }
      setSearchHits(hits);
      setActiveHitIdx(0);
      if (hits.length > 0) {
        setCurrentPage(hits[0].page);
        setPageInput(String(hits[0].page));
      }
    },
    [pdfDoc]
  );

  const goToPage = (p: number) => {
    const clamped = Math.max(1, Math.min(numPages || 1, p));
    setCurrentPage(clamped);
    setPageInput(String(clamped));
  };

  const openSeparateViewer = () => {
    if (objectUrlRef.current) {
      window.open(objectUrlRef.current, '_blank', 'noopener,noreferrer');
    }
  };

  const qLower = searchQuery.trim().toLowerCase();

  return (
    <div className="viewer-shell" ref={rootRef}>
      <div className="viewer-toolbar">
        <div className="viewer-toolbar-group">
          <button
            type="button"
            className={`viewer-btn${showThumbs ? ' viewer-btn--active' : ''}`}
            onClick={() => setShowThumbs(v => !v)}
            title="Toggle page thumbnails"
          >
            Pages
          </button>
          <button
            type="button"
            className="viewer-btn"
            disabled={currentPage <= 1}
            onClick={() => goToPage(currentPage - 1)}
            aria-label="Previous page"
          >
            ‹
          </button>
          <form
            className="viewer-page-jump"
            onSubmit={e => {
              e.preventDefault();
              const parsed = parseInt(pageInput, 10);
              if (Number.isFinite(parsed)) goToPage(parsed);
            }}
          >
            <input
              type="text"
              inputMode="numeric"
              value={pageInput}
              onChange={e => setPageInput(e.target.value)}
              aria-label="Page number"
            />
            <span>/ {numPages || '–'}</span>
          </form>
          <button
            type="button"
            className="viewer-btn"
            disabled={currentPage >= numPages}
            onClick={() => goToPage(currentPage + 1)}
            aria-label="Next page"
          >
            ›
          </button>
        </div>

        <div className="viewer-toolbar-group">
          <button
            type="button"
            className="viewer-btn"
            onClick={() => {
              setZoomMode('custom');
              setScale(s => Math.max(0.45, Number((s - 0.15).toFixed(2))));
            }}
            title="Zoom out"
          >
            −
          </button>
          <span className="viewer-zoom-readout">{Math.round(scale * 100)}%</span>
          <button
            type="button"
            className="viewer-btn"
            onClick={() => {
              setZoomMode('custom');
              setScale(s => Math.min(2.6, Number((s + 0.15).toFixed(2))));
            }}
            title="Zoom in"
          >
            +
          </button>
          <button
            type="button"
            className={`viewer-btn${zoomMode === 'fit-width' ? ' viewer-btn--active' : ''}`}
            onClick={() => setZoomMode('fit-width')}
          >
            Fit Width
          </button>
          <button
            type="button"
            className={`viewer-btn${zoomMode === 'fit-page' ? ' viewer-btn--active' : ''}`}
            onClick={() => setZoomMode('fit-page')}
          >
            Fit Page
          </button>
        </div>

        <div className="viewer-toolbar-group">
          <button
            type="button"
            className={`viewer-btn${searchOpen ? ' viewer-btn--active' : ''}`}
            onClick={() => setSearchOpen(v => !v)}
          >
            Search
          </button>
          <button type="button" className="viewer-btn" onClick={openSeparateViewer} title="Open in new tab">
            Open Tab
          </button>
          <button type="button" className="viewer-btn" onClick={toggleFullscreen}>
            {isFullscreen ? 'Exit Full' : 'Full Screen'}
          </button>
          <button type="button" className="viewer-btn viewer-btn--primary" onClick={onDownload}>
            Download PDF
          </button>
        </div>
      </div>

      {searchOpen ? (
        <div className="viewer-searchbar">
          <input
            type="text"
            placeholder={`Search in ${filename}…`}
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') runSearch(searchQuery);
            }}
            autoFocus
          />
          <button type="button" className="viewer-btn" onClick={() => runSearch(searchQuery)}>
            Find
          </button>
          {searchHits.length > 0 ? (
            <>
              <span className="viewer-search-count">
                Page {searchHits[activeHitIdx]?.page} ({activeHitIdx + 1}/{searchHits.length} pages matched)
              </span>
              <button
                type="button"
                className="viewer-btn"
                onClick={() => {
                  const next = (activeHitIdx - 1 + searchHits.length) % searchHits.length;
                  setActiveHitIdx(next);
                  goToPage(searchHits[next].page);
                }}
              >
                Prev
              </button>
              <button
                type="button"
                className="viewer-btn"
                onClick={() => {
                  const next = (activeHitIdx + 1) % searchHits.length;
                  setActiveHitIdx(next);
                  goToPage(searchHits[next].page);
                }}
              >
                Next
              </button>
            </>
          ) : searchQuery.trim() ? (
            <span className="viewer-search-count">Press Enter to search</span>
          ) : null}
        </div>
      ) : null}

      <div className="pdf-body">
        {showThumbs && numPages > 0 ? (
          <aside className="pdf-thumbs" aria-label="PDF page thumbnails">
            {Array.from({ length: numPages }, (_, i) => i + 1).map(p => (
              <button
                key={p}
                type="button"
                className={`pdf-thumb-item${p === currentPage ? ' pdf-thumb-item--active' : ''}`}
                onClick={() => goToPage(p)}
              >
                <div className="pdf-thumb-box">
                  {thumbs[p] ? (
                    <img src={thumbs[p]} alt={`Page ${p}`} loading="lazy" />
                  ) : (
                    <span className="pdf-thumb-placeholder">{p}</span>
                  )}
                </div>
                <span className="pdf-thumb-num">{p}</span>
              </button>
            ))}
          </aside>
        ) : null}

        <div className="pdf-stage" ref={stageRef}>
          {loading ? (
            <div className="viewer-state">Loading PDF document…</div>
          ) : error ? (
            <div className="viewer-state viewer-state--error">{error}</div>
          ) : (
            <div
              className="pdf-page-frame"
              style={{
                width: canvasDims.w || undefined,
                height: canvasDims.h || undefined,
              }}
            >
              <canvas ref={canvasRef} className="pdf-canvas" />
              <div className="pdf-text-layer" aria-label="Selectable PDF text">
                {textSpans.map((sp, i) => {
                  const isMatch = Boolean(qLower && sp.str.toLowerCase().includes(qLower));
                  return (
                    <span
                      key={i}
                      className={isMatch ? 'pdf-text-hit' : undefined}
                      style={{
                        left: `${sp.left}px`,
                        top: `${sp.top}px`,
                        fontSize: `${sp.fontSize}px`,
                        fontFamily: sp.fontFamily,
                      }}
                    >
                      {sp.str}
                    </span>
                  );
                })}
              </div>
              {renderingPage ? <div className="pdf-render-badge">Rendering…</div> : null}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
