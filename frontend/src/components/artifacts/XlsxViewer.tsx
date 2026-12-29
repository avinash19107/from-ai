import { useEffect, useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';

interface XlsxViewerProps {
  blob: Blob;
  filename: string;
  format: string;
  onDownload: () => void;
}

interface ParsedCell {
  display: string;
  formula?: string;
  isNumber: boolean;
}

interface ParsedSheet {
  name: string;
  rows: ParsedCell[][];
  colCount: number;
  totalRows: number;
}

function colIndexToLetter(idx: number): string {
  let n = idx + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

const PAGE_SIZE = 200;

export default function XlsxViewer({ blob, filename, format, onDownload }: XlsxViewerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const [sheets, setSheets] = useState<ParsedSheet[]>([]);
  const [activeSheetIdx, setActiveSheetIdx] = useState(0);
  const [pageIdx, setPageIdx] = useState(0);
  const [filterText, setFilterText] = useState('');
  const [showChart, setShowChart] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');

    blob
      .arrayBuffer()
      .then(buf => {
        if (cancelled) return;
        const wb = XLSX.read(buf, { type: 'array', cellFormula: true, cellNF: true });
        const parsed: ParsedSheet[] = wb.SheetNames.map(name => {
          const ws = wb.Sheets[name];
          const ref = ws['!ref'];
          if (!ref) return { name, rows: [], colCount: 0, totalRows: 0 };
          const range = XLSX.utils.decode_range(ref);
          const maxRow = Math.min(range.e.r, range.s.r + 5000);
          const maxCol = Math.min(range.e.c, range.s.c + 60);
          const colCount = maxCol - range.s.c + 1;
          const rows: ParsedCell[][] = [];

          for (let r = range.s.r; r <= maxRow; r++) {
            const rowCells: ParsedCell[] = [];
            for (let c = range.s.c; c <= maxCol; c++) {
              const addr = XLSX.utils.encode_cell({ r, c });
              const cell = ws[addr];
              if (!cell) {
                rowCells.push({ display: '', isNumber: false });
              } else {
                const display = cell.w !== undefined ? String(cell.w) : cell.v !== undefined ? String(cell.v) : '';
                rowCells.push({
                  display,
                  formula: cell.f ? `=${cell.f}` : undefined,
                  isNumber: cell.t === 'n',
                });
              }
            }
            rows.push(rowCells);
          }
          return { name, rows, colCount, totalRows: range.e.r - range.s.r + 1 };
        });

        setSheets(parsed);
        setActiveSheetIdx(0);
        setPageIdx(0);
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

  const activeSheet = sheets[activeSheetIdx];

  const filteredRows = useMemo(() => {
    if (!activeSheet) return [];
    const q = filterText.trim().toLowerCase();
    if (!q) return activeSheet.rows;
    return activeSheet.rows.filter((row, rIdx) => rIdx === 0 || row.some(c => c.display.toLowerCase().includes(q)));
  }, [activeSheet, filterText]);

  const totalPages = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE));
  const visibleRows = useMemo(() => {
    const start = pageIdx * PAGE_SIZE;
    return filteredRows.slice(start, start + PAGE_SIZE);
  }, [filteredRows, pageIdx]);

  // Auto-detect first label column + first numeric column for optional inline chart preview
  const chartData = useMemo(() => {
    if (!activeSheet || activeSheet.rows.length < 2) return null;
    const header = activeSheet.rows[0];
    let numCol = -1;
    for (let c = 1; c < activeSheet.colCount; c++) {
      const numericHits = activeSheet.rows.slice(1, 20).filter(r => r[c]?.isNumber || /^-?[\d,]+(\.\d+)?$/.test(r[c]?.display || '')).length;
      if (numericHits >= Math.min(2, activeSheet.rows.length - 1)) {
        numCol = c;
        break;
      }
    }
    if (numCol === -1) return null;
    const points = activeSheet.rows.slice(1, 16).map((r, i) => ({
      label: r[0]?.display || `Row ${i + 2}`,
      value: parseFloat((r[numCol]?.display || '0').replace(/[^0-9eE.+-]/g, '')) || 0,
    }));
    const maxVal = Math.max(1, ...points.map(p => Math.abs(p.value)));
    return {
      title: `${header[numCol]?.display || colIndexToLetter(numCol)} by ${header[0]?.display || 'A'}`,
      points,
      maxVal,
    };
  }, [activeSheet]);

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
          <input
            type="text"
            className="viewer-filter-input"
            placeholder="Filter rows…"
            value={filterText}
            onChange={e => {
              setFilterText(e.target.value);
              setPageIdx(0);
            }}
          />
          {activeSheet ? (
            <span className="viewer-zoom-readout">
              {activeSheet.totalRows.toLocaleString()} rows × {activeSheet.colCount} cols
            </span>
          ) : null}
        </div>

        <div className="viewer-toolbar-group">
          {totalPages > 1 ? (
            <>
              <button type="button" className="viewer-btn" disabled={pageIdx <= 0} onClick={() => setPageIdx(p => p - 1)}>
                ‹
              </button>
              <span className="viewer-zoom-readout">
                Rows {pageIdx * PAGE_SIZE + 1}–{Math.min(filteredRows.length, (pageIdx + 1) * PAGE_SIZE)}
              </span>
              <button
                type="button"
                className="viewer-btn"
                disabled={pageIdx >= totalPages - 1}
                onClick={() => setPageIdx(p => p + 1)}
              >
                ›
              </button>
            </>
          ) : null}
          {chartData ? (
            <button
              type="button"
              className={`viewer-btn${showChart ? ' viewer-btn--active' : ''}`}
              onClick={() => setShowChart(v => !v)}
            >
              Chart
            </button>
          ) : null}
          <button type="button" className="viewer-btn" onClick={toggleFullscreen}>
            {isFullscreen ? 'Exit Full' : 'Full Screen'}
          </button>
          <button type="button" className="viewer-btn viewer-btn--primary" onClick={onDownload}>
            Download {format.toUpperCase()}
          </button>
        </div>
      </div>

      {loading ? (
        <div className="viewer-state">Loading spreadsheet…</div>
      ) : error ? (
        <div className="viewer-state viewer-state--error">{error}</div>
      ) : (
        <>
          {showChart && chartData ? (
            <div className="xlsx-chart-drawer">
              <div className="xlsx-chart-title">{chartData.title}</div>
              <div className="xlsx-bars">
                {chartData.points.map((pt, i) => (
                  <div key={i} className="xlsx-bar-row">
                    <span className="xlsx-bar-lbl" title={pt.label}>
                      {pt.label}
                    </span>
                    <div className="xlsx-bar-track">
                      <div
                        className="xlsx-bar-fill"
                        style={{ width: `${Math.max(2, (Math.abs(pt.value) / chartData.maxVal) * 100)}%` }}
                      />
                    </div>
                    <span className="xlsx-bar-val">{pt.value.toLocaleString()}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <div className="xlsx-grid-wrap">
            <table className="xlsx-table">
              <thead>
                <tr>
                  <th className="xlsx-row-idx">#</th>
                  {Array.from({ length: activeSheet?.colCount || 0 }, (_, c) => (
                    <th key={c}>{colIndexToLetter(c)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {visibleRows.map((row, rOffset) => {
                  const globalRowNum = pageIdx * PAGE_SIZE + rOffset + 1;
                  const isHeaderRow = globalRowNum === 1;
                  return (
                    <tr key={globalRowNum} className={isHeaderRow ? 'xlsx-header-row' : undefined}>
                      <td className="xlsx-row-idx">{globalRowNum}</td>
                      {row.map((cell, cIdx) => (
                        <td
                          key={cIdx}
                          className={cell.isNumber ? 'xlsx-cell-num' : undefined}
                          title={cell.formula ? `Formula: ${cell.formula}` : cell.display}
                        >
                          {cell.display}
                          {cell.formula ? <span className="xlsx-fx-badge">fx</span> : null}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {sheets.length > 0 ? (
            <div className="xlsx-tabs" role="tablist" aria-label="Worksheets">
              {sheets.map((sh, idx) => (
                <button
                  key={sh.name}
                  type="button"
                  role="tab"
                  aria-selected={idx === activeSheetIdx}
                  className={`xlsx-tab${idx === activeSheetIdx ? ' xlsx-tab--active' : ''}`}
                  onClick={() => {
                    setActiveSheetIdx(idx);
                    setPageIdx(0);
                  }}
                >
                  {sh.name}
                </button>
              ))}
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}
