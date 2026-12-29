/**
 * Centralized, Model-Independent Document Rules Engine (TypeScript mirror of doc_rules_engine.py).
 * Enforces the user's exact 16-rule Assignment Word (.docx) & PDF (.pdf) specification
 * plus strict rules for PPTX, XLSX, CSV, HTML, JSON, MD, TXT, and SVG identically across
 * Qwen, DeepSeek, GLM, Nemotron, and all future models.
 */

export type ArtifactFormat = 'pdf' | 'docx' | 'pptx' | 'xlsx' | 'csv' | 'md' | 'txt' | 'html' | 'json' | 'svg';

export interface DocumentStyleRules {
  font_family?: string;
  font_size?: number;
  page_size?: 'letter' | 'a4';
  margins_in?: { top: number; bottom: number; left: number; right: number };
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
  table_alignment?: 'left';
}

export interface DocumentRuleProfile {
  profile_type:
    | 'academic_assignment'
    | 'business_report'
    | 'presentation_deck'
    | 'spreadsheet_workbook'
    | 'technical_spec'
    | 'general_document';
  requested_formats: ArtifactFormat[];
  exact_question_count?: number;
  exact_slide_count?: number;
  exact_page_limit?: number;
  requested_sections: string[];
  style: DocumentStyleRules;
  missing_evidence_items: string[];
  preserve_original_on_edit: boolean;
  is_edit_request: boolean;
  enforce_assignment_rules: boolean;
}

export const EXISTING_FROM_DOC_RULES = [
  '[Output Formatting & Document Generation Rules — Preserved FROM Core Contract]',
  "1. Strictly match the user's requested output format (e.g., Markdown table, JSON, CSV, bullet points, numbered list, code-only, or one or more downloadable files).",
  '2. ONLY when the user asks to create, generate, export, convert, or revise a downloadable file (PDF .pdf, Word .docx, PowerPoint .pptx, Excel .xlsx, CSV .csv, HTML .html, JSON .json, Markdown .md, or Text .txt), emit one or more fenced blocks tagged ```from-doc containing strictly valid JSON:',
  '```from-doc',
  '{"format":"pdf|docx|pptx|xlsx|csv|html|json|md|txt","filename":"task1_assignment","title":"Title","subtitle":"Optional Subtitle","style":{"font_family":"Times New Roman","font_size":12,"page_size":"letter|a4","margins_in":{"top":1.0,"bottom":1.0,"left":1.0,"right":1.0},"alignment":"justify","assignment_mode":true},"sections":[{"heading":"Q1. Question text","subheading":"Optional subheading","paragraphs":["..."],"bullets":["..."],"code_blocks":["command or code line"],"table":{"headers":["Col1","Col2"],"rows":[["a","b"]]},"chart":{"chart_type":"bar|line|pie|area","title":"...","caption":"Illustrative chart: ...","labels":["A","B"],"series":[{"name":"S1","values":[1,2]}]}}],"slides":[{"title":"Slide Title","bullets":["..."],"notes":"..."}],"sheets":[{"name":"Sheet1","headers":["Col1","Col2"],"rows":[["a",10]]}]}',
  '```',
  'Keep JSON strictly valid (double quotes, no trailing commas) and briefly summarize what you created outside the block.',
].join('\n');

export const ASSIGNMENT_DOCX_PDF_RULES = [
  '[MANDATORY Assignment Word (.docx) & PDF (.pdf) Rules — 16 Strict Rules]',
  '1. PRE-GENERATION CHECK: If a task requires any mandatory pictures, screenshots, exported graphs/reports, or real command/tool outputs to be executed, INFORM THE USER FIRST before generating the .docx/.pdf so they can decide whether to provide them or proceed. Do NOT emit ```from-doc until confirmed or evidence is supplied.',
  '2. ONE DOCUMENT PER TASK: Keep each task in its own separate .docx/.pdf document (never merge multiple tasks together).',
  '3. EXACT QUESTION COUNT: Match the exact number of questions/bullets asked in the task. Never invent or split extra questions.',
  '4. NO HEADERS AND NO FOOTERS: Do NOT add any page headers, page footers, or page numbers (zero header/footer text or XML elements).',
  '5. TITLE HEADER STYLE: Plain centered text at the top of the document — NEVER inside a table or border box.',
  '6. FONT FAMILY: Times New Roman everywhere (titles, questions, subheadings, body text, bullets, tables, code, captions) across ascii, hAnsi, cs, and eastAsia slots.',
  '7. FONT SIZES: Main title headings ONLY = 14 pt bold; Questions (Q1., Q2., etc.) = 12 pt bold; Subheadings = 12 pt bold; Body text, bullets, tables, code/commands, and captions = 12 pt.',
  '8. LINE SPACING: Body paragraphs = 1.15; Bullet lists = 1.12; Table cells = 1.08; Code/command lines = 1.05.',
  '9. TEXT COLOR: Pure black (#000000) everywhere — NO other text colors.',
  '10. BACKGROUNDS / SHADING: NONE anywhere (no fills in tables, table headers, alternating rows, title areas, or code blocks; w:shd count MUST be 0).',
  '11. LINES UNDER HEADINGS: NO horizontal divider lines or paragraph bottom borders under questions or headings (w:pBdr count MUST be 0).',
  '12. TABLES: Plain thin black grid borders only, zero background shading.',
  '13. JUSTIFY PROSE ONLY: Body paragraphs, questions, subheadings, and bullets MUST be Justified.',
  '14. NEVER JUSTIFY TABLES: All table header and data cells MUST be Left-aligned.',
  '15. NEVER PUT CODE INSIDE A TABLE: Always put code, scripts, YAML, or terminal commands in `code_blocks` (plain, indented, Left-aligned paragraphs) — NEVER inside a table.',
  "16. VISUALS / FIGURES: Any diagrams, charts, or illustrative outputs MUST be black-and-white only (no colored backgrounds or text) with centered 12 pt Times New Roman italic captions underneath, clearly labeled 'Illustrative' when not a live user capture.",
].join('\n');

export const REMAINING_FORMAT_RULES = [
  '[Strict Rules for Remaining Formats (PPTX, XLSX, CSV, HTML, JSON, MD, TXT, SVG)]',
  '- PowerPoint (.pptx): Widescreen 16:9, <= 6 concise bullets per slide, high contrast, exact slide count when requested, speaker notes for key slides, clean tables/charts.',
  '- Excel (.xlsx) & CSV: Freeze top header row, keep numeric values numeric, use live Excel formulas (=SUM, =AVERAGE, etc.) for calculated totals, valid sheet names (<= 31 chars), never mutate values during preview.',
  '- HTML / JSON / MD / TXT: Valid syntax, clean structure, never fabricate empirical metrics, citations, or student details.',
].join('\n');

export const STRICT_UNIVERSAL_INTEGRITY_RULES = [
  '[Strict Universal Document Integrity Rules — Mandatory for EVERY Model]',
  '1. NEVER invent student details (name, roll number, registration ID, university, instructor, date), experimental results, lab outputs, command outputs, citations, or fake screenshots.',
  '2. MISSING EVIDENCE GATE: If mandatory real screenshots, pictures, exported graphs/reports, or real command/tool outputs are required and NOT uploaded/provided, inform the user before generating the file.',
  '3. EXACT STRUCTURE & COUNTS: Preserve exact question counts, exact requested section titles, exact slide counts, and keep each task in its own separate document.',
  '4. USER FORMATTING FIDELITY: Strictly respect every user-specified font, size, margin, alignment, page size, page limit, background, and layout.',
  '5. ARTIFACT EDITS: Preserve untouched sections and preserve the original file version unless replacement is explicitly requested.',
].join('\n');

const ACTION_RE =
  /\b(create|generate|make|build|export|convert|save|produce|give|prepare|draft|write|output|download|update|change|revise|modify|edit|should\s+(?:have|contain|include)|turn\s+(?:this|it)\s+into|in\s+(?:a\s+)?(?:pdf|docx|pptx|xlsx|csv|html|json|word|excel|powerpoint))\b/i;

const FORMAT_PATTERNS: Array<[ArtifactFormat, RegExp]> = [
  ['pptx', /(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|edit|modify|as|into|in)\b[^.!?\n]{0,45}(?:\.pptx\b|\bpptx\b|\bpowerpoint\b|\bpower\s*point\b|\bpresentation\b|\bslide\s*deck\b|\bslides\b)/i],
  ['docx', /(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|edit|modify|as|into|in)\b[^.!?\n]{0,45}(?:\.docx\b|\bdocx\b|\bword\s*doc(?:ument)?\b|\bms\s*word\b)/i],
  ['xlsx', /(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|edit|modify|as|into|in)\b[^.!?\n]{0,45}(?:\.xlsx\b|\bxlsx\b|\bexcel\b|\bspreadsheet\b|\bworkbook\b)/i],
  ['pdf', /(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|edit|modify|as|into|in)\b[^.!?\n]{0,45}(?:\.pdf\b|\bpdf\b)/i],
  ['csv', /(?:create|generate|make|build|export|convert|save|produce|give|output|as|into)\b[^.!?\n]{0,35}(?:\.csv\b|\bcsv\s*file\b|\bcsv\b)/i],
  ['html', /(?:create|generate|make|build|export|convert|save|produce|give|output|as|into)\b[^.!?\n]{0,35}(?:\.html\b|\bhtml\s*(?:file|page|document|report)\b)/i],
  ['json', /(?:create|generate|make|build|export|convert|save|produce|give|output|as|into)\b[^.!?\n]{0,35}(?:\.json\b|\bjson\s*file\b)/i],
  ['md', /(?:create|generate|make|build|export|convert|save|give|output|as|into)\b[^.!?\n]{0,30}(?:\bmarkdown\s*file\b|\.md\b)/i],
  ['txt', /(?:create|generate|make|build|export|convert|save|give|output|as|into)\b[^.!?\n]{0,30}(?:\btext\s*file\b|\.txt\b)/i],
];

const EVIDENCE_RE =
  /\b(include|attach|insert|embed|add|with|put|require[sd]?|needs?|must\s+have)\b[^.!?\n]{0,55}\b(my\s+|actual\s+|real\s+|lab\s+|terminal\s+|execution\s+|exported\s+|tool\s+|output\s+)?(screenshots?|screen\s*shots?|photos?|pictures?|exported\s+graphs?|exported\s+reports?|terminal\s*outputs?|command\s*outputs?|tool\s*outputs?|execution\s*proof|lab\s*results?|experimental\s*results?)\b/i;

export function detectRequestedFormats(userText: string): ArtifactFormat[] {
  const text = (userText || '').trim();
  if (!text || !ACTION_RE.test(text)) return [];
  const found: ArtifactFormat[] = [];
  for (const [fmt, re] of FORMAT_PATTERNS) {
    if (re.test(text) && !found.includes(fmt)) found.push(fmt);
  }
  if (!found.length) {
    const rev = text.match(
      /\b(pptx|powerpoint|docx|word\s*doc(?:ument)?|xlsx|excel|spreadsheet|pdf|csv|html|json)\b[^.!?\n]{0,30}\b(should|must|with|containing|file|report|deck|slides|sheet|document|download|output|format|version)\b/i
    );
    if (rev) {
      const tok = rev[1].toLowerCase();
      if (tok.includes('ppt') || tok.includes('powerpoint')) found.push('pptx');
      else if (tok.includes('doc') || tok.includes('word')) found.push('docx');
      else if (tok.includes('xls') || tok.includes('excel') || tok.includes('spreadsheet')) found.push('xlsx');
      else if (tok === 'pdf' || tok === 'csv' || tok === 'html' || tok === 'json') found.push(tok);
    }
  }
  return found;
}

export function extractRuleProfile(
  userText: string,
  opts?: { hasUploadedImages?: boolean; hasUploadedDocs?: boolean }
): DocumentRuleProfile {
  const text = (userText || '').trim();
  const lower = text.toLowerCase();
  const formats = detectRequestedFormats(text);

  const explicitModern = /\b(dark\s+theme|colored|colorful|modern\s+brochure|poster|magazine|pitch\s+deck|executive\s+brochure)\b/i.test(lower);
  const isAcademicOrTask =
    /\b(assignment|homework|lab\s*(?:report|task|manual|work)?|task\s*\d+|exam|quiz|mcq|question\s*paper|questions?|student|semester|university|college|coursework|submission|record|viva|practical)\b/i.test(
      lower
    );
  const wantsDocxOrPdf = formats.includes('docx') || formats.includes('pdf');

  let profileType: DocumentRuleProfile['profile_type'] = 'general_document';
  if (isAcademicOrTask) {
    profileType = 'academic_assignment';
  } else if (formats.includes('pptx') || /(presentation|slide deck|pitch deck|powerpoint)/i.test(lower)) {
    profileType = 'presentation_deck';
  } else if (formats.includes('xlsx') || formats.includes('csv') || /(spreadsheet|excel|workbook|budget|tracker)/i.test(lower)) {
    profileType = 'spreadsheet_workbook';
  } else if (/(architecture|api spec|rfc|technical spec|security audit|cve)/i.test(lower)) {
    profileType = 'technical_spec';
  } else if (/(executive|quarterly|business report|proposal|financial|market analysis)/i.test(lower)) {
    profileType = 'business_report';
  }

  const enforceAssignment = profileType === 'academic_assignment' || (wantsDocxOrPdf && !explicitModern);
  const style: DocumentStyleRules = { page_size: 'letter' };

  const fontMatch = lower.match(
    /\b(times\s+new\s+roman|arial|calibri|helvetica|georgia|verdana|courier\s+new|courier|cambria|garamond|roboto|inter)\b/
  );
  if (fontMatch) {
    style.font_family = fontMatch[1]
      .split(/\s+/)
      .map(w => w[0].toUpperCase() + w.slice(1))
      .join(' ');
  }

  const sizeMatch = lower.match(/\b(?:font\s*size\s*(?:of\s*)?(\d{1,2}(?:\.\d)?)|(\d{1,2}(?:\.\d)?)\s*(?:pt|point|points))\b/);
  if (sizeMatch) {
    const rawSz = parseFloat(sizeMatch[1] || sizeMatch[2]);
    if (rawSz >= 7 && rawSz <= 36) style.font_size = rawSz;
  }

  if (/\ba4\b/.test(lower)) style.page_size = 'a4';

  const mIn = lower.match(/(\d(?:\.\d{1,2})?)\s*(?:-\s*)?(?:inch|inches|in)\s+margins?/);
  const mCm = lower.match(/(\d(?:\.\d{1,2})?)\s*(?:cm|centimeter|centimeters)\s+margins?/);
  if (mIn) {
    const v = Math.max(0.25, Math.min(2.5, parseFloat(mIn[1])));
    style.margins_in = { top: v, bottom: v, left: v, right: v };
  } else if (mCm) {
    const v = Math.max(0.25, Math.min(2.5, Number((parseFloat(mCm[1]) / 2.54).toFixed(2))));
    style.margins_in = { top: v, bottom: v, left: v, right: v };
  } else if (/\bnarrow\s+margins?\b/.test(lower)) {
    style.margins_in = { top: 0.5, bottom: 0.5, left: 0.5, right: 0.5 };
  } else if (/\bwide\s+margins?\b/.test(lower)) {
    style.margins_in = { top: 1.25, bottom: 1.25, left: 1.25, right: 1.25 };
  }

  if (/\b(justify|justified)\b/.test(lower)) style.alignment = 'justify';
  else if (/\b(center[\s-]*aligned|centered\s+text)\b/.test(lower)) style.alignment = 'center';
  else if (/\b(right[\s-]*aligned)\b/.test(lower)) style.alignment = 'right';
  else if (/\b(left[\s-]*aligned)\b/.test(lower)) style.alignment = 'left';

  const hexBg = lower.match(/background(?:\s+color)?\s*(?:of\s*|to\s*|:?\s*)(#[0-9a-f]{6})\b/);
  if (hexBg) style.background_color = hexBg[1];
  else if (/\b(white\s+background|light\s+theme|light\s+background)\b/.test(lower)) {
    style.background_color = '#ffffff';
    style.theme = 'light';
  } else if (/\b(dark\s+background|dark\s+theme|black\s+background)\b/.test(lower)) {
    style.background_color = '#0f121c';
    style.theme = 'dark';
  }

  if (enforceAssignment) {
    style.assignment_mode = true;
    style.no_header_footer = true;
    style.monochrome = true;
    style.no_shading = true;
    style.no_heading_borders = true;
    style.font_family = style.font_family || 'Times New Roman';
    style.font_size = style.font_size || 12;
    style.alignment = style.alignment || 'justify';
    style.table_alignment = 'left';
    style.background_color = '#ffffff';
    style.accent_color = '#000000';
    style.theme = 'light';
    style.header_text = undefined;
    style.footer_text = undefined;
  }

  let exactPageLimit: number | undefined;
  if (/\b(single[\s-]page|one[\s-]page|1[\s-]page)\b/.test(lower)) {
    exactPageLimit = 1;
  } else {
    const pgMatch = lower.match(/\b(?:max(?:imum)?|limit(?:\s+to)?|within|strictly|exact(?:ly)?|up\s+to)\s*(\d{1,2})\s+pages?\b/);
    if (pgMatch) exactPageLimit = Math.max(1, Math.min(100, parseInt(pgMatch[1], 10)));
  }
  if (exactPageLimit) style.page_limit = exactPageLimit;

  const qMatch = lower.match(/\b(\d{1,3})\s+(?:questions?|mcqs?|problems?|exercises?)\b/);
  const exactQuestionCount = qMatch ? Math.min(100, Math.max(1, parseInt(qMatch[1], 10))) : undefined;

  const slMatch = lower.match(/\b(\d{1,2})[\s-]+slides?\b/);
  const exactSlideCount = slMatch ? Math.min(60, Math.max(1, parseInt(slMatch[1], 10))) : undefined;

  const requestedSections: string[] = [];
  const secMatch = text.match(/\bsections?\s*[:\-]\s*([^\n.]+)/i);
  if (secMatch) {
    for (const raw of secMatch[1].split(/,|\band\b/i)) {
      const clean = raw.replace(/^["'\s]+|["'\s]+$/g, '');
      if (clean.length >= 2 && clean.length <= 60) requestedSections.push(clean);
    }
  }

  const missingEvidence: string[] = [];
  if (EVIDENCE_RE.test(text)) {
    if (/\b(screenshots?|screen\s*shots?|photos?|pictures?|exported\s+graphs?|exported\s+reports?)\b/i.test(lower) && !opts?.hasUploadedImages) {
      missingEvidence.push('mandatory pictures/screenshots/exported graphs');
    }
    if (
      /\b(terminal\s*outputs?|command\s*outputs?|tool\s*outputs?|execution\s*proof|lab\s*results?|experimental\s*results?)\b/i.test(lower) &&
      !opts?.hasUploadedDocs &&
      !text.includes('```')
    ) {
      missingEvidence.push('real command/tool outputs or lab results');
    }
  }

  const isEdit =
    /\b(edit|update|revise|modify|fix|change\s+(?:the\s+)?(?:format|font|margin|layout|slide|section|color|title)|add\s+(?:a\s+)?(?:section|slide|chart|table)|remove\s+(?:section|slide))\b/i.test(
      lower
    );
  const replaceExplicit = /\b(replace|overwrite)\s+(?:the\s+)?(?:original|existing|previous)\b/i.test(lower);

  return {
    profile_type: profileType,
    requested_formats: formats,
    exact_question_count: exactQuestionCount,
    exact_slide_count: exactSlideCount,
    exact_page_limit: exactPageLimit,
    requested_sections: requestedSections.slice(0, 12),
    style,
    missing_evidence_items: missingEvidence,
    preserve_original_on_edit: !replaceExplicit,
    is_edit_request: isEdit,
    enforce_assignment_rules: enforceAssignment,
  };
}

export function buildDocumentRulesPrompt(profile: DocumentRuleProfile): string {
  const blocks = [EXISTING_FROM_DOC_RULES, STRICT_UNIVERSAL_INTEGRITY_RULES];
  if (profile.enforce_assignment_rules || profile.requested_formats.includes('docx') || profile.requested_formats.includes('pdf')) {
    blocks.push(ASSIGNMENT_DOCX_PDF_RULES);
  }
  blocks.push(REMAINING_FORMAT_RULES);

  const lines = [`[Active Document Rule Profile: ${profile.profile_type}]`];
  if (profile.enforce_assignment_rules) {
    lines.push(
      '- STRICT 16-RULE DOCX/PDF MODE ACTIVE: Times New Roman everywhere (14pt bold main title centered, 12pt bold questions & subheadings, 12pt body/bullets/tables/code/captions), pure black #000000 only, ZERO headers/footers, ZERO shading, ZERO heading borders, Justified prose, Left-aligned tables, code in `code_blocks` (NEVER in tables), B&W visuals only with centered 12pt italic captions.'
    );
  }
  if (profile.requested_formats.length > 0) {
    lines.push(
      `- Target downloadable format(s): ${profile.requested_formats.map(f => `.${f}`).join(', ')}. Keep each task in its own separate document.`
    );
  }
  if (profile.exact_question_count) {
    lines.push(`- MANDATORY EXACT QUESTION COUNT: Include ALL ${profile.exact_question_count} questions (Q1..Q${profile.exact_question_count}) without adding, splitting, or omitting any.`);
  }
  if (profile.exact_slide_count) {
    lines.push(`- MANDATORY SLIDE COUNT: Produce exactly ${profile.exact_slide_count} total slides (including title slide).`);
  }
  if (profile.exact_page_limit) {
    lines.push(`- MANDATORY PAGE LIMIT: Keep content concise to fit within ${profile.exact_page_limit} page(s).`);
  }
  if (profile.requested_sections.length > 0) {
    lines.push(`- MANDATORY SECTIONS: ${profile.requested_sections.join(', ')}`);
  }

  if (profile.missing_evidence_items.length > 0) {
    lines.push(
      `- PRE-GENERATION CHECK TRIGGERED: This task requires ${profile.missing_evidence_items.join(' and ')}, which have NOT been provided or uploaded. DO NOT generate the .docx/.pdf file yet and DO NOT emit a \`\`\`from-doc block. Inform the user clearly what is missing and ask whether they want to upload/paste the evidence or proceed without it.`
    );
  }
  blocks.push(lines.join('\n'));
  return blocks.join('\n\n');
}
