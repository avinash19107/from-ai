/**
 * Browser-Side Universal File Extractor for FROM AI.
 * Enables 24/7 file upload, visual previewing, and text extraction (PDF, DOCX,
 * PPTX, XLSX, CSV, TXT, MD, JSON, HTML, XML, code, images) for OpenRouter models
 * and as a seamless fallback whenever the Colab tunnel is reconnecting.
 */

import { saveArtifactBlob } from './artifactStore';
import type { UploadedDocument } from '../types';

const FULL_TEXT_MEM_CACHE = new Map<string, string>();
const IMAGE_DATA_URL_CACHE = new Map<string, string>();

export function cacheLocalDocText(docId: string, text: string): void {
  if (!docId || !text) return;
  FULL_TEXT_MEM_CACHE.set(docId, text);
}

export function getCachedLocalDocText(docId: string): string {
  return FULL_TEXT_MEM_CACHE.get(docId) || '';
}

export function getCachedImageDataUrl(docId: string): string {
  return IMAGE_DATA_URL_CACHE.get(docId) || '';
}

export async function blobToVisionDataUrl(blob: Blob, docId?: string): Promise<string> {
  if (docId && IMAGE_DATA_URL_CACHE.has(docId)) {
    return IMAGE_DATA_URL_CACHE.get(docId)!;
  }
  try {
    // Resize huge camera photos to max 1600px JPEG while keeping text sharp and compact for Vision APIs
    if (typeof createImageBitmap === 'function' && typeof document !== 'undefined') {
      const bmp = await createImageBitmap(blob);
      const maxEdge = 1600;
      const scale = Math.min(1, maxEdge / Math.max(bmp.width, bmp.height));
      const w = Math.max(1, Math.round(bmp.width * scale));
      const h = Math.max(1, Math.round(bmp.height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        ctx.drawImage(bmp, 0, 0, w, h);
        bmp.close();
        const dataUrl = canvas.toDataURL('image/jpeg', 0.86);
        if (docId) IMAGE_DATA_URL_CACHE.set(docId, dataUrl);
        return dataUrl;
      }
      bmp.close();
    }
  } catch {
    /* fallback to direct FileReader */
  }
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Failed to read image'));
    reader.readAsDataURL(blob);
  });
  if (docId && dataUrl) IMAGE_DATA_URL_CACHE.set(docId, dataUrl);
  return dataUrl;
}

function getExt(filename: string): string {
  const m = filename.toLowerCase().match(/(\.[a-z0-9]+)$/);
  return m ? m[1] : '';
}

function stripXmlTags(xml: string): string {
  return xml
    .replace(/<w:p\b[^>]*>/g, '\n')
    .replace(/<a:p\b[^>]*>/g, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

async function extractTextFromFile(file: File, ext: string): Promise<{ text: string; summaryLabel: string; kind: string; warnings: string[] }> {
  const warnings: string[] = [];

  if (file.type.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) {
    return {
      text: `[Uploaded image: ${file.name} (${Math.round(file.size / 1024)} KB)]`,
      summaryLabel: 'Image',
      kind: 'image',
      warnings: ['Visual OCR/Vision runs on private GPU models; image is ready for preview.'],
    };
  }

  if (ext === '.pdf') {
    const pdfjsLib = await import('pdfjs-dist');
    pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
      'pdfjs-dist/build/pdf.worker.min.mjs',
      import.meta.url
    ).toString();
    const buf = await file.arrayBuffer();
    const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(buf) });
    const doc = await loadingTask.promise;
    const pagesToRead = Math.min(doc.numPages, 60);
    const parts: string[] = [];
    for (let p = 1; p <= pagesToRead; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent();
      const pgTxt = tc.items.map(it => ('str' in it ? it.str : '')).join(' ').trim();
      if (pgTxt) parts.push(`[Page ${p}]\n${pgTxt}`);
    }
    loadingTask.destroy().catch(() => {});
    if (doc.numPages > pagesToRead) {
      warnings.push(`Extracted first ${pagesToRead} of ${doc.numPages} pages.`);
    }
    if (!parts.length) {
      warnings.push('Scanned PDF detected (no embedded text layer). Unlock private GPU models for OCR.');
    }
    return {
      text: parts.join('\n\n') || `[PDF: ${file.name}, ${doc.numPages} pages]`,
      summaryLabel: `${doc.numPages} page${doc.numPages === 1 ? '' : 's'}`,
      kind: 'pdf',
      warnings,
    };
  }

  if (ext === '.docx') {
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const xml = (await zip.file('word/document.xml')?.async('string')) || '';
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, 'application/xml');
    const body = doc.getElementsByTagNameNS('*', 'body')[0];

    const outLines: string[] = [];
    let tableCount = 0;

    const getText = (el: Element): string => {
      const ts = el.getElementsByTagNameNS('*', 't');
      let s = '';
      for (let i = 0; i < ts.length; i++) s += ts[i].textContent || '';
      return s.replace(/\s+/g, ' ').trim();
    };

    const formatTable = (tblEl: Element): string => {
      const trs = Array.from(tblEl.children).filter(c => c.localName === 'tr');
      const rows: string[][] = [];
      for (const tr of trs) {
        const tcs = Array.from(tr.children).filter(c => c.localName === 'tc');
        const cells = tcs.map(tc => getText(tc).replace(/\|/g, '\\|'));
        if (cells.some(Boolean)) rows.push(cells);
      }
      if (!rows.length) return '';
      const cols = Math.max(...rows.map(r => r.length));
      const pad = (r: string[]) => [...r, ...Array(Math.max(0, cols - r.length)).fill('')];
      const hdr = `| ${pad(rows[0]).join(' | ')} |`;
      const sep = `| ${Array(cols).fill('---').join(' | ')} |`;
      const bodyRows = rows.slice(1).map(r => `| ${pad(r).join(' | ')} |`);
      return [hdr, sep, ...bodyRows].join('\n');
    };

    const walk = (parent: Element) => {
      for (const child of Array.from(parent.children)) {
        if (child.localName === 'p') {
          const txt = getText(child);
          if (txt) outLines.push(txt);
        } else if (child.localName === 'tbl') {
          tableCount += 1;
          const md = formatTable(child);
          if (md) outLines.push(`\n**Table ${tableCount}:**\n${md}\n`);
        } else if (child.localName === 'sdt') {
          const content = Array.from(child.children).find(c => c.localName === 'sdtContent');
          if (content) walk(content);
        }
      }
    };

    if (body) walk(body);
    const text = outLines.join('\n').trim() || stripXmlTags(xml);
    return {
      text: text || `[Word document: ${file.name}]`,
      summaryLabel: tableCount ? `Word · ${tableCount} table${tableCount === 1 ? '' : 's'}` : 'Word document',
      kind: 'docx',
      warnings,
    };
  }

  if (ext === '.pptx') {
    const { default: JSZip } = await import('jszip');
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const slidePaths = Object.keys(zip.files)
      .filter(p => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
      .sort((a, b) => {
        const na = parseInt(a.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
        const nb = parseInt(b.match(/slide(\d+)\.xml/i)?.[1] || '0', 10);
        return na - nb;
      });
    const parts: string[] = [];
    for (let i = 0; i < slidePaths.length; i++) {
      const xml = (await zip.file(slidePaths[i])?.async('string')) || '';
      const txt = stripXmlTags(xml);
      if (txt) parts.push(`[Slide ${i + 1}]\n${txt}`);
    }
    return {
      text: parts.join('\n\n') || `[PowerPoint: ${file.name}]`,
      summaryLabel: `${slidePaths.length} slide${slidePaths.length === 1 ? '' : 's'}`,
      kind: 'pptx',
      warnings,
    };
  }

  if (ext === '.xlsx' || ext === '.xls' || ext === '.csv') {
    const XLSX = await import('xlsx');
    const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
    const parts: string[] = [];
    for (const name of wb.SheetNames.slice(0, 12)) {
      const csvTxt = XLSX.utils.sheet_to_csv(wb.Sheets[name]).slice(0, 12000);
      if (csvTxt.trim()) parts.push(`[Sheet: ${name}]\n${csvTxt}`);
    }
    return {
      text: parts.join('\n\n') || `[Spreadsheet: ${file.name}]`,
      summaryLabel: `${wb.SheetNames.length} sheet${wb.SheetNames.length === 1 ? '' : 's'}`,
      kind: 'spreadsheet',
      warnings,
    };
  }

  // Plain text, Markdown, JSON, HTML, XML, source code
  const raw = await file.text();
  const lines = raw.split(/\r?\n/).length;
  return {
    text: raw.slice(0, 60000),
    summaryLabel: `${lines} lines`,
    kind: 'text',
    warnings,
  };
}

export async function extractTextFromStoredBlob(blob: Blob, filename: string): Promise<string> {
  try {
    const ext = getExt(filename);
    const fileObj = blob instanceof File ? blob : new File([blob], filename, { type: blob.type || 'application/octet-stream' });
    const { text } = await extractTextFromFile(fileObj, ext);
    return text || '';
  } catch {
    return '';
  }
}

export async function extractFilesLocallyInBrowser(
  convId: string,
  files: File[],
  onProgress?: (pct: number) => void
): Promise<{ documents: UploadedDocument[]; errors: Array<{ filename: string; error: string }> }> {
  const documents: UploadedDocument[] = [];
  const errors: Array<{ filename: string; error: string }> = [];

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    onProgress?.(Math.min(90, Math.round(((i + 0.5) / files.length) * 90)));
    try {
      if (f.size > 25 * 1024 * 1024) {
        throw new Error('File exceeds 25 MB limit.');
      }
      const ext = getExt(f.name);
      const { text, summaryLabel, kind, warnings } = await extractTextFromFile(f, ext);
      const id = crypto.randomUUID ? crypto.randomUUID() : `local-doc-${Date.now()}-${i}`;
      await saveArtifactBlob(id, f);
      FULL_TEXT_MEM_CACHE.set(id, text);

      documents.push({
        id,
        conversation_id: convId,
        filename: f.name,
        extension: ext || '.txt',
        mime_type: f.type || 'application/octet-stream',
        size_bytes: f.size,
        file_kind: kind,
        summary_label: summaryLabel,
        metadata: { local_browser_extraction: true },
        preview_text: text.slice(0, 24000),
        ocr_used: false,
        warnings,
        total_tokens: Math.max(1, Math.ceil(text.length / 3.8)),
        raw_url: `local://${id}`,
        created_at: new Date().toISOString(),
      });
    } catch (err) {
      errors.push({
        filename: f.name,
        error: err instanceof Error ? err.message : 'Could not process file',
      });
    }
  }
  onProgress?.(100);
  return { documents, errors };
}
