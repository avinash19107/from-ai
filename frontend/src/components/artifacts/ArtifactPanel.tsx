import { lazy, Suspense, useEffect, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Cancel01Icon } from '@hugeicons/core-free-icons';
import { fetchArtifactBytes, triggerAuthenticatedDownload } from '../../skills/artifactStore';
import type { GeneratedFileItem, UploadedDocument } from '../../types';

const PdfViewer = lazy(() => import('./PdfViewer'));
const DocxViewer = lazy(() => import('./DocxViewer'));
const PptxViewer = lazy(() => import('./PptxViewer'));
const XlsxViewer = lazy(() => import('./XlsxViewer'));
const TextCodeHtmlViewer = lazy(() => import('./TextCodeHtmlViewer'));

export interface ActivePreviewTarget {
  kind: 'generated' | 'uploaded';
  id: string;
  filename: string;
  format: string;
  sizeBytes: number;
  downloadUrl?: string;
  storage?: 'server' | 'local';
  version?: number;
  skillId?: string;
  validation?: GeneratedFileItem['validation'];
  generated?: GeneratedFileItem;
  uploaded?: UploadedDocument;
}

interface ArtifactPanelProps {
  target: ActivePreviewTarget | null;
  busy?: boolean;
  onClose: () => void;
  onConvert?: (item: GeneratedFileItem, targetFormat: string) => Promise<void>;
  onRequestEdit?: (item: GeneratedFileItem, instruction: string) => void;
}

const CONVERT_TARGETS = ['pdf', 'docx', 'pptx', 'xlsx', 'md', 'html', 'txt'];

const QUICK_EDITS = [
  { label: 'Polish formatting', prompt: 'Improve layout, typography, and spacing while keeping all content intact.' },
  { label: 'Fix grammar', prompt: 'Proofread and fix spelling and grammar without altering facts or numbers.' },
  { label: 'Add summary', prompt: 'Add a concise Executive Summary section at the beginning while preserving all existing sections.' },
  { label: 'Add chart', prompt: 'Add a relevant visual chart summarizing the key numbers in this artifact.' },
];

export default function ArtifactPanel({
  target,
  busy = false,
  onClose,
  onConvert,
  onRequestEdit,
}: ArtifactPanelProps) {
  const [blob, setBlob] = useState<Blob | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [editPrompt, setEditPrompt] = useState('');
  const [editOpen, setEditOpen] = useState(false);
  const [converting, setConverting] = useState(false);

  useEffect(() => {
    if (!target) {
      setBlob(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    setBlob(null);

    fetchArtifactBytes({
      id: target.id,
      downloadUrl: target.downloadUrl,
      storage: target.storage,
    })
      .then(b => {
        if (!cancelled) {
          setBlob(b);
          setLoading(false);
        }
      })
      .catch(err => {
        if (!cancelled) {
          // Graceful fallback for uploaded files that only have extracted text preview
          if (target.kind === 'uploaded' && target.uploaded?.preview_text) {
            setBlob(new Blob([target.uploaded.preview_text], { type: 'text/plain;charset=utf-8' }));
            setLoading(false);
          } else {
            setError(err instanceof Error ? err.message : 'Unable to load preview.');
            setLoading(false);
          }
        }
      });

    return () => {
      cancelled = true;
    };
  }, [target]);

  if (!target) return null;

  const fmt = target.format.toLowerCase().replace(/^\./, '');
  const canEditOrConvert = target.kind === 'generated' && Boolean(target.generated);

  const handleDownload = () => {
    triggerAuthenticatedDownload({
      id: target.id,
      filename: target.filename,
      downloadUrl: target.downloadUrl,
      storage: target.storage,
    }).catch(() => {});
  };

  const handleConvertSelect = async (nextFmt: string) => {
    if (!target.generated || !onConvert || !nextFmt || nextFmt === fmt) return;
    setConverting(true);
    try {
      await onConvert(target.generated, nextFmt);
    } finally {
      setConverting(false);
    }
  };

  const handleSubmitEdit = (instruction: string) => {
    const clean = instruction.trim();
    if (!clean || !target.generated || !onRequestEdit) return;
    setEditPrompt('');
    setEditOpen(false);
    onRequestEdit(target.generated, clean);
  };

  const renderViewer = () => {
    if (loading) return <div className="viewer-state">Loading {fmt.toUpperCase()} preview…</div>;
    if (error) return <div className="viewer-state viewer-state--error">{error}</div>;
    if (!blob) return <div className="viewer-state">No preview available.</div>;

    if (fmt === 'pdf') {
      return <PdfViewer blob={blob} filename={target.filename} onDownload={handleDownload} />;
    }
    if (fmt === 'docx') {
      return <DocxViewer blob={blob} filename={target.filename} onDownload={handleDownload} />;
    }
    if (fmt === 'pptx') {
      return <PptxViewer blob={blob} filename={target.filename} onDownload={handleDownload} />;
    }
    if (fmt === 'xlsx' || fmt === 'xls' || fmt === 'csv') {
      return <XlsxViewer blob={blob} filename={target.filename} format={fmt} onDownload={handleDownload} />;
    }
    return <TextCodeHtmlViewer blob={blob} filename={target.filename} format={fmt} onDownload={handleDownload} />;
  };

  return (
    <aside className="artifact-panel" aria-label="Document Preview Panel">
      <div className="artifact-panel-header">
        <div className="artifact-panel-title">
          <span className="file-ext-badge">{fmt.toUpperCase()}</span>
          <div className="artifact-panel-meta">
            <strong title={target.filename}>{target.filename}</strong>
            <span>
              {target.version ? `v${target.version} · ` : ''}
              {target.validation?.valid ? 'Verified' : target.kind === 'uploaded' ? 'Uploaded file' : 'Artifact'}
              {target.validation?.warnings?.length ? ` · ${target.validation.warnings.length} note(s)` : ''}
            </span>
          </div>
        </div>

        <div className="artifact-panel-actions">
          {canEditOrConvert && onConvert ? (
            <select
              className="viewer-select"
              aria-label="Convert artifact format"
              value=""
              disabled={converting || busy}
              onChange={e => handleConvertSelect(e.target.value)}
            >
              <option value="" disabled>
                {converting ? 'Converting…' : 'Convert…'}
              </option>
              {CONVERT_TARGETS.filter(f => f !== fmt).map(f => (
                <option key={f} value={f}>
                  Convert to .{f.toUpperCase()}
                </option>
              ))}
            </select>
          ) : null}

          {canEditOrConvert && onRequestEdit ? (
            <button
              type="button"
              className={`viewer-btn${editOpen ? ' viewer-btn--active' : ''}`}
              disabled={busy}
              onClick={() => setEditOpen(v => !v)}
            >
              Edit
            </button>
          ) : null}

          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close preview">
            <HugeiconsIcon icon={Cancel01Icon} size={17} strokeWidth={2} />
          </button>
        </div>
      </div>

      {target.validation?.warnings?.length ? (
        <div className="artifact-validation-bar">
          {target.validation.warnings.join(' · ')}
        </div>
      ) : null}

      {editOpen && canEditOrConvert ? (
        <div className="artifact-edit-bar">
          <div className="artifact-quick-chips">
            {QUICK_EDITS.map(q => (
              <button
                key={q.label}
                type="button"
                className="viewer-chip"
                disabled={busy}
                onClick={() => handleSubmitEdit(q.prompt)}
              >
                {q.label}
              </button>
            ))}
          </div>
          <form
            className="artifact-edit-form"
            onSubmit={e => {
              e.preventDefault();
              handleSubmitEdit(editPrompt);
            }}
          >
            <input
              type="text"
              placeholder="Describe edits (e.g. change font to Times New Roman, add slide 4, update row 3)…"
              value={editPrompt}
              onChange={e => setEditPrompt(e.target.value)}
              disabled={busy}
            />
            <button type="submit" className="viewer-btn viewer-btn--primary" disabled={busy || !editPrompt.trim()}>
              Apply Edit
            </button>
          </form>
        </div>
      ) : null}

      <div className="artifact-panel-body">
        <Suspense fallback={<div className="viewer-state">Loading viewer…</div>}>{renderViewer()}</Suspense>
      </div>
    </aside>
  );
}
