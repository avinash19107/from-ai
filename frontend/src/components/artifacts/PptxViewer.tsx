import { useEffect, useRef, useState } from 'react';
import JSZip from 'jszip';

interface PptxViewerProps {
  blob: Blob;
  filename: string;
  onDownload: () => void;
}

interface SlideParagraph {
  text: string;
  fontSizePt: number;
  bold: boolean;
  color: string;
}

interface SlideBox {
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
  paragraphs: SlideParagraph[];
}

interface SlideTable {
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
  rows: Array<Array<{ text: string; bg: string; color: string; bold: boolean }>>;
}

interface SlideImage {
  xPct: number;
  yPct: number;
  wPct: number;
  hPct: number;
  url: string;
}

interface ParsedSlide {
  index: number;
  bgColor: string;
  boxes: SlideBox[];
  tables: SlideTable[];
  images: SlideImage[];
  notes: string;
}

function localElements(parent: Element | Document, localName: string): Element[] {
  const out: Element[] = [];
  const all = parent.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    if (el.localName === localName) out.push(el);
  }
  return out;
}

function firstLocal(parent: Element | Document, localName: string): Element | null {
  const all = parent.getElementsByTagName('*');
  for (let i = 0; i < all.length; i++) {
    if (all[i].localName === localName) return all[i];
  }
  return null;
}

function extractColor(el: Element | null, fallback: string): string {
  if (!el) return fallback;
  const srgb = firstLocal(el, 'srgbClr');
  const val = srgb?.getAttribute('val');
  if (val && /^[0-9a-f]{6}$/i.test(val)) return `#${val}`;
  return fallback;
}

function parseFrame(sp: Element, slideW: number, slideH: number) {
  const xfrm = firstLocal(sp, 'xfrm');
  const off = xfrm ? firstLocal(xfrm, 'off') : null;
  const ext = xfrm ? firstLocal(xfrm, 'ext') : null;
  const x = Number(off?.getAttribute('x') || 0);
  const y = Number(off?.getAttribute('y') || 0);
  const cx = Number(ext?.getAttribute('cx') || slideW * 0.8);
  const cy = Number(ext?.getAttribute('cy') || slideH * 0.2);
  return {
    xPct: (x / slideW) * 100,
    yPct: (y / slideH) * 100,
    wPct: Math.min(100, Math.max(5, (cx / slideW) * 100)),
    hPct: Math.min(100, Math.max(4, (cy / slideH) * 100)),
  };
}

function SlideCanvas({ slide, aspectRatio, mini = false }: { slide: ParsedSlide; aspectRatio: number; mini?: boolean }) {
  return (
    <div
      className={mini ? 'pptx-slide-surface pptx-slide-surface--mini' : 'pptx-slide-surface'}
      style={{
        backgroundColor: slide.bgColor,
        aspectRatio: `${aspectRatio}`,
      }}
    >
      {slide.images.map((img, i) => (
        <img
          key={`img-${i}`}
          src={img.url}
          alt=""
          className="pptx-elem-img"
          style={{
            left: `${img.xPct}%`,
            top: `${img.yPct}%`,
            width: `${img.wPct}%`,
            height: `${img.hPct}%`,
          }}
        />
      ))}

      {slide.boxes.map((box, i) => (
        <div
          key={`box-${i}`}
          className="pptx-elem-box"
          style={{
            left: `${box.xPct}%`,
            top: `${box.yPct}%`,
            width: `${box.wPct}%`,
            height: `${box.hPct}%`,
          }}
        >
          {box.paragraphs.map((p, pi) => (
            <div
              key={pi}
              style={{
                fontSize: mini ? `${Math.max(4.5, p.fontSizePt * 0.24)}px` : `${Math.max(10, p.fontSizePt * 0.78)}px`,
                fontWeight: p.bold ? 700 : 400,
                color: p.color,
                lineHeight: 1.32,
                marginBottom: mini ? '2px' : '6px',
              }}
            >
              {p.text}
            </div>
          ))}
        </div>
      ))}

      {slide.tables.map((tbl, ti) => (
        <div
          key={`tbl-${ti}`}
          className="pptx-elem-table-wrap"
          style={{
            left: `${tbl.xPct}%`,
            top: `${tbl.yPct}%`,
            width: `${tbl.wPct}%`,
            height: `${tbl.hPct}%`,
          }}
        >
          <table className="pptx-elem-table" style={{ fontSize: mini ? '4px' : '11px' }}>
            <tbody>
              {tbl.rows.map((row, ri) => (
                <tr key={ri}>
                  {row.map((cell, ci) => (
                    <td
                      key={ci}
                      style={{
                        backgroundColor: cell.bg || undefined,
                        color: cell.color || '#f8fafc',
                        fontWeight: cell.bold ? 700 : 400,
                      }}
                    >
                      {cell.text}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </div>
  );
}

export default function PptxViewer({ blob, filename, onDownload }: PptxViewerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [slides, setSlides] = useState<ParsedSlide[]>([]);
  const [aspectRatio, setAspectRatio] = useState(16 / 9);
  const [activeIdx, setActiveIdx] = useState(0);
  const [showNotes, setShowNotes] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);
  const mediaUrlsRef = useRef<string[]>([]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    mediaUrlsRef.current.forEach(u => URL.revokeObjectURL(u));
    mediaUrlsRef.current = [];

    (async () => {
      try {
        const zip = await JSZip.loadAsync(await blob.arrayBuffer());
        const parser = new DOMParser();

        // Read slide dimensions from ppt/presentation.xml
        let slideW = 12192000;
        let slideH = 6858000;
        const presXml = await zip.file('ppt/presentation.xml')?.async('string');
        if (presXml) {
          const pDoc = parser.parseFromString(presXml, 'application/xml');
          const sldSz = firstLocal(pDoc, 'sldSz');
          if (sldSz) {
            slideW = Number(sldSz.getAttribute('cx') || slideW);
            slideH = Number(sldSz.getAttribute('cy') || slideH);
          }
        }
        const ratio = slideW / Math.max(1, slideH);

        // Locate slide XML files in numeric order
        const slidePaths = Object.keys(zip.files)
          .filter(p => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
          .sort((a, b) => {
            const na = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
            const nb = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
            return na - nb;
          });

        if (!slidePaths.length) {
          throw new Error('No slides found in this PowerPoint file.');
        }

        const parsed: ParsedSlide[] = [];

        for (let idx = 0; idx < slidePaths.length; idx++) {
          const sPath = slidePaths[idx];
          const xmlStr = await zip.file(sPath)?.async('string');
          if (!xmlStr) continue;
          const doc = parser.parseFromString(xmlStr, 'application/xml');

          // Parse relationships for embedded images & notes
          const relPath = sPath.replace('ppt/slides/', 'ppt/slides/_rels/') + '.rels';
          const relMap = new Map<string, string>();
          let notesPath = '';
          const relXml = await zip.file(relPath)?.async('string');
          if (relXml) {
            const rDoc = parser.parseFromString(relXml, 'application/xml');
            for (const rel of localElements(rDoc, 'Relationship')) {
              const id = rel.getAttribute('Id') || '';
              const target = rel.getAttribute('Target') || '';
              const rType = rel.getAttribute('Type') || '';
              if (id && target) {
                const normalized = target.replace(/^(\.\.\/)+/, 'ppt/');
                relMap.set(id, normalized.startsWith('ppt/') ? normalized : `ppt/slides/${target}`);
                if (rType.includes('notesSlide')) {
                  notesPath = normalized.startsWith('ppt/') ? normalized : `ppt/${normalized}`;
                }
              }
            }
          }

          const bgEl = firstLocal(doc, 'bg');
          const bgColor = extractColor(bgEl, '#0f121c');
          const isLightBg = bgColor.toLowerCase() === '#ffffff' || bgColor.toLowerCase() === '#f8fafc';
          const defaultFg = isLightBg ? '#0f172a' : '#f5f7fc';

          // Text boxes
          const boxes: SlideBox[] = [];
          for (const sp of localElements(doc, 'sp')) {
            const txBody = firstLocal(sp, 'txBody');
            if (!txBody) continue;
            const paragraphs: SlideParagraph[] = [];
            for (const pEl of localElements(txBody, 'p')) {
              const runs = localElements(pEl, 'r');
              const txt = localElements(pEl, 't')
                .map(t => t.textContent || '')
                .join('');
              if (!txt.trim()) continue;
              const firstRPr = runs[0] ? firstLocal(runs[0], 'rPr') : null;
              const rawSz = Number(firstRPr?.getAttribute('sz') || 1800);
              const bold = firstRPr?.getAttribute('b') === '1' || firstRPr?.getAttribute('b') === 'true';
              const color = extractColor(firstRPr, defaultFg);
              paragraphs.push({
                text: txt,
                fontSizePt: rawSz / 100,
                bold,
                color,
              });
            }
            if (paragraphs.length) {
              boxes.push({ ...parseFrame(sp, slideW, slideH), paragraphs });
            }
          }

          // Tables
          const tables: SlideTable[] = [];
          for (const gf of localElements(doc, 'graphicFrame')) {
            const tbl = firstLocal(gf, 'tbl');
            if (!tbl) continue;
            const rows: SlideTable['rows'] = [];
            for (const tr of localElements(tbl, 'tr')) {
              const rowCells: SlideTable['rows'][number] = [];
              for (const tc of localElements(tr, 'tc')) {
                const txt = localElements(tc, 't')
                  .map(t => t.textContent || '')
                  .join(' ')
                  .trim();
                const tcPr = firstLocal(tc, 'tcPr');
                const bg = extractColor(tcPr, '');
                const rPr = firstLocal(tc, 'rPr');
                const color = extractColor(rPr, defaultFg);
                const bold = rPr?.getAttribute('b') === '1';
                rowCells.push({ text: txt, bg, color, bold });
              }
              if (rowCells.length) rows.push(rowCells);
            }
            if (rows.length) {
              tables.push({ ...parseFrame(gf, slideW, slideH), rows });
            }
          }

          // Embedded Images
          const images: SlideImage[] = [];
          for (const pic of localElements(doc, 'pic')) {
            const blip = firstLocal(pic, 'blip');
            const embedId =
              blip?.getAttribute('r:embed') ||
              blip?.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'embed') ||
              '';
            const mediaPath = relMap.get(embedId);
            if (mediaPath && zip.file(mediaPath)) {
              const mediaBlob = await zip.file(mediaPath)!.async('blob');
              const url = URL.createObjectURL(mediaBlob);
              mediaUrlsRef.current.push(url);
              images.push({ ...parseFrame(pic, slideW, slideH), url });
            }
          }

          // Speaker Notes
          let notes = '';
          if (notesPath && zip.file(notesPath)) {
            const nXml = await zip.file(notesPath)!.async('string');
            const nDoc = parser.parseFromString(nXml, 'application/xml');
            notes = localElements(nDoc, 't')
              .map(t => t.textContent || '')
              .join(' ')
              .trim();
          }

          parsed.push({ index: idx + 1, bgColor, boxes, tables, images, notes });
        }

        if (!cancelled) {
          setAspectRatio(ratio);
          setSlides(parsed);
          setActiveIdx(0);
          setLoading(false);
        }
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : `Unable to preview ${filename}`);
          setLoading(false);
        }
      }
    })();

    return () => {
      cancelled = true;
      mediaUrlsRef.current.forEach(u => URL.revokeObjectURL(u));
      mediaUrlsRef.current = [];
    };
  }, [blob, filename]);

  // Keyboard navigation
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!slides.length) return;
      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        setActiveIdx(i => Math.min(slides.length - 1, i + 1));
      } else if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        setActiveIdx(i => Math.max(0, i - 1));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [slides.length]);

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

  const activeSlide = slides[activeIdx];

  return (
    <div className="viewer-shell" ref={rootRef}>
      <div className="viewer-toolbar">
        <div className="viewer-toolbar-group">
          <button
            type="button"
            className="viewer-btn"
            disabled={activeIdx <= 0}
            onClick={() => setActiveIdx(i => Math.max(0, i - 1))}
          >
            ‹ Prev
          </button>
          <span className="viewer-zoom-readout">
            Slide {slides.length ? activeIdx + 1 : 0} / {slides.length}
          </span>
          <button
            type="button"
            className="viewer-btn"
            disabled={activeIdx >= slides.length - 1}
            onClick={() => setActiveIdx(i => Math.min(slides.length - 1, i + 1))}
          >
            Next ›
          </button>
        </div>

        <div className="viewer-toolbar-group">
          <button
            type="button"
            className={`viewer-btn${showNotes ? ' viewer-btn--active' : ''}`}
            onClick={() => setShowNotes(v => !v)}
          >
            Notes
          </button>
          <button type="button" className="viewer-btn" onClick={toggleFullscreen}>
            {isFullscreen ? 'Exit Present' : 'Present'}
          </button>
          <button type="button" className="viewer-btn viewer-btn--primary" onClick={onDownload}>
            Download PPTX
          </button>
        </div>
      </div>

      {loading ? (
        <div className="viewer-state">Rendering slides…</div>
      ) : error ? (
        <div className="viewer-state viewer-state--error">{error}</div>
      ) : (
        <div className="pptx-body">
          <aside className="pptx-thumbs" aria-label="Slide thumbnails">
            {slides.map((sl, i) => (
              <button
                key={sl.index}
                type="button"
                className={`pptx-thumb-btn${i === activeIdx ? ' pptx-thumb-btn--active' : ''}`}
                onClick={() => setActiveIdx(i)}
              >
                <span className="pptx-thumb-idx">{sl.index}</span>
                <div className="pptx-thumb-preview">
                  <SlideCanvas slide={sl} aspectRatio={aspectRatio} mini />
                </div>
              </button>
            ))}
          </aside>

          <div className="pptx-main">
            <div className="pptx-stage">
              {activeSlide ? <SlideCanvas slide={activeSlide} aspectRatio={aspectRatio} /> : null}
            </div>
            {showNotes && activeSlide?.notes ? (
              <div className="pptx-notes">
                <strong>Speaker Notes:</strong> {activeSlide.notes}
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
