/**
 * Universal Skills Registry (TypeScript mirror of skills_registry.py).
 * Shared by the React UI and Vercel Edge OpenRouter orchestration so EVERY model
 * (Qwen, DeepSeek, GLM, Nemotron, and future models) activates identical skills.
 */

export interface SkillDefinition {
  id: string;
  name: string;
  category: string;
  description: string;
  keywords: string[];
  patterns: RegExp[];
  instructions: string;
  requiredTools: string[];
  requiredLibraries: string[];
  compatibleWith: string[];
  priority: number;
  requiresDocuments?: boolean;
}

export const SKILLS_REGISTRY: SkillDefinition[] = [
  {
    id: 'pdf-creator-editor',
    name: 'PDF Creator & Editor',
    category: 'documents',
    description: 'Create, style, revise, and validate publication-grade PDF documents with custom margins, fonts, tables, embedded charts/diagrams, and pagination.',
    keywords: ['pdf', '.pdf', 'report pdf', 'assignment pdf', 'resume pdf', 'invoice pdf'],
    patterns: [
      /\b(create|generate|make|build|export|convert|save|produce|draft|write|edit|update|revise|modify|format)\b[^.!?\n]{0,45}\b(\.pdf|pdf)\b/i,
      /\bpdf\b[^.!?\n]{0,30}\b(file|report|document|assignment|resume|summary|version|page|pages|download)\b/i,
    ],
    instructions:
      'Follow all 16 Assignment PDF/DOCX rules strictly: (1) Always generate the complete PDF directly when requested — provide full answers, realistic command/tool outputs, structured tables, and B&W illustrative visuals yourself without blocking or asking the user for evidence; (2) one separate PDF per task; (3) exact question count (Q1., Q2., ...); (4) NO headers, footers, or page numbers; (5) plain centered 14pt bold main title (never in a table/box); (6) Times New Roman everywhere in #000000 (12pt bold questions/subheadings, 12pt body/bullets/tables/code/captions; 1.15/1.12/1.08/1.05 spacing); (7) ZERO shading and ZERO lines under headings; (8) Justified prose, Left-aligned plain black-grid tables, code in `code_blocks` (NEVER in tables); (9) B&W visuals only with centered 12pt italic Illustrative captions. Emit ```from-doc JSON with "format":"pdf".',
    requiredTools: ['generate_document_file', 'validate_generated_file', 'edit_artifact'],
    requiredLibraries: ['reportlab', 'pymupdf', 'jspdf', 'pdfjs-dist'],
    compatibleWith: ['research-report-writer', 'chart-graph-generator', 'diagram-flowchart-generator', 'document-analyzer-summarizer', 'data-analyst', 'file-converter'],
    priority: 95,
  },
  {
    id: 'word-creator-editor',
    name: 'Word Document Creator & Editor',
    category: 'documents',
    description: 'Create and edit professionally formatted Microsoft Word (.docx) documents with styles, headings, tables, headers/footers, and page numbering.',
    keywords: ['docx', '.docx', 'word doc', 'word document', 'ms word'],
    patterns: [
      /\b(create|generate|make|build|export|convert|save|produce|draft|write|edit|update|revise|modify)\b[^.!?\n]{0,45}\b(\.docx|docx|word\s*doc(?:ument)?|ms\s*word)\b/i,
      /\b(docx|word\s*doc(?:ument)?)\b[^.!?\n]{0,25}\b(file|report|letter|assignment|template|version)\b/i,
    ],
    instructions:
      'Follow all 16 Assignment Word (.docx) rules strictly: (1) Always generate the complete .docx directly when requested — provide full answers, realistic command/tool outputs, structured tables, and B&W illustrative visuals yourself without blocking or asking the user for evidence; (2) one separate .docx per task; (3) exact question count (Q1., Q2., ...); (4) NO page headers or footers; (5) plain centered 14pt bold main title (never in a table/box); (6) Times New Roman across ascii/hAnsi/cs/eastAsia in #000000 (12pt bold questions/subheadings, 12pt body/bullets/tables/code/captions; 1.15/1.12/1.08/1.05 spacing); (7) ZERO shading (w:shd=0) and ZERO heading bottom borders (w:pBdr=0); (8) Justified prose, Left-aligned plain black-grid tables, code in `code_blocks` (NEVER in tables); (9) B&W visuals only with centered 12pt italic Illustrative captions. Emit ```from-doc JSON with "format":"docx".',
    requiredTools: ['generate_document_file', 'validate_generated_file', 'edit_artifact'],
    requiredLibraries: ['python-docx', 'docx-preview', 'jszip'],
    compatibleWith: ['research-report-writer', 'chart-graph-generator', 'diagram-flowchart-generator', 'document-analyzer-summarizer', 'file-converter'],
    priority: 94,
  },
  {
    id: 'powerpoint-creator-editor',
    name: 'PowerPoint Presentation Creator & Editor',
    category: 'documents',
    description: 'Design and edit slide-based PowerPoint (.pptx) presentations with visual hierarchy, concise bullets, data tables, charts, speaker notes, and slide layouts.',
    keywords: ['pptx', '.pptx', 'powerpoint', 'slide deck', 'presentation', 'slides'],
    patterns: [
      /\b(create|generate|make|build|export|convert|prepare|draft|design|edit|update|revise|modify)\b[^.!?\n]{0,45}\b(\.pptx|pptx|powerpoint|power\s*point|presentation|slide\s*deck|slides)\b/i,
      /\b(pptx|powerpoint|slide\s*deck|presentation)\b[^.!?\n]{0,30}\b(on|about|for|file|deck|slides|slide\s*\d+)\b/i,
    ],
    instructions:
      'Emit a valid ```from-doc JSON block with "format":"pptx" and a "slides" array. Widescreen 16:9, clear visual hierarchy, 3-6 crisp bullets per slide (<= 14 words each), balanced whitespace, tables/charts on data slides, concise speaker notes, and exact requested slide count.',
    requiredTools: ['generate_document_file', 'validate_generated_file', 'edit_artifact'],
    requiredLibraries: ['python-pptx', 'jszip'],
    compatibleWith: ['research-report-writer', 'chart-graph-generator', 'diagram-flowchart-generator', 'data-analyst', 'file-converter'],
    priority: 94,
  },
  {
    id: 'excel-spreadsheet-creator',
    name: 'Excel & Spreadsheet Creator',
    category: 'data',
    description: 'Build multi-sheet Excel (.xlsx) workbooks and CSV datasets with formatted headers, typed numbers, Excel formulas, auto-fitted columns, and charts.',
    keywords: ['xlsx', '.xlsx', 'excel', 'spreadsheet', 'workbook', 'csv', '.csv'],
    patterns: [
      /\b(create|generate|make|build|export|convert|prepare|edit|update|revise|modify)\b[^.!?\n]{0,45}\b(\.xlsx|xlsx|excel|spreadsheet|workbook|\.csv|csv\s*file)\b/i,
      /\b(xlsx|excel|spreadsheet|workbook)\b[^.!?\n]{0,25}\b(file|sheet|sheets|table|tracker|budget|schedule|data)\b/i,
    ],
    instructions:
      'Emit a valid ```from-doc JSON block with "format":"xlsx" (or "csv") and a "sheets" array. Keep numeric values numeric, use live Excel formulas (=SUM, =AVERAGE, etc.) for calculated totals, freeze headers, and keep sheet names <= 31 chars.',
    requiredTools: ['generate_document_file', 'validate_generated_file', 'edit_artifact'],
    requiredLibraries: ['openpyxl', 'xlsx'],
    compatibleWith: ['data-analyst', 'chart-graph-generator', 'file-converter', 'document-analyzer-summarizer'],
    priority: 94,
  },
  {
    id: 'image-generator-editor',
    name: 'Image Generator & Editor',
    category: 'visual',
    description: 'Generate bespoke visuals via /image and analyze uploaded images accurately.',
    keywords: ['/image', 'generate image', 'create image', 'draw picture', 'illustration', 'poster', 'edit image'],
    patterns: [
      /^\/image\b/i,
      /\b(generate|create|make|render|draw|design)\b[^.!?\n]{0,30}\b(an?\s+)?(image|picture|photo|illustration|artwork|logo|wallpaper|poster|icon)\b/i,
    ],
    instructions:
      'For image generation, use /image with a concrete visual description. For uploaded images, inspect actual visual content and never invent unseen details.',
    requiredTools: ['generate_image_file', 'ocr_base64_image'],
    requiredLibraries: ['Pillow', 'diffusers'],
    compatibleWith: ['powerpoint-creator-editor', 'word-creator-editor', 'pdf-creator-editor'],
    priority: 90,
  },
  {
    id: 'chart-graph-generator',
    name: 'Chart & Graph Generator',
    category: 'visual',
    description: 'Generate crisp vector SVG/PNG data visualizations (bar, line, area, pie, scatter) standalone or embedded in documents.',
    keywords: ['chart', 'graph', 'plot', 'bar chart', 'line graph', 'pie chart', 'histogram', 'scatter plot', 'visualize'],
    patterns: [
      /\b(create|generate|make|build|draw|plot|show|add|include|visualize)\b[^.!?\n]{0,35}\b(bar|line|pie|doughnut|donut|area|scatter|column)?\s*(chart|graph|plot|visualization)\b/i,
    ],
    instructions:
      'Emit a valid ```from-chart JSON block: {"chart_type":"bar|line|pie|area|scatter","title":"Chart Title","x_label":"X","y_label":"Y","labels":["A","B"],"series":[{"name":"Series 1","values":[10,25],"color":"#3b82f6"}]}. Use exact provided values.',
    requiredTools: ['generate_chart_svg', 'generate_document_file'],
    requiredLibraries: ['svg', 'pymupdf'],
    compatibleWith: ['data-analyst', 'pdf-creator-editor', 'word-creator-editor', 'powerpoint-creator-editor', 'excel-spreadsheet-creator', 'research-report-writer'],
    priority: 88,
  },
  {
    id: 'diagram-flowchart-generator',
    name: 'Diagram & Flowchart Generator',
    category: 'visual',
    description: 'Create crisp vector flowcharts, architecture diagrams, sequence diagrams, and process maps in SVG format.',
    keywords: ['diagram', 'flowchart', 'flow chart', 'architecture diagram', 'sequence diagram', 'mindmap', 'workflow diagram'],
    patterns: [
      /\b(create|generate|make|build|draw|design|show|add|include)\b[^.!?\n]{0,35}\b(flow\s*chart|diagram|architecture|workflow|process\s*map|sequence\s*diagram|mind\s*map|system\s*design)\b/i,
    ],
    instructions:
      'Emit a valid ```from-diagram JSON block: {"diagram_type":"flowchart|architecture|sequence|process","title":"Diagram Title","direction":"TB|LR","nodes":[{"id":"n1","label":"Start","shape":"rounded|rect|diamond|cylinder|circle"}],"edges":[{"from":"n1","to":"n2","label":""}]}.',
    requiredTools: ['generate_diagram_svg', 'generate_document_file'],
    requiredLibraries: ['svg', 'pymupdf'],
    compatibleWith: ['code-project-generator', 'pdf-creator-editor', 'word-creator-editor', 'powerpoint-creator-editor', 'research-report-writer'],
    priority: 88,
  },
  {
    id: 'code-project-generator',
    name: 'Code & Project Generator',
    category: 'engineering',
    description: 'Write production-ready, secure, well-tested code, scripts, HTML/CSS/JS apps, and multi-file project blueprints.',
    keywords: ['code', 'script', 'python', 'javascript', 'typescript', 'html', 'react', 'api', 'sql', 'project', 'program', 'debug', 'refactor'],
    patterns: [
      /\b(write|build|create|generate|implement|code|refactor|debug|fix|optimize)\b[^.!?\n]{0,35}\b(code|script|app|application|website|page|html|json|python|javascript|typescript|java|c\+\+|sql|function|class|project|api)\b/i,
    ],
    instructions:
      'Write clean, modular, secure, runnable code with input validation and edge-case handling. If the user asks for an HTML or JSON file artifact, also emit a ```from-doc block with that format.',
    requiredTools: ['run_python_sandbox', 'generate_document_file'],
    requiredLibraries: ['ast'],
    compatibleWith: ['diagram-flowchart-generator', 'research-report-writer', 'pdf-creator-editor', 'word-creator-editor'],
    priority: 72,
  },
  {
    id: 'research-report-writer',
    name: 'Research & Report Writer',
    category: 'writing',
    description: 'Draft structured executive reports, academic papers, technical whitepapers, proposals, and literature reviews.',
    keywords: ['report', 'research', 'whitepaper', 'essay', 'assignment', 'case study', 'proposal', 'documentation', 'briefing'],
    patterns: [
      /\b(write|draft|prepare|create|compile|generate|produce)\b[^.!?\n]{0,40}\b(report|research|whitepaper|essay|assignment|case\s*study|proposal|briefing|paper|article|documentation)\b/i,
    ],
    instructions:
      'Structure reports clearly with logical sections, preserving exact requested headings, question counts, and page limits. When an assignment or lab brief expects command outputs, CVE/CVSS tables, or worked examples, provide complete technically accurate illustrative outputs directly — never refuse or output empty placeholder templates.',
    requiredTools: ['web_search_ddg', 'generate_document_file'],
    requiredLibraries: ['reportlab', 'python-docx'],
    compatibleWith: ['pdf-creator-editor', 'word-creator-editor', 'powerpoint-creator-editor', 'chart-graph-generator', 'diagram-flowchart-generator', 'document-analyzer-summarizer', 'data-analyst'],
    priority: 80,
  },
  {
    id: 'document-analyzer-summarizer',
    name: 'Document Analyzer & Summarizer',
    category: 'analysis',
    description: 'Analyze, summarize, compare, extract structured tables, and answer page/slide/sheet-specific questions from uploaded documents.',
    keywords: ['summarize', 'analyze', 'compare', 'extract', 'review', 'explain', 'key points', 'uploaded', 'attached', 'this file', 'this pdf'],
    patterns: [
      /\b(summarize|summarise|analyze|analyse|review|compare|extract|break\s*down|explain|check|audit)\b[^.!?\n]{0,40}\b(document|file|pdf|docx|pptx|xlsx|report|slides|sheet|paper|attached|uploaded|this)\b/i,
    ],
    instructions:
      'Ground analysis in the extracted document content and cite exact page, slide, or sheet references whenever available. When asked to answer assignment questions from an uploaded brief, generate complete answers, filled-in tables, and realistic illustrative command/lab outputs directly.',
    requiredTools: ['retrieve_relevant_chunks', 'ocr_base64_image'],
    requiredLibraries: ['pymupdf', 'python-docx', 'python-pptx', 'openpyxl'],
    compatibleWith: ['pdf-creator-editor', 'word-creator-editor', 'powerpoint-creator-editor', 'excel-spreadsheet-creator', 'data-analyst', 'research-report-writer'],
    priority: 82,
    requiresDocuments: true,
  },
  {
    id: 'file-converter',
    name: 'Universal File Converter',
    category: 'conversion',
    description: 'Convert existing artifacts or uploaded documents cleanly across PDF, DOCX, PPTX, XLSX, CSV, HTML, JSON, Markdown, and TXT.',
    keywords: ['convert', 'export as', 'turn into', 'save as', 'transform to', 'change format'],
    patterns: [
      /\b(convert|export|transform|turn|change|save)\b[^.!?\n]{0,45}\b(to|into|as)\b[^.!?\n]{0,25}\b(\.?pdf|\.?docx|\.?pptx|\.?xlsx|\.?csv|\.?html|\.?json|\.?md|\.?txt|word|excel|powerpoint|markdown)\b/i,
    ],
    instructions:
      'Preserve the source document structure, headings, tables, and numerical values when converting to the target format. Emit a ```from-doc JSON block for the target format while preserving the original file.',
    requiredTools: ['convert_artifact', 'generate_document_file', 'validate_generated_file'],
    requiredLibraries: ['pymupdf', 'python-docx', 'python-pptx', 'openpyxl', 'reportlab', 'jspdf', 'xlsx'],
    compatibleWith: ['pdf-creator-editor', 'word-creator-editor', 'powerpoint-creator-editor', 'excel-spreadsheet-creator'],
    priority: 92,
  },
  {
    id: 'data-analyst',
    name: 'Data Analyst',
    category: 'data',
    description: 'Compute descriptive statistics, trends, anomalies, KPI tables, and executive insights from CSV, Excel, JSON, or tabular data.',
    keywords: ['data analysis', 'dataset', 'statistics', 'average', 'median', 'correlation', 'trend', 'kpi', 'metrics', 'csv', 'calculate'],
    patterns: [
      /\b(analyze|analyse|compute|calculate|inspect|explore|profile|clean|aggregate)\b[^.!?\n]{0,35}\b(data|dataset|csv|excel|spreadsheet|table|metrics|numbers|sales|revenue|logs|json)\b/i,
    ],
    instructions:
      'Compute exact figures accurately, present clean summary tables, disclose missing values honestly, and emit ```from-chart or ```from-doc (xlsx/pdf) when charts or downloadable tables are requested.',
    requiredTools: ['safe_calculate', 'generate_chart_svg', 'generate_document_file'],
    requiredLibraries: ['openpyxl', 'xlsx'],
    compatibleWith: ['excel-spreadsheet-creator', 'chart-graph-generator', 'pdf-creator-editor', 'powerpoint-creator-editor', 'document-analyzer-summarizer'],
    priority: 84,
  },
  {
    id: 'audio-video-workflow',
    name: 'Audio & Video Workflow Assistant',
    category: 'media',
    description: 'Assist with supported audio/video workflows including voice dictation, podcast/video scripts, scene storyboards, SRT/VTT subtitle files, and media specs.',
    keywords: ['audio', 'video', 'podcast', 'script', 'storyboard', 'subtitle', 'subtitles', 'srt', 'vtt', 'voiceover', 'transcript'],
    patterns: [
      /\b(audio|video|podcast|youtube|reel|storyboard|voice\s*over|voiceover|subtitle|subtitles|captions|\.srt|\.vtt|transcript)\b/i,
    ],
    instructions:
      'Deliver timestamped scripts, shot-by-shot storyboards, or clean SRT/VTT subtitle artifacts (via ```from-doc with format "txt" or "md"). Clearly disclose if binary audio/video rendering is not enabled instead of fabricating media files.',
    requiredTools: ['generate_document_file'],
    requiredLibraries: ['json'],
    compatibleWith: ['word-creator-editor', 'pdf-creator-editor', 'powerpoint-creator-editor'],
    priority: 70,
  },
];

const SKILL_BY_ID = new Map(SKILLS_REGISTRY.map(s => [s.id, s]));

export function activateSkillsForPrompt(
  userText: string,
  opts?: {
    hasUploadedDocs?: boolean;
    requestedFormats?: string[];
    latestArtifactFormat?: string;
    maxSkills?: number;
  }
): SkillDefinition[] {
  const text = (userText || '').trim();
  const lower = text.toLowerCase();
  const maxSkills = opts?.maxSkills ?? 4;
  const scores = new Map<string, number>();

  const fmtSkill: Record<string, string> = {
    pdf: 'pdf-creator-editor',
    docx: 'word-creator-editor',
    pptx: 'powerpoint-creator-editor',
    xlsx: 'excel-spreadsheet-creator',
    csv: 'excel-spreadsheet-creator',
    html: 'code-project-generator',
    json: 'code-project-generator',
  };

  for (const f of opts?.requestedFormats || []) {
    const sid = fmtSkill[f.toLowerCase().replace(/^\./, '')];
    if (sid) scores.set(sid, Math.max(scores.get(sid) || 0, 120));
  }

  for (const sk of SKILLS_REGISTRY) {
    let score = scores.get(sk.id) || 0;
    for (const pat of sk.patterns) {
      if (pat.test(text)) score += 65;
    }
    for (const kw of sk.keywords) {
      if (lower.includes(kw)) score += 20;
    }
    if (sk.requiresDocuments && opts?.hasUploadedDocs) {
      if (/(file|doc|pdf|slide|sheet|page|table|summarize|explain|analyze|attached|upload|this)/i.test(lower)) {
        score += 55;
      }
    }
    if (score > 0) scores.set(sk.id, score);
  }

  if (
    opts?.latestArtifactFormat &&
    /\b(edit|update|revise|modify|change|fix|add\s+(?:a\s+)?(?:section|slide|chart|row|column|page)|remove\s+(?:section|slide|page)|reformat|regenerate)\b/i.test(lower)
  ) {
    const sid = fmtSkill[opts.latestArtifactFormat.toLowerCase()];
    if (sid) scores.set(sid, Math.max(scores.get(sid) || 0, 110));
  }

  const ranked = Array.from(scores.entries())
    .filter(([, sc]) => sc >= 20)
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return (SKILL_BY_ID.get(b[0])?.priority || 0) - (SKILL_BY_ID.get(a[0])?.priority || 0);
    });

  const selected: SkillDefinition[] = [];
  for (const [sid, sc] of ranked) {
    const cand = SKILL_BY_ID.get(sid);
    if (!cand) continue;
    if (selected.length === 0) {
      selected.push(cand);
    } else {
      const compatible = selected.some(
        prev => prev.compatibleWith.includes(cand.id) || cand.compatibleWith.includes(prev.id)
      );
      if (compatible || sc >= 65) selected.push(cand);
    }
    if (selected.length >= maxSkills) break;
  }
  return selected;
}

export function buildSkillsPromptBlock(skills: SkillDefinition[]): string {
  if (!skills.length) return '';
  const lines = ['[Active FROM Workspace Skills]'];
  for (const sk of skills) {
    lines.push(`- ${sk.name} (\`${sk.id}\`): ${sk.instructions}`);
  }
  if (skills.length > 1) {
    lines.push(`Coordinate these active skills cleanly together: ${skills.map(s => s.name).join(', ')}.`);
  }
  return lines.join('\n');
}
