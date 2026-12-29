/**
 * Unified Client-Side Artifact Materializer & Validator for FROM AI.
 *
 * Enables 100% model-independent real file generation (PDF, DOCX, PPTX, XLSX,
 * CSV, HTML, JSON, MD, TXT, SVG Charts & Diagrams) for 24/7 OpenRouter models
 * even when the private GPU backend is offline or locked, while enforcing the
 * exact same DocumentRuleProfile constraints and post-generation checks.
 *
 * Heavy libraries (jspdf, jszip, xlsx) are dynamically imported on demand so
 * initial page load stays zero-overhead.
 */

import type { ArtifactValidationReport, GeneratedFileItem } from '../types';
import {
  extractRuleProfile,
  type ArtifactFormat,
  type DocumentRuleProfile,
} from './documentRules';
import { saveArtifactBlob } from './artifactStore';

export interface StructuredSection {
  heading?: string;
  subheading?: string;
  paragraphs?: string[];
  bullets?: string[];
  code_blocks?: string[];
  code?: string;
  table?: { headers: string[]; rows: Array<Array<string | number>> };
  chart?: Record<string, unknown>;
  diagram?: Record<string, unknown>;
}

export interface StructuredSlide {
  title?: string;
  heading?: string;
  layout?: string;
  bullets?: string[];
  paragraphs?: string[];
  table?: { headers: string[]; rows: Array<Array<string | number>> };
  notes?: string;
}

export interface StructuredSheet {
  name?: string;
  headers?: string[];
  rows?: Array<Array<string | number>>;
}

export interface ArtifactSpec {
  format: ArtifactFormat;
  filename?: string;
  title?: string;
  subtitle?: string;
  markdown?: string;
  content?: string;
  data?: unknown;
  style?: {
    font_family?: string;
    font_size?: number;
    page_size?: 'letter' | 'a4';
    margins_in?: { top?: number; bottom?: number; left?: number; right?: number };
    alignment?: 'left' | 'center' | 'right' | 'justify';
    background_color?: string;
    accent_color?: string;
    theme?: 'light' | 'dark';
    page_limit?: number;
    header_text?: string;
    footer_text?: string;
    assignment_mode?: boolean;
    no_header_footer?: boolean;
    monochrome?: boolean;
    no_shading?: boolean;
    no_heading_borders?: boolean;
  };
  sections?: StructuredSection[];
  slides?: StructuredSlide[];
  sheets?: StructuredSheet[];
  chart_type?: string;
  labels?: string[];
  series?: Array<{ name?: string; values: number[]; color?: string }>;
  diagram_type?: string;
  direction?: 'TB' | 'LR';
  nodes?: Array<{ id: string; label: string; shape?: string }>;
  edges?: Array<{ from: string; to: string; label?: string }>;
  svg?: string;
}

const SUPPORTED_FORMATS = new Set<string>([
  'pdf',
  'docx',
  'pptx',
  'xlsx',
  'csv',
  'md',
  'txt',
  'html',
  'json',
  'svg',
]);

const DOC_BLOCK_RE = /```(?:from-doc|json)?\s*(\{[\s\S]*?\})\s*```/gi;
const CHART_BLOCK_RE = /```from-chart\s*(\{[\s\S]*?\})\s*```/gi;
const DIAGRAM_BLOCK_RE = /```from-diagram\s*(\{[\s\S]*?\})\s*```/gi;

const FABRICATION_PATTERNS = [
  /\[insert\s+(?:student|name|roll|id|screenshot|image|photo|output)[^\]]*\]/i,
  /\b(?:student\s*name\s*:\s*(?:john\s+doe|jane\s+doe|your\s+name|xxxx))\b/i,
  /\b(?:roll\s*(?:no|number)\s*:\s*(?:12345|00000|xxxx|your\s+roll))\b/i,
  /\b(?:placeholder\s+for\s+screenshot|fake\s+screenshot|simulated\s+screenshot)\b/i,
];

function parseJsonBlocks(re: RegExp, text: string): Array<Record<string, unknown>> {
  const results: Array<Record<string, unknown>> = [];
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text || '')) !== null) {
    const cleaned = m[1].trim().replace(/,\s*([}\]])/g, '$1');
    try {
      const parsed = JSON.parse(cleaned) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object') results.push(parsed);
    } catch {
      /* ignore malformed block */
    }
  }
  return results;
}

function isDocArtifactSpec(raw: Record<string, unknown>): boolean {
  const fmt = String(raw.format || '').toLowerCase().replace(/^\./, '');
  if (!SUPPORTED_FORMATS.has(fmt)) return false;
  return (
    'sections' in raw ||
    'slides' in raw ||
    'sheets' in raw ||
    'markdown' in raw ||
    'content' in raw ||
    'data' in raw ||
    'title' in raw ||
    'filename' in raw
  );
}

export function extractAllArtifactSpecs(
  assistantText: string,
  userPrompt: string,
  fallbackTitle: string,
  ruleProfile: DocumentRuleProfile
): Array<{ spec: ArtifactSpec; skillId: string }> {
  const out: Array<{ spec: ArtifactSpec; skillId: string }> = [];

  for (const raw of parseJsonBlocks(DOC_BLOCK_RE, assistantText)) {
    if (isDocArtifactSpec(raw)) {
      const fmt = String(raw.format || '').toLowerCase().replace(/^\./, '');
      out.push({
        spec: { ...(raw as unknown as ArtifactSpec), format: fmt as ArtifactFormat },
        skillId: formatToSkillId(fmt),
      });
    } else if (raw.chart_type && raw.series) {
      out.push({
        spec: {
          ...(raw as unknown as ArtifactSpec),
          format: 'svg',
          filename: String(raw.filename || raw.title || 'chart'),
        },
        skillId: 'chart-graph-generator',
      });
    } else if (raw.diagram_type && raw.nodes) {
      out.push({
        spec: {
          ...(raw as unknown as ArtifactSpec),
          format: 'svg',
          filename: String(raw.filename || raw.title || 'diagram'),
        },
        skillId: 'diagram-flowchart-generator',
      });
    }
  }
  for (const ch of parseJsonBlocks(CHART_BLOCK_RE, assistantText)) {
    out.push({
      spec: {
        ...(ch as unknown as ArtifactSpec),
        format: 'svg',
        filename: String(ch.filename || ch.title || 'chart'),
      },
      skillId: 'chart-graph-generator',
    });
  }
  for (const dg of parseJsonBlocks(DIAGRAM_BLOCK_RE, assistantText)) {
    out.push({
      spec: {
        ...(dg as unknown as ArtifactSpec),
        format: 'svg',
        filename: String(dg.filename || dg.title || 'diagram'),
      },
      skillId: 'diagram-flowchart-generator',
    });
  }

  // Fallback synthesis only if user requested format(s) AND Missing Evidence Gate did NOT trigger
  if (
    out.length === 0 &&
    ruleProfile.requested_formats.length > 0 &&
    ruleProfile.missing_evidence_items.length === 0 &&
    assistantText.trim().length > 20
  ) {
    const cleanText = stripAllArtifactBlocks(assistantText);
    for (const fmt of ruleProfile.requested_formats) {
      out.push({
        spec: {
          format: fmt,
          filename: fallbackTitle || 'from_document',
          title: fallbackTitle || 'Document',
          subtitle: 'Generated by FROM',
          markdown: cleanText,
        },
        skillId: formatToSkillId(fmt),
      });
    }
  }

  void userPrompt;
  return out;
}

export function stripAllArtifactBlocks(text: string): string {
  return (text || '')
    .replace(DOC_BLOCK_RE, (full, jsonStr: string) => {
      try {
        const parsed = JSON.parse(jsonStr.trim().replace(/,\s*([}\]])/g, '$1')) as Record<string, unknown>;
        if (
          parsed &&
          (isDocArtifactSpec(parsed) ||
            (parsed.chart_type && parsed.series) ||
            (parsed.diagram_type && parsed.nodes))
        ) {
          return '';
        }
      } catch {
        /* keep non-artifact json */
      }
      return full;
    })
    .replace(CHART_BLOCK_RE, '')
    .replace(DIAGRAM_BLOCK_RE, '')
    .trim();
}

function formatToSkillId(fmt: string): string {
  if (fmt === 'pdf') return 'pdf-creator-editor';
  if (fmt === 'docx') return 'word-creator-editor';
  if (fmt === 'pptx') return 'powerpoint-creator-editor';
  if (fmt === 'xlsx' || fmt === 'csv') return 'excel-spreadsheet-creator';
  if (fmt === 'html' || fmt === 'json') return 'code-project-generator';
  return 'research-report-writer';
}

function sanitizeFilename(raw: string, fmt: string): string {
  const base = (raw || 'document').replace(/\.[a-z0-9]+$/i, '');
  const clean = base.replace(/[^A-Za-z0-9._ -]+/g, '_').replace(/^[ ._]+|[ ._]+$/g, '') || 'document';
  return `${clean.slice(0, 72)}.${fmt}`;
}

function escXml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function markdownToSections(title: string, markdown: string): StructuredSection[] {
  const sections: StructuredSection[] = [];
  let current: StructuredSection = { heading: title || 'Overview', paragraphs: [], bullets: [], code_blocks: [] };
  const lines = (markdown || '').split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const stripped = lines[i].trim();
    if (!stripped) continue;

    if (stripped.startsWith('```')) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (codeLines.length) {
        current.code_blocks = current.code_blocks || [];
        current.code_blocks.push(codeLines.join('\n'));
      }
      continue;
    }

    if (stripped.startsWith('#')) {
      if (current.paragraphs?.length || current.bullets?.length || current.code_blocks?.length || current.table) {
        sections.push(current);
      }
      current = { heading: stripped.replace(/^#+\s*/, ''), paragraphs: [], bullets: [], code_blocks: [] };
      continue;
    }

    if (stripped.startsWith('|') && i + 1 < lines.length && lines[i + 1].includes('---')) {
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        const inner = lines[i].trim().replace(/^\||\|$/g, '');
        if (!/^[\s|:-]+$/.test(inner)) {
          rows.push(inner.split('|').map(c => c.trim()));
        }
        i++;
      }
      i--;
      if (rows.length) {
        current.table = { headers: rows[0], rows: rows.slice(1) };
      }
      continue;
    }

    if (/^([-*•]|\d+\.)\s+/.test(stripped)) {
      current.bullets = current.bullets || [];
      current.bullets.push(stripped.replace(/^([-*•]|\d+\.)\s+/, ''));
      continue;
    }

    current.paragraphs = current.paragraphs || [];
    current.paragraphs.push(stripped);
  }

  if (current.paragraphs?.length || current.bullets?.length || current.code_blocks?.length || current.table) {
    sections.push(current);
  }
  return sections;
}

function normalizeSpec(
  rawSpec: ArtifactSpec,
  profile?: DocumentRuleProfile
): { spec: ArtifactSpec; repairs: string[] } {
  const spec: ArtifactSpec = JSON.parse(JSON.stringify(rawSpec));
  const repairs: string[] = [];

  if (!spec.title?.trim()) {
    spec.title = (spec.filename || 'Document').replace(/[_-]+/g, ' ').trim();
    repairs.push('Added missing document title');
  }

  const style = { ...(spec.style || {}) };
  const explicitNonAssignment = style.assignment_mode === false && profile && !profile.enforce_assignment_rules;
  const useAssignment =
    (spec.format === 'docx' || spec.format === 'pdf') &&
    !explicitNonAssignment &&
    (Boolean(style.assignment_mode) || Boolean(profile?.enforce_assignment_rules) || (!profile && style.theme !== 'dark'));

  if (useAssignment) {
    style.assignment_mode = true;
    style.no_header_footer = true;
    style.monochrome = true;
    style.no_shading = true;
    style.no_heading_borders = true;
    style.font_family = 'Times New Roman';
    style.font_size = 12;
    style.alignment = 'justify';
    style.background_color = '#ffffff';
    style.accent_color = '#000000';
    style.theme = 'light';
    delete style.header_text;
    delete style.footer_text;
    repairs.push('Enforced 16-rule Assignment DOCX/PDF standard');
  }

  if (profile) {
    if (profile.style.page_size) style.page_size = profile.style.page_size;
    if (profile.style.margins_in && !style.margins_in) {
      style.margins_in = profile.style.margins_in;
      repairs.push(`Applied margins: ${profile.style.margins_in.top}in`);
    }
    if (profile.style.page_limit && !style.page_limit) style.page_limit = profile.style.page_limit;
    if (!useAssignment) {
      if (profile.style.font_family && !style.font_family) style.font_family = profile.style.font_family;
      if (profile.style.font_size && !style.font_size) style.font_size = profile.style.font_size;
      if (profile.style.alignment && !style.alignment) style.alignment = profile.style.alignment;
      if (profile.style.background_color && !style.background_color) style.background_color = profile.style.background_color;
      if (profile.style.theme && !style.theme) style.theme = profile.style.theme;
    }
  }
  spec.style = style;

  if (
    !spec.sections?.length &&
    !spec.slides?.length &&
    !spec.sheets?.length &&
    !spec.nodes?.length &&
    !spec.series?.length &&
    spec.markdown
  ) {
    spec.sections = markdownToSections(spec.title || 'Document', spec.markdown);
  }

  // Rescue any 1x1 code table into plain indented left-aligned code_blocks (Rule 15)
  if (useAssignment && Array.isArray(spec.sections)) {
    spec.sections = spec.sections.map(sec => {
      const copy: StructuredSection = { ...sec, code_blocks: [...(sec.code_blocks || [])] };
      if (copy.code?.trim()) {
        copy.code_blocks!.push(copy.code);
        delete copy.code;
      }
      if (copy.table && copy.table.headers.length === 1 && (copy.table.rows || []).length <= 1) {
        if (/(code|command|script|yaml|terminal|bash|python)/i.test(String(copy.table.headers[0] || ''))) {
          const txt = (copy.table.rows || []).map(r => String(r[0] ?? '')).join('\n') || String(copy.table.headers[0]);
          copy.code_blocks!.push(txt);
          delete copy.table;
          repairs.push('Moved code out of table into plain indented paragraphs (Rule 15)');
        }
      }
      return copy;
    });
  }

  return { spec, repairs };
}

// ---------------------------------------------------------------------------
// SVG Chart & Flowchart Renderer (matches Python doc_generator.py visually)
// ---------------------------------------------------------------------------

const PALETTE = ['#3b82f6', '#10b981', '#f59e0b', '#ec4899', '#8b5cf6', '#06b6d4', '#ef4444', '#84cc16'];

export function renderClientChartSvg(spec: ArtifactSpec): string {
  const chartType = String(spec.chart_type || 'bar').toLowerCase();
  const title = escXml(spec.title || 'Chart');
  const labels = (spec.labels || []).map(String);
  const series = (spec.series || []).map((s, i) => ({
    name: String(s.name || `Series ${i + 1}`),
    values: (s.values || []).map(v => (Number.isFinite(Number(v)) ? Number(v) : 0)),
    color: s.color || PALETTE[i % PALETTE.length],
  }));
  if (!series.length) series.push({ name: 'Series 1', values: [10, 20, 15], color: PALETTE[0] });
  const maxLen = Math.max(labels.length, ...series.map(s => s.values.length));
  while (labels.length < maxLen) labels.push(`Item ${labels.length + 1}`);

  const w = 760;
  const h = 440;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">`,
    '<rect width="100%" height="100%" rx="12" fill="#0d1117"/>',
    `<text x="36" y="42" fill="#f8fafc" font-family="Helvetica, Arial, sans-serif" font-size="18" font-weight="700">${title}</text>`,
  ];

  if (chartType === 'pie' || chartType === 'doughnut' || chartType === 'donut') {
    const vals = series[0].values;
    const total = vals.reduce((a, b) => a + Math.max(0, b), 0) || 1;
    const cx = 240;
    const cy = 240;
    const r = 145;
    let angle = -Math.PI / 2;
    vals.forEach((v, i) => {
      const frac = Math.max(0, v) / total;
      const sweep = frac * 2 * Math.PI;
      const x1 = cx + r * Math.cos(angle);
      const y1 = cy + r * Math.sin(angle);
      const x2 = cx + r * Math.cos(angle + sweep);
      const y2 = cy + r * Math.sin(angle + sweep);
      const col = PALETTE[i % PALETTE.length];
      if (frac >= 0.9999) {
        parts.push(`<circle cx="${cx}" cy="${cy}" r="${r}" fill="${col}"/>`);
      } else if (frac > 0) {
        const large = sweep > Math.PI ? 1 : 0;
        parts.push(
          `<path d="M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${large} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z" fill="${col}" stroke="#0d1117" stroke-width="2"/>`
        );
      }
      angle += sweep;
    });
    if (chartType !== 'pie') {
      parts.push(`<circle cx="${cx}" cy="${cy}" r="${Math.round(r * 0.52)}" fill="#0d1117"/>`);
    }
    labels.slice(0, 12).forEach((lbl, i) => {
      const ly = 105 + i * 26;
      const val = vals[i] ?? 0;
      const pct = ((Math.max(0, val) / total) * 100).toFixed(1);
      parts.push(`<rect x="435" y="${ly - 11}" width="12" height="12" rx="3" fill="${PALETTE[i % PALETTE.length]}"/>`);
      parts.push(
        `<text x="456" y="${ly}" fill="#e2e8f0" font-family="Helvetica, Arial, sans-serif" font-size="12.5">${escXml(lbl.slice(0, 24))} (${val} · ${pct}%)</text>`
      );
    });
  } else {
    const padL = 74;
    const padR = 36;
    const padT = 76;
    const padB = 82;
    const plotW = w - padL - padR;
    const plotH = h - padT - padB;
    const allVals = series.flatMap(s => s.values);
    const minV = Math.min(0, ...allVals);
    let maxV = Math.max(...allVals);
    if (maxV <= minV) maxV = minV + 10;
    const span = maxV - minV;
    const yPos = (val: number) => padT + plotH - ((val - minV) / span) * plotH;

    for (let t = 0; t <= 5; t++) {
      const tv = minV + (span * t) / 5;
      const yp = yPos(tv);
      parts.push(`<line x1="${padL}" y1="${yp.toFixed(1)}" x2="${w - padR}" y2="${yp.toFixed(1)}" stroke="#1e293b" stroke-width="1"/>`);
      parts.push(
        `<text x="${padL - 10}" y="${(yp + 4).toFixed(1)}" text-anchor="end" fill="#94a3b8" font-family="Helvetica, Arial, sans-serif" font-size="11">${tv.toFixed(1)}</text>`
      );
    }
    parts.push(`<line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + plotH}" stroke="#475569" stroke-width="1.2"/>`);
    parts.push(`<line x1="${padL}" y1="${padT + plotH}" x2="${w - padR}" y2="${padT + plotH}" stroke="#475569" stroke-width="1.2"/>`);

    const n = Math.max(1, labels.length);
    const stepX = plotW / n;
    const zeroY = yPos(0);

    if (chartType === 'bar') {
      const grpW = stepX * 0.72;
      const barW = Math.max(6, grpW / series.length);
      series.forEach((s, si) => {
        s.values.slice(0, n).forEach((val, ci) => {
          const bx = padL + ci * stepX + (stepX - grpW) / 2 + si * barW;
          const by = Math.min(yPos(val), zeroY);
          const bh = Math.max(2, Math.abs(yPos(val) - zeroY));
          parts.push(`<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${Math.max(4, barW - 3).toFixed(1)}" height="${bh.toFixed(1)}" rx="3" fill="${s.color}"/>`);
        });
      });
    } else {
      series.forEach(s => {
        const pts = s.values.slice(0, n).map((val, ci) => [padL + (ci + 0.5) * stepX, yPos(val)] as const);
        if (chartType === 'area' && pts.length) {
          const poly = `${pts[0][0].toFixed(1)},${zeroY.toFixed(1)} ${pts.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')} ${pts[pts.length - 1][0].toFixed(1)},${zeroY.toFixed(1)}`;
          parts.push(`<polygon points="${poly}" fill="${s.color}" fill-opacity="0.22"/>`);
        }
        if (chartType !== 'scatter' && pts.length >= 2) {
          parts.push(
            `<polyline points="${pts.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}" fill="none" stroke="${s.color}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>`
          );
        }
        pts.forEach(([px, py]) => {
          parts.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4.2" fill="${s.color}" stroke="#0d1117" stroke-width="1.5"/>`);
        });
      });
    }

    labels.forEach((lbl, ci) => {
      const lx = padL + (ci + 0.5) * stepX;
      parts.push(
        `<text x="${lx.toFixed(1)}" y="${padT + plotH + 22}" text-anchor="middle" fill="#cbd5e1" font-family="Helvetica, Arial, sans-serif" font-size="11">${escXml(lbl.slice(0, 16))}</text>`
      );
    });
  }

  parts.push('</svg>');
  return parts.join('\n');
}

export function renderClientDiagramSvg(spec: ArtifactSpec): string {
  const title = escXml(spec.title || 'Diagram');
  const dir = String(spec.direction || 'TB').toUpperCase();
  const nodes = (spec.nodes || []).length
    ? (spec.nodes || []).map((n, i) => ({
        id: String(n.id || `n${i + 1}`),
        label: String(n.label || n.id || `Step ${i + 1}`),
        shape: String(n.shape || 'rounded').toLowerCase(),
      }))
    : [
        { id: 'n1', label: 'Start', shape: 'rounded' },
        { id: 'n2', label: 'Process', shape: 'rect' },
        { id: 'n3', label: 'Finish', shape: 'rounded' },
      ];
  const idSet = new Set(nodes.map(n => n.id));
  const edges = (spec.edges || [])
    .filter(e => e.from && e.to)
    .map(e => {
      if (!idSet.has(e.from)) {
        nodes.push({ id: e.from, label: e.from, shape: 'rounded' });
        idSet.add(e.from);
      }
      if (!idSet.has(e.to)) {
        nodes.push({ id: e.to, label: e.to, shape: 'rounded' });
        idSet.add(e.to);
      }
      return { from: e.from, to: e.to, label: String(e.label || '') };
    });

  const indeg = new Map<string, number>(nodes.map(n => [n.id, 0]));
  const adj = new Map<string, string[]>(nodes.map(n => [n.id, []]));
  edges.forEach(e => {
    adj.get(e.from)?.push(e.to);
    indeg.set(e.to, (indeg.get(e.to) || 0) + 1);
  });

  const layerOf = new Map<string, number>();
  const q = nodes.filter(n => (indeg.get(n.id) || 0) === 0).map(n => n.id);
  if (!q.length) q.push(nodes[0].id);
  q.forEach(id => layerOf.set(id, 0));
  for (let i = 0; i < q.length; i++) {
    const cur = q[i];
    for (const nxt of adj.get(cur) || []) {
      const nl = (layerOf.get(cur) || 0) + 1;
      if (!layerOf.has(nxt) || (nl > (layerOf.get(nxt) || 0) && nl < nodes.length)) {
        layerOf.set(nxt, nl);
        q.push(nxt);
      }
    }
  }
  nodes.forEach((n, idx) => {
    if (!layerOf.has(n.id)) layerOf.set(n.id, idx);
  });

  const layers = new Map<number, typeof nodes>();
  nodes.forEach(n => {
    const l = layerOf.get(n.id) || 0;
    const arr = layers.get(l) || [];
    arr.push(n);
    layers.set(l, arr);
  });

  const nw = 176;
  const nh = 54;
  const gx = 64;
  const gy = 56;
  const numL = layers.size;
  const maxB = Math.max(...Array.from(layers.values()).map(v => v.length));
  const svgW = Math.max(560, 80 + (dir === 'LR' ? numL : maxB) * (nw + gx));
  const svgH = Math.max(320, 110 + (dir === 'LR' ? maxB : numL) * (nh + gy));

  const pos = new Map<string, [number, number]>();
  Array.from(layers.keys())
    .sort((a, b) => a - b)
    .forEach((lk, li) => {
      const grp = layers.get(lk) || [];
      grp.forEach((n, bi) => {
        if (dir === 'LR') {
          const cx = 60 + nw / 2 + li * (nw + gx);
          const totalH = grp.length * nh + (grp.length - 1) * gy;
          const cy = 70 + (svgH - 90 - totalH) / 2 + nh / 2 + bi * (nh + gy);
          pos.set(n.id, [cx, cy]);
        } else {
          const totalW = grp.length * nw + (grp.length - 1) * gx;
          const cx = (svgW - totalW) / 2 + nw / 2 + bi * (nw + gx);
          const cy = 96 + nh / 2 + li * (nh + gy);
          pos.set(n.id, [cx, cy]);
        }
      });
    });

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${Math.round(svgW)} ${Math.round(svgH)}" width="${Math.round(svgW)}" height="${Math.round(svgH)}">`,
    '<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="#60a5fa"/></marker></defs>',
    '<rect width="100%" height="100%" rx="12" fill="#0d1117"/>',
    `<text x="30" y="38" fill="#f8fafc" font-family="Helvetica, Arial, sans-serif" font-size="18" font-weight="700">${title}</text>`,
  ];

  edges.forEach(e => {
    const p1 = pos.get(e.from);
    const p2 = pos.get(e.to);
    if (!p1 || !p2) return;
    const dx = p2[0] - p1[0];
    const dy = p2[1] - p1[1];
    const [sx, sy, ex, ey] =
      Math.abs(dx) > Math.abs(dy)
        ? [p1[0] + (dx > 0 ? nw / 2 : -nw / 2), p1[1], p2[0] - (dx > 0 ? nw / 2 + 4 : -(nw / 2 + 4)), p2[1]]
        : [p1[0], p1[1] + (dy > 0 ? nh / 2 : -nh / 2), p2[0], p2[1] - (dy > 0 ? nh / 2 + 4 : -(nh / 2 + 4))];
    parts.push(`<line x1="${sx.toFixed(1)}" y1="${sy.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="#60a5fa" stroke-width="2" marker-end="url(#arr)"/>`);
    if (e.label) {
      parts.push(`<text x="${((sx + ex) / 2).toFixed(1)}" y="${((sy + ey) / 2 - 6).toFixed(1)}" text-anchor="middle" fill="#93c5fd" font-family="Helvetica, Arial, sans-serif" font-size="11">${escXml(e.label.slice(0, 20))}</text>`);
    }
  });

  nodes.forEach(n => {
    const p = pos.get(n.id);
    if (!p) return;
    const [cx, cy] = p;
    const x = cx - nw / 2;
    const y = cy - nh / 2;
    if (n.shape === 'diamond') {
      parts.push(`<polygon points="${cx},${y - 5} ${x + nw + 5},${cy} ${cx},${y + nh + 5} ${x - 5},${cy}" fill="#1e293b" stroke="#f59e0b" stroke-width="2"/>`);
    } else if (n.shape === 'circle') {
      parts.push(`<ellipse cx="${cx}" cy="${cy}" rx="${nw / 2}" ry="${nh / 2}" fill="#1e293b" stroke="#10b981" stroke-width="2"/>`);
    } else {
      parts.push(`<rect x="${x}" y="${y}" width="${nw}" height="${nh}" rx="${n.shape === 'rounded' ? 14 : 4}" fill="#172033" stroke="#3b82f6" stroke-width="2"/>`);
    }
    parts.push(`<text x="${cx}" y="${cy + 4}" text-anchor="middle" fill="#f8fafc" font-family="Helvetica, Arial, sans-serif" font-size="12.5" font-weight="600">${escXml(n.label.slice(0, 28))}</text>`);
  });

  parts.push('</svg>');
  return parts.join('\n');
}

// ---------------------------------------------------------------------------
// Real Binary Generators (PDF, DOCX, PPTX, XLSX, CSV, HTML, JSON, MD, TXT, SVG)
// ---------------------------------------------------------------------------

async function buildPdfBlob(spec: ArtifactSpec): Promise<{ blob: Blob; pages: number }> {
  const { jsPDF } = await import('jspdf');
  const { default: autoTable } = await import('jspdf-autotable');

  const style = spec.style || {};
  const assignment = Boolean(style.assignment_mode);
  const noHeaderFooter = Boolean(style.no_header_footer) || assignment;
  const noShading = Boolean(style.no_shading) || assignment;
  const pageSize = style.page_size === 'a4' ? 'a4' : 'letter';
  const doc = new jsPDF({ unit: 'pt', format: pageSize });
  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const defM = assignment ? 1.0 : 0.85;
  const mLeft = (style.margins_in?.left ?? defM) * 72;
  const mRight = (style.margins_in?.right ?? defM) * 72;
  const mTop = (style.margins_in?.top ?? defM) * 72;
  const mBottom = (style.margins_in?.bottom ?? defM) * 72;
  const maxW = pageW - mLeft - mRight;
  const baseFontSize = assignment ? 12 : style.font_size || 10.5;
  const titleFontSize = assignment ? 14 : Math.min(24, baseFontSize * 2);
  const headingFontSize = assignment ? 12 : baseFontSize + 3;
  const famLower = (style.font_family || '').toLowerCase();
  const pdfFont = assignment || famLower.includes('times') || famLower.includes('georgia')
    ? 'times'
    : famLower.includes('courier') || famLower.includes('mono')
      ? 'courier'
      : 'helvetica';

  let y = mTop;
  const ensureSpace = (needed: number) => {
    if (y + needed > pageH - mBottom) {
      doc.addPage();
      y = mTop;
    }
  };

  // Rule 5 & 7: Main title = plain centered 14 pt bold #000000
  doc.setFont(pdfFont, 'bold');
  doc.setFontSize(titleFontSize);
  doc.setTextColor(0, 0, 0);
  const titleLines = doc.splitTextToSize(spec.title || 'Document', maxW) as string[];
  if (assignment) {
    doc.text(titleLines, pageW / 2, y + 14, { align: 'center' });
  } else {
    doc.text(titleLines, mLeft, y + 16);
  }
  y += titleLines.length * (titleFontSize * 1.25) + 10;

  if (spec.subtitle) {
    doc.setFont(pdfFont, 'normal');
    doc.setFontSize(baseFontSize);
    doc.setTextColor(assignment ? 0 : 71, assignment ? 0 : 85, assignment ? 0 : 105);
    const subLines = doc.splitTextToSize(spec.subtitle, maxW) as string[];
    if (assignment) {
      doc.text(subLines, pageW / 2, y, { align: 'center' });
    } else {
      doc.text(subLines, mLeft, y);
    }
    y += subLines.length * (baseFontSize * 1.15) + 12;
  }

  for (const sec of spec.sections || []) {
    if (sec.heading) {
      ensureSpace(28);
      doc.setFont(pdfFont, 'bold');
      doc.setFontSize(headingFontSize);
      doc.setTextColor(assignment ? 0 : 30, assignment ? 0 : 58, assignment ? 0 : 138);
      const hLines = doc.splitTextToSize(sec.heading, maxW) as string[];
      doc.text(hLines, mLeft, y + 12, assignment ? { maxWidth: maxW, align: 'justify' } : undefined);
      y += hLines.length * (headingFontSize * 1.15) + 8;
    }
    if (sec.subheading) {
      ensureSpace(22);
      doc.setFont(pdfFont, 'bold');
      doc.setFontSize(baseFontSize);
      doc.setTextColor(0, 0, 0);
      const shLines = doc.splitTextToSize(sec.subheading, maxW) as string[];
      doc.text(shLines, mLeft, y + 10, assignment ? { maxWidth: maxW, align: 'justify' } : undefined);
      y += shLines.length * (baseFontSize * 1.15) + 6;
    }

    doc.setFont(pdfFont, 'normal');
    doc.setFontSize(baseFontSize);
    doc.setTextColor(0, 0, 0);

    for (const p of sec.paragraphs || []) {
      const pLines = doc.splitTextToSize(String(p), maxW) as string[];
      ensureSpace(pLines.length * (baseFontSize * 1.15) + 6);
      if (assignment) {
        doc.text(String(p), mLeft, y, { maxWidth: maxW, align: 'justify', lineHeightFactor: 1.15 });
        y += pLines.length * (baseFontSize * 1.15) + 8;
      } else {
        for (const ln of pLines) {
          ensureSpace(baseFontSize * 1.45);
          doc.text(ln, mLeft, y);
          y += baseFontSize * 1.35;
        }
        y += 6;
      }
    }

    for (const b of sec.bullets || []) {
      const bText = `•  ${String(b)}`;
      const bLines = doc.splitTextToSize(bText, maxW - 18) as string[];
      ensureSpace(bLines.length * (baseFontSize * 1.12) + 4);
      doc.text(bText, mLeft + 16, y, {
        maxWidth: maxW - 18,
        align: assignment ? 'justify' : 'left',
        lineHeightFactor: 1.12,
      });
      y += bLines.length * (baseFontSize * 1.12) + 4;
    }

    // Rule 15: Plain indented left-aligned code lines (12 pt, 1.05 spacing, never in tables)
    for (const codeBlk of sec.code_blocks || []) {
      for (const line of String(codeBlk).split(/\r?\n/)) {
        ensureSpace(baseFontSize * 1.05 + 2);
        doc.text(line || ' ', mLeft + 24, y);
        y += baseFontSize * 1.05;
      }
      y += 6;
    }

    if (sec.table?.headers?.length) {
      ensureSpace(64);
      autoTable(doc, {
        startY: y,
        head: [sec.table.headers.map(String)],
        body: (sec.table.rows || []).map(r => sec.table!.headers.map((_, i) => String(r[i] ?? ''))),
        margin: { left: mLeft, right: mRight, top: mTop, bottom: mBottom },
        theme: noShading ? 'grid' : 'striped',
        styles: {
          font: pdfFont,
          fontSize: assignment ? 12 : Math.max(8.5, baseFontSize - 1),
          textColor: [0, 0, 0],
          halign: 'left',
          lineColor: [0, 0, 0],
          lineWidth: 0.5,
          cellPadding: 5,
          fillColor: false as unknown as undefined,
        },
        headStyles: noShading
          ? { fillColor: false as unknown as undefined, textColor: [0, 0, 0], fontStyle: 'bold', halign: 'left', lineColor: [0, 0, 0], lineWidth: 0.5 }
          : { fillColor: [30, 58, 138], textColor: 255, fontStyle: 'bold', halign: 'left' },
        alternateRowStyles: noShading ? { fillColor: false as unknown as undefined } : { fillColor: [248, 250, 252] },
      });
      y = ((doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY || y + 40) + 12;
    }
  }

  const totalPages = doc.getNumberOfPages();
  // Rule 4: Zero headers/footers/page numbers in assignment mode!
  if (!noHeaderFooter) {
    for (let p = 1; p <= totalPages; p++) {
      doc.setPage(p);
      doc.setFont(pdfFont, 'normal');
      doc.setFontSize(9);
      doc.setTextColor(107, 114, 128);
      if (style.header_text) {
        doc.text(style.header_text, pageW - mRight, 30, { align: 'right' });
      }
      const footerLabel = style.footer_text ? `${style.footer_text}  |  Page ${p} of ${totalPages}` : `Page ${p} of ${totalPages}`;
      doc.text(footerLabel, pageW - mRight, pageH - 28, { align: 'right' });
    }
  }

  return { blob: doc.output('blob'), pages: totalPages };
}

async function buildDocxBlob(spec: ArtifactSpec): Promise<Blob> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();

  const style = spec.style || {};
  const assignment = Boolean(style.assignment_mode);
  const noShading = Boolean(style.no_shading) || assignment;
  const fontName = escXml(assignment ? 'Times New Roman' : style.font_family || 'Calibri');
  const bodyHalfPt = assignment ? 24 : Math.round((style.font_size || 11) * 2); // 12pt = 24 half-pt
  const titleHalfPt = assignment ? 28 : 40; // 14pt = 28 half-pt
  const pageW = style.page_size === 'a4' ? 11906 : 12240;
  const pageH = style.page_size === 'a4' ? 16838 : 15840;
  const defM = assignment ? 1.0 : 0.85;
  const mTop = Math.round((style.margins_in?.top ?? defM) * 1440);
  const mBottom = Math.round((style.margins_in?.bottom ?? defM) * 1440);
  const mLeft = Math.round((style.margins_in?.left ?? defM) * 1440);
  const mRight = Math.round((style.margins_in?.right ?? defM) * 1440);
  const proseJc = assignment ? 'both' : style.alignment === 'justify' ? 'both' : style.alignment || 'left';

  const rFontsXml = `<w:rFonts w:ascii="${fontName}" w:hAnsi="${fontName}" w:cs="${fontName}" w:eastAsia="${fontName}"/>`;

  const makePara = (
    text: string,
    opts?: {
      bold?: boolean;
      italic?: boolean;
      size?: number;
      color?: string;
      spaceAfter?: number;
      spaceBefore?: number;
      lineTwips?: number;
      jc?: string;
      indentLeft?: number;
      hanging?: number;
    }
  ) => {
    const sz = opts?.size ?? bodyHalfPt;
    const col = opts?.color ?? '000000';
    const b = opts?.bold ? '<w:b/>' : '';
    const it = opts?.italic ? '<w:i/>' : '';
    const line = opts?.lineTwips ?? 276; // 1.15 * 240 = 276
    const indent =
      opts?.indentLeft != null
        ? `<w:ind w:left="${opts.indentLeft}"${opts.hanging ? ` w:hanging="${opts.hanging}"` : ''}/>`
        : '';
    const sb = opts?.spaceBefore ? ` w:before="${opts.spaceBefore}"` : '';
    return `<w:p><w:pPr><w:jc w:val="${opts?.jc ?? proseJc}"/><w:spacing${sb} w:after="${opts?.spaceAfter ?? 120}" w:line="${line}" w:lineRule="auto"/>${indent}</w:pPr><w:r><w:rPr>${rFontsXml}${b}${it}<w:color w:val="${col}"/><w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr><w:t xml:space="preserve">${escXml(text)}</w:t></w:r></w:p>`;
  };

  // Rule 5 & 7: Main title = plain centered 14pt bold #000000 (NO table, NO border box)
  const bodyParts: string[] = [
    makePara(spec.title || 'Document', {
      bold: true,
      size: titleHalfPt,
      color: assignment ? '000000' : '182240',
      jc: assignment ? 'center' : 'left',
      spaceAfter: 120,
      lineTwips: 276,
    }),
  ];
  if (spec.subtitle) {
    bodyParts.push(
      makePara(spec.subtitle, {
        size: bodyHalfPt,
        color: assignment ? '000000' : '646E7D',
        jc: assignment ? 'center' : 'left',
        spaceAfter: 180,
        lineTwips: 276,
      })
    );
  }

  for (const sec of spec.sections || []) {
    if (sec.heading) {
      bodyParts.push(
        makePara(sec.heading, {
          bold: true,
          size: bodyHalfPt,
          color: assignment ? '000000' : '1E3A8A',
          jc: proseJc,
          spaceBefore: 160,
          spaceAfter: 80,
          lineTwips: 276,
        })
      );
    }
    if (sec.subheading) {
      bodyParts.push(
        makePara(sec.subheading, {
          bold: true,
          size: bodyHalfPt,
          color: '000000',
          jc: proseJc,
          spaceBefore: 100,
          spaceAfter: 60,
          lineTwips: 276,
        })
      );
    }
    for (const p of sec.paragraphs || []) {
      bodyParts.push(makePara(String(p), { jc: proseJc, lineTwips: 276, spaceAfter: 120 }));
    }
    for (const b of sec.bullets || []) {
      bodyParts.push(
        makePara(`•  ${String(b)}`, {
          jc: proseJc,
          indentLeft: 460,
          hanging: 220,
          lineTwips: 269, // 1.12 * 240
          spaceAfter: 60,
        })
      );
    }
    // Rule 15: Plain indented left-aligned code paragraphs (12pt, 1.05 = 252, never inside a table)
    for (const codeBlk of sec.code_blocks || []) {
      for (const line of String(codeBlk).split(/\r?\n/)) {
        bodyParts.push(
          makePara(line, {
            jc: 'left',
            indentLeft: 500,
            lineTwips: 252, // 1.05 * 240
            spaceAfter: 20,
          })
        );
      }
      bodyParts.push(makePara('', { jc: 'left', spaceAfter: 60, lineTwips: 240 }));
    }

    // Rule 8, 10, 12, 14: Plain thin black grid borders, ZERO w:shd in assignment mode, Left-aligned cells, 1.08 = 259
    if (sec.table?.headers?.length) {
      const headers = sec.table.headers.map(String);
      const makeCell = (txt: string, isHeader: boolean, altRow: boolean) => {
        const shd = noShading
          ? ''
          : `<w:shd w:val="clear" w:color="auto" w:fill="${isHeader ? '1E3A8A' : altRow ? 'F3F6FB' : 'FFFFFF'}"/>`;
        const color = !noShading && isHeader ? 'FFFFFF' : '000000';
        const bold = isHeader ? '<w:b/>' : '';
        return `<w:tc><w:tcPr>${shd}</w:tcPr><w:p><w:pPr><w:jc w:val="left"/><w:spacing w:before="40" w:after="40" w:line="259" w:lineRule="auto"/></w:pPr><w:r><w:rPr>${rFontsXml}${bold}<w:color w:val="${color}"/><w:sz w:val="${bodyHalfPt}"/><w:szCs w:val="${bodyHalfPt}"/></w:rPr><w:t xml:space="preserve">${escXml(txt)}</w:t></w:r></w:p></w:tc>`;
      };
      const hdrRow = `<w:tr>${headers.map(h => makeCell(h, true, false)).join('')}</w:tr>`;
      const dataRows = (sec.table.rows || [])
        .map((r, ri) => `<w:tr>${headers.map((_, ci) => makeCell(String(r[ci] ?? ''), false, ri % 2 === 1)).join('')}</w:tr>`)
        .join('');
      const bdrCol = assignment ? '000000' : 'CBD5E1';
      bodyParts.push(
        `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/><w:tblBorders><w:top w:val="single" w:sz="4" w:color="${bdrCol}"/><w:bottom w:val="single" w:sz="4" w:color="${bdrCol}"/><w:left w:val="single" w:sz="4" w:color="${bdrCol}"/><w:right w:val="single" w:sz="4" w:color="${bdrCol}"/><w:insideH w:val="single" w:sz="4" w:color="${bdrCol}"/><w:insideV w:val="single" w:sz="4" w:color="${bdrCol}"/></w:tblBorders></w:tblPr>${hdrRow}${dataRows}</w:tbl>`
      );
      bodyParts.push(makePara('', { jc: 'left', spaceAfter: 80, lineTwips: 240 }));
    }
  }

  // Rule 4: Zero header/footer XML parts or references!
  const docXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyParts.join('\n')}
    <w:sectPr>
      <w:pgSz w:w="${pageW}" w:h="${pageH}"/>
      <w:pgMar w:top="${mTop}" w:right="${mRight}" w:bottom="${mBottom}" w:left="${mLeft}"/>
    </w:sectPr>
  </w:body>
</w:document>`;

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`
  );
  zip.file('word/document.xml', docXml);
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`
  );

  return zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
}

async function buildPptxBlob(spec: ArtifactSpec): Promise<{ blob: Blob; slideCount: number }> {
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();

  const style = spec.style || {};
  const isLight = style.theme === 'light' || style.background_color?.toLowerCase() === '#ffffff';
  const bgHex = (style.background_color || (isLight ? '#FFFFFF' : '#0F121C')).replace('#', '').toUpperCase();
  const fgHex = isLight ? '0F172A' : 'F5F7FC';
  const mutedHex = isLight ? '64748B' : 'A8B2C4';

  const slides: Array<{ title: string; subtitle?: string; bullets: string[]; isTitle?: boolean }> = [
    {
      title: spec.title || 'Presentation',
      subtitle: spec.subtitle || 'Generated by FROM',
      bullets: [],
      isTitle: true,
    },
  ];
  const rawSlides = spec.slides?.length ? spec.slides : spec.sections || [];
  for (const s of rawSlides) {
    const sl = s as StructuredSlide;
    slides.push({
      title: sl.title || sl.heading || `Slide ${slides.length + 1}`,
      bullets: [...(sl.bullets || []), ...(sl.paragraphs || [])].map(String),
    });
  }

  const makeTextbox = (id: number, x: number, y: number, cx: number, cy: number, parasXml: string) =>
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="TextBox ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${parasXml}</p:txBody></p:sp>`;

  const makePara = (txt: string, sz: number, colorHex: string, bold = false) =>
    `<a:p><a:r><a:rPr lang="en-US" sz="${sz}" b="${bold ? 1 : 0}"><a:solidFill><a:srgbClr val="${colorHex}"/></a:solidFill></a:rPr><a:t>${escXml(txt)}</a:t></a:r></a:p>`;

  const slideRelEntries: string[] = [];
  const slideIdList: string[] = [];
  const contentOverrides: string[] = [];

  slides.forEach((sl, idx) => {
    const n = idx + 1;
    slideRelEntries.push(
      `<Relationship Id="rId${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`
    );
    slideIdList.push(`<p:sldId id="${255 + n}" r:id="rId${n}"/>`);
    contentOverrides.push(
      `<Override PartName="/ppt/slides/slide${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
    );

    const shapes: string[] = [];
    if (sl.isTitle) {
      const paras =
        makePara(sl.title, 4200, fgHex, true) + (sl.subtitle ? makePara(sl.subtitle, 2000, mutedHex, false) : '');
      shapes.push(makeTextbox(2, 914400, 2100000, 10300000, 2500000, paras));
    } else {
      shapes.push(makeTextbox(2, 731520, 480000, 10700000, 820000, makePara(sl.title, 2800, fgHex, true)));
      const bulletXml = (sl.bullets.length ? sl.bullets : ['']).map(b => makePara(`•  ${b}`, 1800, fgHex, false)).join('');
      shapes.push(makeTextbox(3, 820000, 1500000, 10500000, 4600000, bulletXml));
      shapes.push(makeTextbox(4, 10600000, 6250000, 1100000, 350000, makePara(String(n), 1100, mutedHex, false)));
    }

    const slideXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill></p:bgPr></p:bg>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr/>
      ${shapes.join('\n')}
    </p:spTree>
  </p:cSld>
</p:sld>`;
    zip.file(`ppt/slides/slide${n}.xml`, slideXml);
  });

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  ${contentOverrides.join('\n')}
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`
  );
  zip.file(
    'ppt/presentation.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldIdLst>${slideIdList.join('')}</p:sldIdLst>
  <p:sldSz cx="12192000" cy="6858000"/>
</p:presentation>`
  );
  zip.file(
    'ppt/_rels/presentation.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${slideRelEntries.join('')}</Relationships>`
  );

  const blob = await zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  });
  return { blob, slideCount: slides.length };
}

async function buildXlsxBlob(spec: ArtifactSpec): Promise<{ blob: Blob; sheetNames: string[] }> {
  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new();
  let sheets = spec.sheets || [];
  if (!sheets.length) {
    const derived: StructuredSheet[] = [];
    for (const sec of spec.sections || []) {
      if (sec.table?.headers?.length) {
        derived.push({ name: (sec.heading || 'Data').slice(0, 31), headers: sec.table.headers, rows: sec.table.rows });
      }
    }
    if (!derived.length) {
      const rows = (spec.sections || []).flatMap(sec =>
        [...(sec.bullets || []), ...(sec.paragraphs || [])].map(item => [sec.heading || 'Note', item])
      );
      derived.push({ name: 'Summary', headers: ['Section', 'Content'], rows: rows.length ? rows : [['Title', spec.title || 'Report']] });
    }
    sheets = derived;
  }

  const sheetNames: string[] = [];
  sheets.forEach((sh, idx) => {
    const safeName = (sh.name || `Sheet${idx + 1}`).replace(/[\\/*?:\[\]]+/g, '_').slice(0, 31) || `Sheet${idx + 1}`;
    const aoa: Array<Array<string | number>> = [];
    if (sh.headers?.length) aoa.push(sh.headers);
    for (const row of sh.rows || []) {
      aoa.push(
        row.map(v => {
          if (typeof v === 'number') return v;
          const s = String(v ?? '').trim();
          if (s.startsWith('=')) return s;
          const num = Number(s.replace(/,/g, ''));
          return s !== '' && Number.isFinite(num) && /^-?[\d,]+(\.\d+)?$/.test(s) ? num : s;
        })
      );
    }
    const ws = XLSX.utils.aoa_to_sheet(aoa);
    XLSX.utils.book_append_sheet(wb, ws, safeName);
    sheetNames.push(safeName);
  });

  const arr = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  return {
    blob: new Blob([arr], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    sheetNames,
  };
}

function buildTextLikeBlob(spec: ArtifactSpec): Blob {
  const fmt = spec.format;
  if (fmt === 'svg') {
    const svg = spec.svg || (spec.chart_type || spec.series ? renderClientChartSvg(spec) : renderClientDiagramSvg(spec));
    return new Blob([svg], { type: 'image/svg+xml' });
  }
  if (fmt === 'json') {
    const payload = spec.data !== undefined ? spec.data : spec.content ? JSON.parse(spec.content) : spec;
    return new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  }
  if (fmt === 'csv') {
    const sh = spec.sheets?.[0];
    const rows: Array<Array<string | number>> = [];
    if (sh?.headers) rows.push(sh.headers);
    if (sh?.rows) rows.push(...sh.rows);
    if (!rows.length) {
      const tbl = (spec.sections || []).find(s => s.table?.headers?.length)?.table;
      if (tbl) {
        rows.push(tbl.headers, ...(tbl.rows || []));
      } else {
        rows.push(['Section', 'Content']);
        (spec.sections || []).forEach(s => {
          [...(s.paragraphs || []), ...(s.bullets || [])].forEach(it => rows.push([s.heading || 'Note', it]));
        });
      }
    }
    const csvTxt = rows
      .map(r => r.map(c => `"${String(c ?? '').replace(/"/g, '""')}"`).join(','))
      .join('\n');
    return new Blob([csvTxt], { type: 'text/csv;charset=utf-8' });
  }
  if (fmt === 'html') {
    if (spec.content && /<html/i.test(spec.content)) {
      return new Blob([spec.content], { type: 'text/html;charset=utf-8' });
    }
    const body = [
      `<h1>${escXml(spec.title || 'Document')}</h1>`,
      spec.subtitle ? `<p class="sub">${escXml(spec.subtitle)}</p>` : '',
      ...(spec.sections || []).map(sec => {
        const parts: string[] = [];
        if (sec.heading) parts.push(`<h2>${escXml(sec.heading)}</h2>`);
        (sec.paragraphs || []).forEach(p => parts.push(`<p>${escXml(p)}</p>`));
        if (sec.bullets?.length) parts.push(`<ul>${sec.bullets.map(b => `<li>${escXml(b)}</li>`).join('')}</ul>`);
        if (sec.table?.headers?.length) {
          const ths = sec.table.headers.map(h => `<th>${escXml(h)}</th>`).join('');
          const trs = (sec.table.rows || [])
            .map(r => `<tr>${sec.table!.headers.map((_, i) => `<td>${escXml(String(r[i] ?? ''))}</td>`).join('')}</tr>`)
            .join('');
          parts.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
        }
        return parts.join('');
      }),
    ].join('\n');
    const html = `<!doctype html><html><head><meta charset="utf-8"/><title>${escXml(spec.title || 'Document')}</title><style>body{font-family:system-ui,sans-serif;max-width:860px;margin:32px auto;padding:0 24px;background:#0a0a0d;color:#e2e8f0;line-height:1.6}h2{color:#93c5fd;border-bottom:1px solid #1e293b;padding-bottom:6px}table{width:100%;border-collapse:collapse;margin:14px 0}th,td{border:1px solid #1e293b;padding:8px 10px;text-align:left}th{background:#172554}</style></head><body>${body}</body></html>`;
    return new Blob([html], { type: 'text/html;charset=utf-8' });
  }
  if (fmt === 'md') {
    if (spec.content) return new Blob([spec.content], { type: 'text/markdown;charset=utf-8' });
    const lines = [`# ${spec.title || 'Document'}`, ''];
    if (spec.subtitle) lines.push(`*${spec.subtitle}*`, '');
    for (const sec of spec.sections || []) {
      if (sec.heading) lines.push(`## ${sec.heading}`, '');
      (sec.paragraphs || []).forEach(p => lines.push(p, ''));
      (sec.bullets || []).forEach(b => lines.push(`- ${b}`));
      if (sec.bullets?.length) lines.push('');
    }
    return new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  }
  const txt =
    spec.content ||
    [
      (spec.title || 'Document').toUpperCase(),
      '='.repeat(40),
      '',
      ...(spec.sections || []).flatMap(s => [
        s.heading || '',
        ...(s.paragraphs || []),
        ...(s.bullets || []).map(b => `  * ${b}`),
        '',
      ]),
    ].join('\n');
  return new Blob([txt], { type: 'text/plain;charset=utf-8' });
}

export async function generateClientValidatedArtifact(params: {
  rawSpec: ArtifactSpec;
  skillId?: string;
  userPrompt?: string;
  version?: number;
  parentId?: string;
}): Promise<GeneratedFileItem> {
  const profile = params.userPrompt ? extractRuleProfile(params.userPrompt) : undefined;
  const { spec, repairs } = normalizeSpec(params.rawSpec, profile);
  const fmt = spec.format;

  let blob: Blob;
  const meta: Record<string, unknown> = { format: fmt };
  const warnings: string[] = [];
  const errors: string[] = [];

  if (fmt === 'pdf') {
    const res = await buildPdfBlob(spec);
    blob = res.blob;
    meta.pages = res.pages;
    if (profile?.exact_page_limit && res.pages > profile.exact_page_limit) {
      warnings.push(`Rendered ${res.pages} pages, exceeding limit of ${profile.exact_page_limit}.`);
    }
  } else if (fmt === 'docx') {
    blob = await buildDocxBlob(spec);
  } else if (fmt === 'pptx') {
    const res = await buildPptxBlob(spec);
    blob = res.blob;
    meta.slides = res.slideCount;
    if (profile?.exact_slide_count && res.slideCount !== profile.exact_slide_count) {
      warnings.push(`Presentation has ${res.slideCount} slides (requested ${profile.exact_slide_count}).`);
    }
  } else if (fmt === 'xlsx') {
    const res = await buildXlsxBlob(spec);
    blob = res.blob;
    meta.sheets = res.sheetNames;
  } else {
    blob = buildTextLikeBlob(spec);
  }

  // Post-generation binary signature & integrity validation
  const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
  if (blob.size === 0) errors.push('Generated file is empty');
  if (fmt === 'pdf' && !(head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46)) {
    errors.push('Invalid PDF binary signature');
  }
  if ((fmt === 'docx' || fmt === 'pptx' || fmt === 'xlsx') && !(head[0] === 0x50 && head[1] === 0x4b)) {
    errors.push(`Invalid ${fmt.toUpperCase()} OOXML archive header`);
  }

  const serializedSample = JSON.stringify(spec);
  for (const pat of FABRICATION_PATTERNS) {
    const m = serializedSample.match(pat);
    if (m) {
      warnings.push(`Potential placeholder detected: '${m[0]}'`);
      break;
    }
  }

  if (errors.length > 0) {
    throw new Error(errors.join('; '));
  }

  const id = crypto.randomUUID ? crypto.randomUUID() : `art-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const filename = sanitizeFilename(spec.filename || spec.title || 'document', fmt);
  await saveArtifactBlob(id, blob);

  const validation: ArtifactValidationReport = {
    valid: true,
    errors,
    warnings,
    repairs,
    metadata: { ...meta, size_bytes: blob.size },
  };

  return {
    id,
    filename,
    format: fmt,
    size_bytes: blob.size,
    version: params.version || 1,
    parent_id: params.parentId || '',
    skill_id: params.skillId || formatToSkillId(fmt),
    rule_profile: profile?.profile_type || 'general_document',
    validation,
    spec: spec as unknown as Record<string, unknown>,
    download_url: `local://${id}`,
    preview_url: `local://${id}`,
    storage: 'local',
  };
}
