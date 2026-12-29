"""
Universal Skills Registry for FROM AI.

Provides a reusable, model-independent registry of 13 specialized workspace skills.
Skills activate automatically from user intent and compose cleanly when multiple
compatible capabilities are needed in a single turn.
"""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass, field
from typing import Any, Dict, List, Optional, Pattern, Tuple


@dataclass(frozen=True)
class SkillDefinition:
    id: str
    name: str
    category: str
    description: str
    activation_keywords: Tuple[str, ...]
    activation_patterns: Tuple[str, ...]
    instructions: str
    required_tools: Tuple[str, ...]
    required_libraries: Tuple[str, ...]
    input_requirements: Tuple[str, ...]
    output_requirements: Tuple[str, ...]
    validation_rules: Tuple[str, ...]
    error_handling: Tuple[str, ...]
    compatible_with: Tuple[str, ...] = field(default_factory=tuple)
    priority: int = 50
    requires_documents: bool = False

    def to_public_dict(self) -> Dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "category": self.category,
            "description": self.description,
            "activation_conditions": {
                "keywords": list(self.activation_keywords),
                "requires_documents": self.requires_documents,
            },
            "required_tools": list(self.required_tools),
            "required_libraries": list(self.required_libraries),
            "input_requirements": list(self.input_requirements),
            "output_requirements": list(self.output_requirements),
            "validation_rules": list(self.validation_rules),
            "error_handling": list(self.error_handling),
            "compatible_with": list(self.compatible_with),
            "priority": self.priority,
        }


SKILLS: List[SkillDefinition] = [
    SkillDefinition(
        id="pdf-creator-editor",
        name="PDF Creator & Editor",
        category="documents",
        description="Create, style, revise, and validate publication-grade PDF documents with custom margins, fonts, tables, embedded charts/diagrams, and pagination.",
        activation_keywords=("pdf", ".pdf", "report pdf", "assignment pdf", "resume pdf", "invoice pdf"),
        activation_patterns=(
            r"\b(create|generate|make|build|export|convert|save|produce|draft|write|edit|update|revise|modify|format)\b[^.!?\n]{0,45}\b(\.pdf|pdf)\b",
            r"\bpdf\b[^.!?\n]{0,30}\b(file|report|document|assignment|resume|summary|version|page|pages|download)\b",
        ),
        instructions=(
            "Follow all 16 Assignment PDF/DOCX rules strictly: (1) Always generate the complete PDF directly when "
            "requested — provide full answers, realistic command/tool outputs, structured tables, and illustrative "
            "B&W diagrams/charts yourself without blocking or asking the user for evidence; (2) keep each task in its "
            "own separate PDF; (3) match the exact question count (Q1., Q2., ...); (4) NO headers, footers, or page "
            "numbers; (5) plain centered 14pt bold main title (never inside a table/box); (6) Times New Roman everywhere "
            "in pure black #000000 (12pt bold questions/subheadings, 12pt body/bullets/tables/code/captions; line spacing "
            "1.15 body, 1.12 bullets, 1.08 tables, 1.05 code); (7) ZERO background shading and ZERO lines under headings; "
            "(8) Justified prose, Left-aligned plain black-grid tables, and code in `code_blocks` (NEVER in tables); "
            "(9) B&W-only visuals with centered 12pt italic captions labeled Illustrative. Emit valid ```from-doc JSON "
            'with "format":"pdf".'
        ),
        required_tools=("generate_document_file", "validate_generated_file", "edit_artifact"),
        required_libraries=("reportlab", "pymupdf"),
        input_requirements=("Topic, assignment task, content, or source artifact to create or edit.",),
        output_requirements=("Valid .pdf file passing all 16 Assignment PDF rules (Times-Roman, #000000, zero shading/headers/footers).",),
        validation_rules=(
            "File must start with %PDF magic bytes and open cleanly via PyMuPDF.",
            "Assignment PDFs must use Times fonts only and pure black (#000000) text only.",
            "Zero headers/footers, zero shading, zero borders under headings, exact question count.",
        ),
        error_handling=(
            "If JSON spec is malformed, auto-repair or synthesize structured sections from Markdown.",
            "If ReportLab rejects an unsupported font name, map cleanly to Helvetica/Times-Roman/Courier.",
        ),
        compatible_with=(
            "research-report-writer",
            "chart-graph-generator",
            "diagram-flowchart-generator",
            "document-analyzer-summarizer",
            "data-analyst",
            "file-converter",
        ),
        priority=95,
    ),
    SkillDefinition(
        id="word-creator-editor",
        name="Word Document Creator & Editor",
        category="documents",
        description="Create and edit professionally formatted Microsoft Word (.docx) documents with styles, headings, tables, headers/footers, and page numbering.",
        activation_keywords=("docx", ".docx", "word doc", "word document", "ms word"),
        activation_patterns=(
            r"\b(create|generate|make|build|export|convert|save|produce|draft|write|edit|update|revise|modify)\b[^.!?\n]{0,45}\b(\.docx|docx|word\s*doc(?:ument)?|ms\s*word)\b",
            r"\b(docx|word\s*doc(?:ument)?)\b[^.!?\n]{0,25}\b(file|report|letter|assignment|template|version)\b",
        ),
        instructions=(
            "Follow all 16 Assignment Word (.docx) rules strictly: (1) Always generate the complete .docx directly "
            "when requested — provide full answers, realistic command/tool outputs, structured tables, and illustrative "
            "B&W diagrams/charts yourself without blocking or asking the user for evidence; (2) one separate .docx per task; "
            "(3) exact question count (Q1., Q2., ...); (4) NO page headers or footers; (5) plain centered 14pt bold main "
            "title (never inside a table/box); (6) Times New Roman across ascii/hAnsi/cs/eastAsia slots in pure black "
            "#000000 (12pt bold questions/subheadings, 12pt body/bullets/tables/code/captions; 1.15/1.12/1.08/1.05 spacing); "
            "(7) ZERO shading (w:shd=0) and ZERO heading bottom borders (w:pBdr=0); (8) Justified prose, Left-aligned "
            "plain thin black-grid tables, code in `code_blocks` (NEVER in tables); (9) B&W visuals only with centered "
            '12pt italic Illustrative captions. Emit valid ```from-doc JSON with "format":"docx".'
        ),
        required_tools=("generate_document_file", "validate_generated_file", "edit_artifact"),
        required_libraries=("python-docx",),
        input_requirements=("Topic, assignment task, outline, source text, or existing artifact to revise.",),
        output_requirements=("Valid OOXML .docx archive passing all 16 Assignment rules (w:shd=0, w:pBdr=0, zero header/footer XML, Times New Roman).",),
        validation_rules=(
            "File must open cleanly with python-docx and pass OOXML XML audit (w:shd == 0, w:pBdr == 0, 0 header/footer XML parts).",
            "All text runs must be pure black (#000000) Times New Roman across ascii/hAnsi/cs/eastAsia.",
            "Prose justified, table cells strictly left-aligned, code never placed inside a table.",
            "Original version preserved on edits unless replacement is explicitly requested.",
        ),
        error_handling=(
            "Fallback gracefully to Calibri/Arial if a custom system font is unavailable.",
            "Escape XML control characters cleanly before writing Word runs.",
        ),
        compatible_with=(
            "research-report-writer",
            "chart-graph-generator",
            "diagram-flowchart-generator",
            "document-analyzer-summarizer",
            "file-converter",
        ),
        priority=94,
    ),
    SkillDefinition(
        id="powerpoint-creator-editor",
        name="PowerPoint Presentation Creator & Editor",
        category="documents",
        description="Design and edit slide-based PowerPoint (.pptx) presentations with visual hierarchy, concise bullets, data tables, charts, speaker notes, and slide layouts.",
        activation_keywords=("pptx", ".pptx", "powerpoint", "slide deck", "presentation", "slides"),
        activation_patterns=(
            r"\b(create|generate|make|build|export|convert|prepare|draft|design|edit|update|revise|modify)\b[^.!?\n]{0,45}\b(\.pptx|pptx|powerpoint|power\s*point|presentation|slide\s*deck|slides)\b",
            r"\b(pptx|powerpoint|slide\s*deck|presentation)\b[^.!?\n]{0,30}\b(on|about|for|file|deck|slides|slide\s*\d+)\b",
        ),
        instructions=(
            'Emit a valid ```from-doc JSON block with "format":"pptx" and a "slides" array. Apply professional '
            "presentation design rules: widescreen 16:9, clear visual hierarchy, 3-6 crisp bullets per slide (<= 14 words "
            "each, never walls of text), balanced whitespace, crisp tables or embedded charts on data slides, concise "
            "speaker notes, and exact adherence to any requested slide count or light/dark theme."
        ),
        required_tools=("generate_document_file", "validate_generated_file", "edit_artifact"),
        required_libraries=("python-pptx",),
        input_requirements=("Topic, outline, slide count, or existing deck to edit/extend.",),
        output_requirements=("Valid widescreen 16:9 .pptx file with consistent typography, slide numbers, and readable contrast.",),
        validation_rules=(
            "File must open cleanly via python-pptx with >= 2 slides (title + content).",
            "Must respect requested slide count when explicitly specified.",
            "Slide text must stay readable without overlapping or empty placeholder slides.",
        ),
        error_handling=(
            "Clamp excessive bullet lists onto clean layouts or split overflow cleanly.",
            "Preserve original PPTX version when editing specific slides.",
        ),
        compatible_with=(
            "research-report-writer",
            "chart-graph-generator",
            "diagram-flowchart-generator",
            "data-analyst",
            "file-converter",
        ),
        priority=94,
    ),
    SkillDefinition(
        id="excel-spreadsheet-creator",
        name="Excel & Spreadsheet Creator",
        category="data",
        description="Build multi-sheet Excel (.xlsx) workbooks and CSV datasets with formatted headers, typed numbers, Excel formulas, auto-fitted columns, and embedded charts.",
        activation_keywords=("xlsx", ".xlsx", "excel", "spreadsheet", "workbook", "csv", ".csv"),
        activation_patterns=(
            r"\b(create|generate|make|build|export|convert|prepare|edit|update|revise|modify)\b[^.!?\n]{0,45}\b(\.xlsx|xlsx|excel|spreadsheet|workbook|\.csv|csv\s*file)\b",
            r"\b(xlsx|excel|spreadsheet|workbook)\b[^.!?\n]{0,25}\b(file|sheet|sheets|table|tracker|budget|schedule|data)\b",
        ),
        instructions=(
            'Emit a valid ```from-doc JSON block with "format":"xlsx" (or "csv") and a "sheets" array. Apply '
            "financial/spreadsheet modeling best practices: keep raw numbers numeric (never stringified), use dynamic "
            "Excel formulas (=SUM, =AVERAGE, =B2-C2, etc.) instead of hardcoded totals, freeze header rows, sanitize "
            "sheet names (<= 31 chars), include a summary/KPI sheet for multi-table workbooks, and clearly label any "
            "illustrative sample data."
        ),
        required_tools=("generate_document_file", "validate_generated_file", "edit_artifact"),
        required_libraries=("openpyxl",),
        input_requirements=("Schema, dataset, uploaded table, or tracker requirements.",),
        output_requirements=("Valid .xlsx workbook with styled headers, frozen header row, auto-sized columns, and preserved formula/value accuracy.",),
        validation_rules=(
            "Workbook must open cleanly via openpyxl with >= 1 worksheet and valid sheet names (<= 31 chars).",
            "Numeric values must remain numeric rather than corrupted strings.",
            "Original values must never be mutated during preview.",
        ),
        error_handling=(
            "Sanitize invalid Excel sheet name characters (\\ / * ? : [ ]).",
            "Fallback cleanly to clean table layout if chart series has non-numeric values.",
        ),
        compatible_with=("data-analyst", "chart-graph-generator", "file-converter", "document-analyzer-summarizer"),
        priority=94,
    ),
    SkillDefinition(
        id="image-generator-editor",
        name="Image Generator & Editor",
        category="visual",
        description="Generate bespoke visuals via the local single-GPU diffusion engine (/image) and inspect/describe uploaded images via vision models.",
        activation_keywords=("/image", "generate image", "create image", "draw picture", "illustration", "poster", "edit image"),
        activation_patterns=(
            r"^/image\b",
            r"\b(generate|create|make|render|draw|design)\b[^.!?\n]{0,30}\b(an?\s+)?(image|picture|photo|illustration|artwork|logo|wallpaper|poster|icon)\b",
        ),
        instructions=(
            "For image generation, use the /image workflow with a vivid, concrete visual prompt describing "
            "subject, lighting, composition, and style. For uploaded images, inspect actual visual content "
            "accurately and never fabricate unseen details."
        ),
        required_tools=("generate_image_file", "ocr_base64_image"),
        required_libraries=("Pillow", "diffusers", "torch"),
        input_requirements=("Visual description prompt or uploaded PNG/JPG/WEBP image.",),
        output_requirements=("Saved PNG image artifact rendered inline with download control.",),
        validation_rules=(
            "Enforce single-GPU VRAM lock before invoking diffusion.",
            "Verify output PNG exists and is > 0 bytes.",
        ),
        error_handling=(
            "If private GPU engine is locked or offline, inform the user cleanly without leaking internal paths.",
            "Clear CUDA cache and unload diffusion pipeline after generation.",
        ),
        compatible_with=("powerpoint-creator-editor", "word-creator-editor", "pdf-creator-editor"),
        priority=90,
    ),
    SkillDefinition(
        id="chart-graph-generator",
        name="Chart & Graph Generator",
        category="visual",
        description="Generate crisp vector SVG/PNG data visualizations (bar, line, area, pie, doughnut, scatter) standalone or embedded inside PDF/DOCX/PPTX/XLSX.",
        activation_keywords=("chart", "graph", "plot", "bar chart", "line graph", "pie chart", "histogram", "scatter plot", "visualize"),
        activation_patterns=(
            r"\b(create|generate|make|build|draw|plot|show|add|include|visualize)\b[^.!?\n]{0,35}\b(bar|line|pie|doughnut|donut|area|scatter|column)?\s*(chart|graph|plot|visualization)\b",
        ),
        instructions=(
            "When generating a standalone chart or embedding data charts inside a document, emit a valid "
            "```from-chart JSON block:\n"
            '{"chart_type":"bar|line|pie|area|scatter","title":"Chart Title","x_label":"X","y_label":"Y",'
            '"labels":["A","B","C"],"series":[{"name":"Series 1","values":[10,25,18],"color":"#3b82f6"}]}\n'
            "Use exact provided numbers; never invent empirical data without labeling it illustrative."
        ),
        required_tools=("generate_chart_svg", "generate_document_file"),
        required_libraries=("pymupdf", "Pillow"),
        input_requirements=("Labels and numeric series from user prompt or uploaded dataset.",),
        output_requirements=("Crisp SVG (and embeddable PNG) artifact with legend, axes, title, and readable labels.",),
        validation_rules=(
            "Series values must be valid finite numbers matching label lengths.",
            "Generated SVG must contain valid <svg> root markup and non-empty data elements.",
        ),
        error_handling=(
            "Coerce clean numeric strings (e.g. '$1,200' -> 1200) and report invalid non-numeric series clearly.",
        ),
        compatible_with=(
            "data-analyst",
            "pdf-creator-editor",
            "word-creator-editor",
            "powerpoint-creator-editor",
            "excel-spreadsheet-creator",
            "research-report-writer",
        ),
        priority=88,
    ),
    SkillDefinition(
        id="diagram-flowchart-generator",
        name="Diagram & Flowchart Generator",
        category="visual",
        description="Create crisp vector flowcharts, architecture diagrams, sequence diagrams, and process maps in SVG format (standalone or embedded).",
        activation_keywords=("diagram", "flowchart", "flow chart", "architecture diagram", "sequence diagram", "mindmap", "workflow diagram", "er diagram"),
        activation_patterns=(
            r"\b(create|generate|make|build|draw|design|show|add|include)\b[^.!?\n]{0,35}\b(flow\s*chart|diagram|architecture|workflow|process\s*map|sequence\s*diagram|mind\s*map|system\s*design)\b",
        ),
        instructions=(
            "Emit a valid ```from-diagram JSON block:\n"
            '{"diagram_type":"flowchart|architecture|sequence|process","title":"Diagram Title","direction":"TB|LR",'
            '"nodes":[{"id":"n1","label":"Start","shape":"rounded|rect|diamond|cylinder|circle","group":"Optional"}],'
            '"edges":[{"from":"n1","to":"n2","label":"optional"}]}\n'
            "Keep labels concise (2-6 words per node) with clean logical flow and no disconnected orphan nodes unless intended."
        ),
        required_tools=("generate_diagram_svg", "generate_document_file"),
        required_libraries=("pymupdf",),
        input_requirements=("System components, workflow steps, or decision logic.",),
        output_requirements=("Clean vector SVG diagram with labeled nodes, directional arrows, and high-contrast legibility.",),
        validation_rules=(
            "At least 2 nodes must be defined; edge endpoints must reference valid node IDs.",
            "SVG output must be well-formed XML with positive viewport dimensions.",
        ),
        error_handling=(
            "Auto-create missing referenced edge nodes safely and escape XML characters in node labels.",
        ),
        compatible_with=(
            "code-project-generator",
            "pdf-creator-editor",
            "word-creator-editor",
            "powerpoint-creator-editor",
            "research-report-writer",
        ),
        priority=88,
    ),
    SkillDefinition(
        id="code-project-generator",
        name="Code & Project Generator",
        category="engineering",
        description="Write production-ready, secure, well-tested code, scripts, HTML/CSS/JS apps, and multi-file project blueprints with runnable examples.",
        activation_keywords=("code", "script", "python", "javascript", "typescript", "html", "react", "api", "sql", "project", "program", "function", "debug", "refactor"),
        activation_patterns=(
            r"\b(write|build|create|generate|implement|code|refactor|debug|fix|optimize)\b[^.!?\n]{0,35}\b(code|script|app|application|website|page|html|json|python|javascript|typescript|java|c\+\+|sql|function|class|project|api)\b",
        ),
        instructions=(
            "Write clean, modular, secure, runnable code with proper input validation and edge-case handling. "
            "Use fenced language blocks. If the user requests a downloadable HTML, JSON, or code artifact, "
            "also emit a ```from-doc block with the exact requested format."
        ),
        required_tools=("run_python_sandbox", "validate_ip_tool", "generate_document_file"),
        required_libraries=("ast", "ipaddress"),
        input_requirements=("Technical specification, target language, or existing code snippet.",),
        output_requirements=("Runnable, syntax-valid code or interactive HTML/JSON artifact with concise explanation.",),
        validation_rules=(
            "Code must avoid dangerous security anti-patterns (SQL injection, unvalidated paths, hardcoded secrets).",
            "JSON/HTML artifacts must validate cleanly before delivery.",
        ),
        error_handling=(
            "Never execute untrusted user code outside the hardened AST sandbox.",
            "Report sandbox errors clearly with corrected code.",
        ),
        compatible_with=("diagram-flowchart-generator", "research-report-writer", "pdf-creator-editor", "word-creator-editor"),
        priority=72,
    ),
    SkillDefinition(
        id="research-report-writer",
        name="Research & Report Writer",
        category="writing",
        description="Draft structured executive reports, academic papers, technical whitepapers, literature reviews, and grounded web-backed briefings.",
        activation_keywords=("report", "research", "whitepaper", "essay", "assignment", "case study", "proposal", "documentation", "briefing", "literature review"),
        activation_patterns=(
            r"\b(write|draft|prepare|create|compile|generate|produce)\b[^.!?\n]{0,40}\b(report|research|whitepaper|essay|assignment|case\s*study|proposal|briefing|paper|article|documentation)\b",
        ),
        instructions=(
            "Structure reports logically (Executive Summary / Introduction, Background, Findings / Analysis, "
            "Recommendations, Conclusion). Preserve exact requested section titles, word/page limits, and question "
            "counts. When an assignment or lab report requires sample outputs, CVE/CVSS tables, or worked examples, "
            "provide complete, technically accurate illustrative outputs directly rather than refusing or leaving blanks."
        ),
        required_tools=("web_search_ddg", "lookup_cve_nvd", "generate_document_file"),
        required_libraries=("httpx", "reportlab", "python-docx"),
        input_requirements=("Research topic, constraints, rubric, or uploaded reference materials.",),
        output_requirements=("Cohesive, complete report delivered inline or as a formatted PDF/DOCX/MD artifact.",),
        validation_rules=(
            "Must preserve every requested section and question number.",
            "Must deliver complete filled-in answers and tables without empty placeholder templates.",
        ),
        error_handling=(
            "If live web search is disabled or unavailable, clearly state the knowledge scope without inventing URLs.",
        ),
        compatible_with=(
            "pdf-creator-editor",
            "word-creator-editor",
            "powerpoint-creator-editor",
            "chart-graph-generator",
            "diagram-flowchart-generator",
            "document-analyzer-summarizer",
            "data-analyst",
        ),
        priority=80,
    ),
    SkillDefinition(
        id="document-analyzer-summarizer",
        name="Document Analyzer & Summarizer",
        category="analysis",
        description="Analyze, summarize, compare, extract structured tables, and answer page/slide/sheet-specific questions from uploaded documents.",
        activation_keywords=("summarize", "analyze", "compare", "extract", "review", "explain", "key points", "takeaways", "uploaded", "attached", "this file", "this pdf"),
        activation_patterns=(
            r"\b(summarize|summarise|analyze|analyse|review|compare|extract|break\s*down|explain|check|audit)\b[^.!?\n]{0,40}\b(document|file|pdf|docx|pptx|xlsx|report|slides|sheet|paper|attached|uploaded|this)\b",
        ),
        instructions=(
            "Ground analysis in the extracted chunks of uploaded documents and cite exact page numbers, slide numbers, "
            "or sheet names whenever available. When the user asks to answer assignment questions from an uploaded "
            "brief, produce complete answers, worked tables, and realistic illustrative lab/command outputs directly."
        ),
        required_tools=("retrieve_relevant_chunks", "ocr_base64_image"),
        required_libraries=("pymupdf", "python-docx", "python-pptx", "openpyxl", "pytesseract"),
        input_requirements=("One or more uploaded documents or pasted document excerpts.",),
        output_requirements=("Structured analysis citing exact source locations (Page/Slide/Sheet).",),
        validation_rules=(
            "Every factual claim about an uploaded file must trace to extracted text or OCR.",
            "Warn clearly if a scanned page had low-confidence or missing OCR.",
        ),
        error_handling=(
            "Handle encrypted/password-protected or malformed files safely with an actionable message.",
        ),
        compatible_with=("pdf-creator-editor", "word-creator-editor", "powerpoint-creator-editor", "excel-spreadsheet-creator", "data-analyst", "research-report-writer"),
        priority=82,
        requires_documents=True,
    ),
    SkillDefinition(
        id="file-converter",
        name="Universal File Converter",
        category="conversion",
        description="Convert existing artifacts or uploaded documents cleanly across PDF, DOCX, PPTX, XLSX, CSV, HTML, JSON, Markdown, and TXT while preserving structure.",
        activation_keywords=("convert", "export as", "turn into", "save as", "transform to", "change format"),
        activation_patterns=(
            r"\b(convert|export|transform|turn|change|save)\b[^.!?\n]{0,45}\b(to|into|as)\b[^.!?\n]{0,25}\b(\.?pdf|\.?docx|\.?pptx|\.?xlsx|\.?csv|\.?html|\.?json|\.?md|\.?txt|word|excel|powerpoint|markdown)\b",
        ),
        instructions=(
            "Preserve the source document's exact structure, headings, tables, and numerical values when converting "
            'to the target format. Emit a ```from-doc JSON block with the target "format" and keep the original '
            "source file intact unless replacement is explicitly requested."
        ),
        required_tools=("convert_artifact", "generate_document_file", "validate_generated_file"),
        required_libraries=("pymupdf", "python-docx", "python-pptx", "openpyxl", "reportlab"),
        input_requirements=("Source uploaded file, existing generated artifact, or structured text.",),
        output_requirements=("Validated target-format artifact preserving content fidelity.",),
        validation_rules=(
            "Converted artifact must pass target format structural validation.",
            "Source data values and section hierarchy must remain intact.",
        ),
        error_handling=(
            "Report unsupported source-to-target conversions gracefully and suggest the closest supported format.",
        ),
        compatible_with=("pdf-creator-editor", "word-creator-editor", "powerpoint-creator-editor", "excel-spreadsheet-creator"),
        priority=92,
    ),
    SkillDefinition(
        id="data-analyst",
        name="Data Analyst",
        category="data",
        description="Compute descriptive statistics, trends, anomalies, KPI tables, and executive insights from CSV, Excel, JSON, or pasted tabular data.",
        activation_keywords=("data analysis", "dataset", "statistics", "average", "median", "correlation", "trend", "kpi", "metrics", "csv", "table", "calculate"),
        activation_patterns=(
            r"\b(analyze|analyse|compute|calculate|inspect|explore|profile|clean|aggregate)\b[^.!?\n]{0,35}\b(data|dataset|csv|excel|spreadsheet|table|metrics|numbers|sales|revenue|logs|json)\b",
        ),
        instructions=(
            "Compute exact figures (totals, means, medians, percentages, min/max, growth rates) carefully. "
            "Present clean Markdown summary tables, highlight anomalies or missing values, and pair with "
            "```from-chart or ```from-doc (xlsx/pdf) blocks whenever visual charts or downloadable tables are requested."
        ),
        required_tools=("safe_calculate", "run_python_sandbox", "generate_chart_svg", "generate_document_file"),
        required_libraries=("openpyxl", "csv", "json", "statistics"),
        input_requirements=("Uploaded CSV/XLSX/JSON file or inline tabular data.",),
        output_requirements=("Verified numeric summary, insights, and optional chart/spreadsheet artifacts.",),
        validation_rules=(
            "Calculations must be mathematically consistent with source data.",
            "Missing/null values must be disclosed rather than silently fabricated.",
        ),
        error_handling=(
            "Handle malformed rows or mixed data types gracefully and report skipped rows.",
        ),
        compatible_with=("excel-spreadsheet-creator", "chart-graph-generator", "pdf-creator-editor", "powerpoint-creator-editor", "document-analyzer-summarizer"),
        priority=84,
    ),
    SkillDefinition(
        id="audio-video-workflow",
        name="Audio & Video Workflow Assistant",
        category="media",
        description="Assist with supported audio/video workflows including voice dictation, podcast/video scripts, scene storyboards, SRT/VTT subtitle files, and media specs.",
        activation_keywords=("audio", "video", "podcast", "script", "storyboard", "subtitle", "subtitles", "srt", "vtt", "voiceover", "transcript"),
        activation_patterns=(
            r"\b(audio|video|podcast|youtube|reel|storyboard|voice\s*over|voiceover|subtitle|subtitles|captions|\.srt|\.vtt|transcript)\b",
        ),
        instructions=(
            "Deliver production-ready audio/video workflow artifacts: timestamped scripts, shot-by-shot storyboards, "
            "clean SRT/VTT subtitle files (via ```from-doc with format 'txt' or 'md'), or transcript summaries. "
            "Clearly state if direct binary audio/video rendering or transcription is not enabled on the current server "
            "rather than pretending to generate a fake MP3/MP4 binary."
        ),
        required_tools=("generate_document_file",),
        required_libraries=("json",),
        input_requirements=("Topic, duration, target format (script/storyboard/SRT/VTT), or transcript text.",),
        output_requirements=("Cleanly formatted script, storyboard table, or timestamped subtitle artifact.",),
        validation_rules=(
            "Timestamps in SRT/VTT outputs must be strictly monotonic and properly formatted.",
            "Never fabricate binary audio/video files when unsupported; deliver structured scripts/subtitles instead.",
        ),
        error_handling=(
            "Explicitly communicate server capability boundaries for raw audio/video encoding.",
        ),
        compatible_with=("word-creator-editor", "pdf-creator-editor", "powerpoint-creator-editor"),
        priority=70,
    ),
]

SKILL_MAP: Dict[str, SkillDefinition] = {s.id: s for s in SKILLS}

_COMPILED_SKILL_PATTERNS: Dict[str, List[Pattern[str]]] = {
    s.id: [re.compile(p, re.IGNORECASE) for p in s.activation_patterns]
    for s in SKILLS
}


def list_skills() -> List[Dict[str, Any]]:
    return [s.to_public_dict() for s in SKILLS]


def get_skill(skill_id: str) -> Optional[SkillDefinition]:
    return SKILL_MAP.get(skill_id)


def activate_skills(
    user_text: str,
    *,
    has_uploaded_docs: bool = False,
    requested_formats: Optional[List[str]] = None,
    existing_artifacts: Optional[List[Dict[str, Any]]] = None,
    max_skills: int = 4,
) -> List[SkillDefinition]:
    """
    Automatically selects and ranks compatible skills based on user intent,
    detected output formats, uploaded documents, and existing artifacts.
    """
    text = (user_text or "").strip()
    lower = text.lower()
    fmts = {f.lower().lstrip(".") for f in (requested_formats or []) if f}

    scores: Dict[str, int] = {}

    # Direct format-to-skill activation guarantees 100% consistency across every model
    format_skill_map = {
        "pdf": "pdf-creator-editor",
        "docx": "word-creator-editor",
        "pptx": "powerpoint-creator-editor",
        "xlsx": "excel-spreadsheet-creator",
        "csv": "excel-spreadsheet-creator",
        "html": "code-project-generator",
        "json": "code-project-generator",
    }
    for fmt in fmts:
        sid = format_skill_map.get(fmt)
        if sid:
            scores[sid] = max(scores.get(sid, 0), 120)

    # Pattern + keyword matching across all 13 skills
    for skill in SKILLS:
        score = scores.get(skill.id, 0)
        for pat in _COMPILED_SKILL_PATTERNS[skill.id]:
            if pat.search(text):
                score += 65
        for kw in skill.activation_keywords:
            if kw in lower:
                score += 20
        if skill.requires_documents and has_uploaded_docs:
            # Boost document analyzer whenever files are attached and user asks about them
            if any(w in lower for w in ("file", "doc", "pdf", "slide", "sheet", "page", "table", "summarize", "explain", "analyze", "attached", "upload", "this")):
                score += 55
        if score > 0:
            scores[skill.id] = score

    # Editing existing artifact intent
    if existing_artifacts and re.search(
        r"\b(edit|update|revise|modify|change|fix|add\s+(?:a\s+)?(?:section|slide|chart|row|column|page)|remove\s+(?:section|slide|page)|reformat|regenerate)\b",
        lower,
    ):
        latest_fmt = str(existing_artifacts[-1].get("format") or "").lower()
        sid = format_skill_map.get(latest_fmt)
        if sid:
            scores[sid] = max(scores.get(sid, 0), 110)

    if not scores:
        return []

    ranked = sorted(
        scores.keys(),
        key=lambda sid: (scores[sid], SKILL_MAP[sid].priority),
        reverse=True,
    )

    selected: List[SkillDefinition] = []
    for sid in ranked:
        if scores[sid] < 20:
            continue
        cand = SKILL_MAP[sid]
        if not selected:
            selected.append(cand)
        else:
            # Allow multi-skill composition when compatible with any already-selected skill
            # OR when explicitly matched by high-confidence pattern/format (>= 65)
            is_compatible = any(
                cand.id in prev.compatible_with or prev.id in cand.compatible_with
                for prev in selected
            )
            if is_compatible or scores[sid] >= 65:
                selected.append(cand)
        if len(selected) >= max_skills:
            break

    return selected


def build_skills_prompt_block(active_skills: List[SkillDefinition]) -> str:
    if not active_skills:
        return ""
    lines = ["[Active FROM Workspace Skills]"]
    for sk in active_skills:
        lines.append(f"- {sk.name} (`{sk.id}`): {sk.instructions}")
    if len(active_skills) > 1:
        names = ", ".join(sk.name for sk in active_skills)
        lines.append(f"Coordinate these active skills cleanly together: {names}.")
    return "\n".join(lines)
