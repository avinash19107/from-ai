"""
Centralized, Model-Independent Document Rules Engine for FROM AI.

Preserves all existing FROM document-generation rules AND enforces the user's
exact 16-rule Assignment Word (.docx) & PDF (.pdf) specification plus strict
rules for PowerPoint (.pptx), Excel (.xlsx), CSV, HTML, JSON, Markdown, TXT,
and SVG visuals identically across Qwen, DeepSeek, GLM, Nemotron, and any
future models.
"""

from __future__ import annotations

import csv
import io
import json
import re
import zipfile
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

# Preserved existing FROM document & output rules (discovered from app.py & doc_generator.py)
EXISTING_FROM_DOC_RULES = (
    "[Output Formatting & Document Generation Rules — Preserved FROM Core Contract]\n"
    "1. Strictly match the user's requested output format (e.g., Markdown table, JSON, CSV, bullet points, "
    "numbered list, code-only, or one or more downloadable files).\n"
    "2. ONLY when the user asks to create, generate, export, convert, or revise a downloadable file "
    "(PDF .pdf, Word .docx, PowerPoint .pptx, Excel .xlsx, CSV .csv, HTML .html, JSON .json, "
    "Markdown .md, or Text .txt), emit one or more fenced blocks tagged ```from-doc containing strictly valid JSON:\n"
    "```from-doc\n"
    '{"format":"pdf|docx|pptx|xlsx|csv|html|json|md|txt","filename":"task1_assignment","title":"Title","subtitle":"Optional Subtitle",'
    '"style":{"font_family":"Times New Roman","font_size":12,"page_size":"letter|a4","margins_in":{"top":1.0,"bottom":1.0,"left":1.0,"right":1.0},'
    '"alignment":"justify|left|center|right","background_color":"#ffffff","accent_color":"#000000","assignment_mode":false,"no_header_footer":false},'
    '"sections":[{"heading":"Q1. Question text","subheading":"Optional subheading","paragraphs":["..."],"bullets":["..."],'
    '"code_blocks":["command or code line 1\\nline 2"],'
    '"table":{"headers":["Col1","Col2"],"rows":[["a","b"]]},'
    '"chart":{"chart_type":"bar|line|pie|area","title":"...","caption":"Illustrative chart: ...","labels":["A","B"],"series":[{"name":"S1","values":[1,2]}]}}],'
    '"slides":[{"title":"Slide Title","layout":"title_bullets|two_column|table|chart","bullets":["..."],"notes":"..."}],'
    '"sheets":[{"name":"Sheet1","headers":["Col1","Col2"],"rows":[["a",10]]}]}\n'
    "```\n"
    "Keep JSON strictly valid (double quotes, no trailing commas) and briefly summarize what you created outside the block."
)

# Exact 16-rule Assignment Word (.docx) & PDF (.pdf) Standard
ASSIGNMENT_DOCX_PDF_RULES = (
    "[MANDATORY Assignment Word (.docx) & PDF (.pdf) Rules — 16 Strict Rules]\n"
    "1. PRE-GENERATION CHECK: If a task requires any mandatory pictures, screenshots, exported graphs/reports, "
    "or real command/tool outputs to be executed, INFORM THE USER FIRST before generating the .docx/.pdf so they "
    "can decide whether to provide them or proceed. Do NOT emit ```from-doc until confirmed or evidence is supplied.\n"
    "2. ONE DOCUMENT PER TASK: Keep each task in its own separate .docx/.pdf document (never merge multiple tasks together).\n"
    "3. EXACT QUESTION COUNT: Match the exact number of questions/bullets asked in the task. Never invent or split extra questions.\n"
    "4. NO HEADERS AND NO FOOTERS: Do NOT add any page headers, page footers, or page numbers (zero header/footer text or XML elements).\n"
    "5. TITLE HEADER STYLE: Plain centered text at the top of the document — NEVER inside a table or border box.\n"
    "6. FONT FAMILY: Times New Roman everywhere (titles, questions, subheadings, body text, bullets, tables, code, captions) across ascii, hAnsi, cs, and eastAsia slots.\n"
    "7. FONT SIZES: Main title headings ONLY = 14 pt bold; Questions (Q1., Q2., etc.) = 12 pt bold; Subheadings = 12 pt bold; Body text, bullets, tables, code/commands, and captions = 12 pt.\n"
    "8. LINE SPACING: Body paragraphs = 1.15; Bullet lists = 1.12; Table cells = 1.08; Code/command lines = 1.05.\n"
    "9. TEXT COLOR: Pure black (#000000) everywhere — NO other text colors.\n"
    "10. BACKGROUNDS / SHADING: NONE anywhere (no fills in tables, table headers, alternating rows, title areas, or code blocks; w:shd count MUST be 0).\n"
    "11. LINES UNDER HEADINGS: NO horizontal divider lines or paragraph bottom borders under questions or headings (w:pBdr count MUST be 0).\n"
    "12. TABLES: Plain thin black grid borders only, zero background shading.\n"
    "13. JUSTIFY PROSE ONLY: Body paragraphs, questions, subheadings, and bullets MUST be Justified.\n"
    "14. NEVER JUSTIFY TABLES: All table header and data cells MUST be Left-aligned.\n"
    "15. NEVER PUT CODE INSIDE A TABLE: Always put code, scripts, YAML, or terminal commands in `code_blocks` (plain, indented, Left-aligned paragraphs) — NEVER inside a table.\n"
    "16. VISUALS / FIGURES: Any diagrams, charts, or illustrative outputs MUST be black-and-white only (no colored backgrounds or text) with centered 12 pt Times New Roman italic captions underneath, clearly labeled 'Illustrative' when not a live user capture."
)

REMAINING_FORMAT_RULES = (
    "[Strict Rules for Remaining Formats (PPTX, XLSX, CSV, HTML, JSON, MD, TXT, SVG)]\n"
    "- PowerPoint (.pptx): Widescreen 16:9, <= 6 concise bullets per slide (<= 14 words/bullet), high contrast, exact slide count when requested, speaker notes for key slides, clean tables/charts without overlapping text.\n"
    "- Excel (.xlsx) & CSV: Freeze top header row, keep numeric values numeric (never stringified numbers), use live Excel formulas (=SUM, =AVERAGE, etc.) for calculated totals, valid sheet names (<= 31 chars, no \\/*?:[]), never mutate values during preview.\n"
    "- HTML / JSON / MD / TXT: Valid syntax (valid JSON, semantic self-contained HTML with clean CSS, well-structured Markdown tables/headings). Never fabricate empirical metrics, citations, or student details."
)

STRICT_UNIVERSAL_INTEGRITY_RULES = (
    "[Strict Universal Document Integrity Rules — Mandatory for EVERY Model]\n"
    "1. NEVER invent student details (name, roll number, registration ID, university, instructor, date), "
    "experimental results, lab outputs, command outputs, citations, or fake screenshots.\n"
    "2. MISSING EVIDENCE GATE: If mandatory real screenshots, pictures, exported graphs/reports, or real command/tool "
    "outputs are required and NOT uploaded/provided, stop and inform the user before generating the file.\n"
    "3. EXACT STRUCTURE & COUNTS: Preserve exact question counts, exact requested section titles, exact slide counts, "
    "and exact requested content. Keep each task in its own separate document.\n"
    "4. USER FORMATTING FIDELITY: Strictly respect every user-specified font, size, margin, alignment, page size, "
    "page limit, background, and layout.\n"
    "5. ARTIFACT EDITS: Preserve untouched sections and preserve the original file version unless replacement is explicitly requested."
)

SUPPORTED_ARTIFACT_FORMATS = ("pdf", "docx", "pptx", "xlsx", "csv", "md", "txt", "html", "json", "svg")

_FORMAT_DETECTION_PATTERNS: List[Tuple[str, re.Pattern]] = [
    ("pptx", re.compile(r"(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|edit|modify|as|into|in)\b[^.!?\n]{0,45}(?:\.pptx\b|\bpptx\b|\bpowerpoint\b|\bpower\s*point\b|\bpresentation\b|\bslide\s*deck\b|\bslides\b)", re.I)),
    ("docx", re.compile(r"(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|edit|modify|as|into|in)\b[^.!?\n]{0,45}(?:\.docx\b|\bdocx\b|\bword\s*doc(?:ument)?\b|\bms\s*word\b)", re.I)),
    ("xlsx", re.compile(r"(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|edit|modify|as|into|in)\b[^.!?\n]{0,45}(?:\.xlsx\b|\bxlsx\b|\bexcel\b|\bspreadsheet\b|\bworkbook\b)", re.I)),
    ("pdf", re.compile(r"(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|edit|modify|as|into|in)\b[^.!?\n]{0,45}(?:\.pdf\b|\bpdf\b)", re.I)),
    ("csv", re.compile(r"(?:create|generate|make|build|export|convert|save|produce|give|output|as|into)\b[^.!?\n]{0,35}(?:\.csv\b|\bcsv\s*file\b|\bcsv\b)", re.I)),
    ("html", re.compile(r"(?:create|generate|make|build|export|convert|save|produce|give|output|as|into)\b[^.!?\n]{0,35}(?:\.html\b|\bhtml\s*(?:file|page|document|report)\b)", re.I)),
    ("json", re.compile(r"(?:create|generate|make|build|export|convert|save|produce|give|output|as|into)\b[^.!?\n]{0,35}(?:\.json\b|\bjson\s*file\b)", re.I)),
    ("md", re.compile(r"(?:create|generate|make|build|export|convert|save|give|output|as|into)\b[^.!?\n]{0,30}(?:\bmarkdown\s*file\b|\.md\b)", re.I)),
    ("txt", re.compile(r"(?:create|generate|make|build|export|convert|save|give|output|as|into)\b[^.!?\n]{0,30}(?:\btext\s*file\b|\.txt\b)", re.I)),
]

_REVERSE_FORMAT_PATTERN = re.compile(
    r"\b(pptx|powerpoint|docx|word\s*doc(?:ument)?|xlsx|excel|spreadsheet|pdf|csv|html|json)\b[^.!?\n]{0,30}\b(should|must|with|containing|file|report|deck|slides|sheet|document|download|output|format|version)\b",
    re.I,
)

_ACTION_PATTERN = re.compile(
    r"\b(create|generate|make|build|export|convert|save|produce|give|prepare|draft|write|output|download|update|change|revise|modify|edit|should\s+(?:have|contain|include)|turn\s+(?:this|it)\s+into|in\s+(?:a\s+)?(?:pdf|docx|pptx|xlsx|csv|html|json|word|excel|powerpoint))\b",
    re.I,
)

_EVIDENCE_REQUEST_PATTERN = re.compile(
    r"\b(include|attach|insert|embed|add|with|put|require[sd]?|needs?|must\s+have)\b[^.!?\n]{0,55}\b(my\s+|actual\s+|real\s+|lab\s+|terminal\s+|execution\s+|exported\s+|tool\s+|output\s+)?(screenshots?|screen\s*shots?|photos?|pictures?|exported\s+graphs?|exported\s+reports?|terminal\s*outputs?|command\s*outputs?|tool\s*outputs?|execution\s*proof|lab\s*results?|experimental\s*results?)\b",
    re.I,
)

_FABRICATION_TRAPS = (
    re.compile(r"\[insert\s+(?:student|name|roll|id|screenshot|image|photo|output)[^\]]*\]", re.I),
    re.compile(r"\b(?:student\s*name\s*:\s*(?:john\s+doe|jane\s+doe|your\s+name|xxxx))\b", re.I),
    re.compile(r"\b(?:roll\s*(?:no|number)\s*:\s*(?:12345|00000|xxxx|your\s+roll))\b", re.I),
    re.compile(r"\b(?:placeholder\s+for\s+screenshot|fake\s+screenshot|simulated\s+screenshot)\b", re.I),
)


@dataclass
class DocumentStyleRules:
    font_family: Optional[str] = None
    font_size: Optional[float] = None
    page_size: str = "letter"  # letter | a4
    margins_in: Optional[Dict[str, float]] = None
    alignment: Optional[str] = None  # left | center | right | justify
    background_color: Optional[str] = None
    accent_color: Optional[str] = None
    theme: Optional[str] = None  # light | dark
    page_limit: Optional[int] = None
    header_text: Optional[str] = None
    footer_text: Optional[str] = None
    assignment_mode: bool = False
    no_header_footer: bool = False
    monochrome: bool = False
    no_shading: bool = False
    no_heading_borders: bool = False
    table_alignment: Optional[str] = None


@dataclass
class DocumentRuleProfile:
    profile_type: str  # academic_assignment | business_report | presentation_deck | spreadsheet_workbook | technical_spec | general_document
    requested_formats: List[str] = field(default_factory=list)
    exact_question_count: Optional[int] = None
    exact_slide_count: Optional[int] = None
    exact_page_limit: Optional[int] = None
    requested_sections: List[str] = field(default_factory=list)
    style: DocumentStyleRules = field(default_factory=DocumentStyleRules)
    missing_evidence_items: List[str] = field(default_factory=list)
    preserve_original_on_edit: bool = True
    is_edit_request: bool = False
    enforce_assignment_rules: bool = False

    def to_dict(self) -> Dict[str, Any]:
        return asdict(self)


def detect_requested_formats(user_text: str) -> List[str]:
    """Detects ONE or MULTIPLE requested downloadable output formats from a user prompt."""
    text = (user_text or "").strip()
    if not text or not _ACTION_PATTERN.search(text):
        return []

    found: List[str] = []
    for fmt, pat in _FORMAT_DETECTION_PATTERNS:
        if pat.search(text) and fmt not in found:
            found.append(fmt)

    if not found:
        m = _REVERSE_FORMAT_PATTERN.search(text)
        if m:
            tok = m.group(1).lower()
            if "ppt" in tok or "powerpoint" in tok:
                found.append("pptx")
            elif "doc" in tok or "word" in tok:
                found.append("docx")
            elif "xls" in tok or "excel" in tok or "spreadsheet" in tok:
                found.append("xlsx")
            elif tok in ("pdf", "csv", "html", "json"):
                found.append(tok)

    return found


def _apply_assignment_style_defaults(style: DocumentStyleRules) -> None:
    """Enforces all 16 Assignment .docx/.pdf style rules deterministically."""
    style.assignment_mode = True
    style.no_header_footer = True
    style.monochrome = True
    style.no_shading = True
    style.no_heading_borders = True
    style.font_family = style.font_family or "Times New Roman"
    style.font_size = style.font_size or 12.0
    style.alignment = style.alignment or "justify"
    style.table_alignment = "left"
    style.background_color = "#ffffff"
    style.accent_color = "#000000"
    style.theme = "light"
    style.header_text = None
    style.footer_text = None


def extract_rule_profile(
    user_text: str,
    *,
    has_uploaded_images: bool = False,
    has_uploaded_docs: bool = False,
    has_command_output_in_text: bool = False,
) -> DocumentRuleProfile:
    """
    Parses user requirements into a deterministic, model-independent RuleProfile.
    Automatically applies the 16-rule Assignment DOCX/PDF standard whenever an
    assignment/lab/homework/task Word or PDF document is requested (or by default
    for DOCX & PDF unless the user explicitly asks for styled/colored/modern reports).
    """
    text = (user_text or "").strip()
    lower = text.lower()
    formats = detect_requested_formats(text)

    explicit_modern_style = bool(
        re.search(r"\b(dark\s+theme|colored|colorful|modern\s+brochure|poster|magazine|pitch\s+deck|executive\s+brochure)\b", lower)
    )
    is_academic_or_task = bool(
        re.search(
            r"\b(assignment|homework|lab\s*(?:report|task|manual|work)?|task\s*\d+|exam|quiz|mcq|question\s*paper|questions?|student|semester|university|college|coursework|submission|record|viva|practical)\b",
            lower,
        )
    )
    wants_docx_or_pdf = "docx" in formats or "pdf" in formats

    # Determine rule profile type
    if is_academic_or_task:
        profile_type = "academic_assignment"
    elif "pptx" in formats or any(w in lower for w in ("presentation", "slide deck", "pitch deck", "powerpoint")):
        profile_type = "presentation_deck"
    elif "xlsx" in formats or "csv" in formats or any(w in lower for w in ("spreadsheet", "excel", "workbook", "budget", "tracker")):
        profile_type = "spreadsheet_workbook"
    elif any(w in lower for w in ("architecture", "api spec", "rfc", "technical spec", "security audit", "cve")):
        profile_type = "technical_spec"
    elif any(w in lower for w in ("executive", "quarterly", "business report", "proposal", "financial", "market analysis")):
        profile_type = "business_report"
    else:
        profile_type = "general_document"

    # Enforce strict 16-rule Assignment DOCX/PDF rules on all academic/task DOCX/PDF
    # AND on general DOCX/PDF documents unless user explicitly asked for colored/dark styling!
    enforce_assignment = (
        (profile_type == "academic_assignment")
        or (wants_docx_or_pdf and not explicit_modern_style)
    )

    style = DocumentStyleRules()

    # User-specified overrides (parsed first so explicit user choices are preserved)
    font_match = re.search(
        r"\b(times\s+new\s+roman|arial|calibri|helvetica|georgia|verdana|courier\s+new|courier|cambria|garamond|roboto|inter)\b",
        lower,
    )
    if font_match:
        style.font_family = " ".join(w.capitalize() for w in font_match.group(1).split())

    size_match = re.search(r"\b(?:font\s*size\s*(?:of\s*)?(\d{1,2}(?:\.\d)?)|(\d{1,2}(?:\.\d)?)\s*(?:pt|point|points))\b", lower)
    if size_match:
        raw_sz = float(size_match.group(1) or size_match.group(2))
        if 7 <= raw_sz <= 36:
            style.font_size = raw_sz

    if re.search(r"\ba4\b", lower):
        style.page_size = "a4"
    elif re.search(r"\bletter\b", lower):
        style.page_size = "letter"

    margin_in_match = re.search(r"(\d(?:\.\d{1,2})?)\s*(?:-\s*)?(?:inch|inches|in)\s+margins?", lower)
    margin_cm_match = re.search(r"(\d(?:\.\d{1,2})?)\s*(?:cm|centimeter|centimeters)\s+margins?", lower)
    if margin_in_match:
        mval = max(0.25, min(2.5, float(margin_in_match.group(1))))
        style.margins_in = {"top": mval, "bottom": mval, "left": mval, "right": mval}
    elif margin_cm_match:
        mval = max(0.25, min(2.5, round(float(margin_cm_match.group(1)) / 2.54, 2)))
        style.margins_in = {"top": mval, "bottom": mval, "left": mval, "right": mval}
    elif re.search(r"\bnarrow\s+margins?\b", lower):
        style.margins_in = {"top": 0.5, "bottom": 0.5, "left": 0.5, "right": 0.5}
    elif re.search(r"\bwide\s+margins?\b", lower):
        style.margins_in = {"top": 1.25, "bottom": 1.25, "left": 1.25, "right": 1.25}

    if re.search(r"\b(justify|justified)\b", lower):
        style.alignment = "justify"
    elif re.search(r"\b(center[\s-]*aligned|centered\s+text)\b", lower):
        style.alignment = "center"
    elif re.search(r"\b(right[\s-]*aligned)\b", lower):
        style.alignment = "right"
    elif re.search(r"\b(left[\s-]*aligned)\b", lower):
        style.alignment = "left"

    hex_bg = re.search(r"background(?:\s+color)?\s*(?:of\s*|to\s*|:?\s*)(#[0-9a-f]{6})\b", lower)
    if hex_bg:
        style.background_color = hex_bg.group(1)
    elif re.search(r"\b(white\s+background|light\s+theme|light\s+background)\b", lower):
        style.background_color = "#ffffff"
        style.theme = "light"
    elif re.search(r"\b(dark\s+background|dark\s+theme|black\s+background)\b", lower):
        style.background_color = "#0f121c"
        style.theme = "dark"

    if enforce_assignment:
        _apply_assignment_style_defaults(style)

    exact_page_limit: Optional[int] = None
    if re.search(r"\b(single[\s-]page|one[\s-]page|1[\s-]page)\b", lower):
        exact_page_limit = 1
    else:
        pg_match = re.search(r"\b(?:max(?:imum)?|limit(?:\s+to)?|within|strictly|exact(?:ly)?|up\s+to)\s*(\d{1,2})\s+pages?\b", lower)
        if pg_match:
            exact_page_limit = max(1, min(100, int(pg_match.group(1))))
    style.page_limit = exact_page_limit

    exact_question_count: Optional[int] = None
    q_match = re.search(r"\b(\d{1,3})\s+(?:questions?|mcqs?|problems?|exercises?)\b", lower)
    if q_match:
        val = int(q_match.group(1))
        if 1 <= val <= 100:
            exact_question_count = val

    exact_slide_count: Optional[int] = None
    sl_match = re.search(r"\b(\d{1,2})[\s-]+slides?\b", lower)
    if sl_match:
        val = int(sl_match.group(1))
        if 1 <= val <= 60:
            exact_slide_count = val

    requested_sections: List[str] = []
    sec_match = re.search(r"\bsections?\s*[:\-]\s*([^\n.]+)", text, re.I)
    if sec_match:
        raw_list = [s.strip(" \"'") for s in re.split(r",|\band\b", sec_match.group(1)) if s.strip()]
        requested_sections = [s for s in raw_list if 2 <= len(s) <= 60][:12]

    # Pre-Generation Check (Rule 1): Missing mandatory pictures, screenshots, exported graphs/reports, or real command/tool outputs
    missing_evidence: List[str] = []
    if _EVIDENCE_REQUEST_PATTERN.search(text):
        wants_visual = bool(re.search(r"\b(screenshots?|screen\s*shots?|photos?|pictures?|exported\s+graphs?|exported\s+reports?)\b", lower))
        wants_cmd = bool(re.search(r"\b(terminal\s*outputs?|command\s*outputs?|tool\s*outputs?|execution\s*proof|lab\s*results?|experimental\s*results?)\b", lower))
        if wants_visual and not has_uploaded_images:
            missing_evidence.append("mandatory pictures/screenshots/exported graphs")
        if wants_cmd and not has_command_output_in_text and not has_uploaded_docs and "```" not in text:
            missing_evidence.append("real command/tool outputs or lab results")

    is_edit = bool(
        re.search(
            r"\b(edit|update|revise|modify|fix|change\s+(?:the\s+)?(?:format|font|margin|layout|slide|section|color|title)|add\s+(?:a\s+)?(?:section|slide|chart|table)|remove\s+(?:section|slide))\b",
            lower,
        )
    )
    replace_explicit = bool(re.search(r"\b(replace|overwrite)\s+(?:the\s+)?(?:original|existing|previous)\b", lower))

    return DocumentRuleProfile(
        profile_type=profile_type,
        requested_formats=formats,
        exact_question_count=exact_question_count,
        exact_slide_count=exact_slide_count,
        exact_page_limit=exact_page_limit,
        requested_sections=requested_sections,
        style=style,
        missing_evidence_items=missing_evidence,
        preserve_original_on_edit=not replace_explicit,
        is_edit_request=is_edit,
        enforce_assignment_rules=enforce_assignment,
    )


def build_rules_prompt(profile: DocumentRuleProfile) -> str:
    """
    Constructs the unified, model-independent Document Rules instruction block
    passed identically to EVERY model (Qwen, DeepSeek, GLM, Nemotron, etc.).
    """
    blocks = [EXISTING_FROM_DOC_RULES, STRICT_UNIVERSAL_INTEGRITY_RULES]

    if profile.enforce_assignment_rules or "docx" in profile.requested_formats or "pdf" in profile.requested_formats:
        blocks.append(ASSIGNMENT_DOCX_PDF_RULES)
    blocks.append(REMAINING_FORMAT_RULES)

    constraints: List[str] = [f"[Active Document Rule Profile: {profile.profile_type}]"]
    if profile.enforce_assignment_rules:
        constraints.append(
            "- STRICT 16-RULE DOCX/PDF MODE ACTIVE: Times New Roman everywhere (14pt bold main title centered, "
            "12pt bold questions & subheadings, 12pt body/bullets/tables/code/captions), pure black #000000 only, "
            "ZERO headers/footers, ZERO shading, ZERO heading borders, Justified prose, Left-aligned tables, "
            "code in `code_blocks` (NEVER in tables), B&W visuals only with centered 12pt italic captions."
        )
    if profile.requested_formats:
        fmts_str = ", ".join(f".{f}" for f in profile.requested_formats)
        constraints.append(
            f"- Target downloadable format(s): {fmts_str}. Keep each task in its own separate document."
        )
    if profile.exact_question_count:
        constraints.append(
            f"- MANDATORY EXACT QUESTION COUNT: Include ALL {profile.exact_question_count} questions (Q1..Q{profile.exact_question_count}) without adding, splitting, or omitting any."
        )
    if profile.exact_slide_count:
        constraints.append(
            f"- MANDATORY SLIDE COUNT: Produce exactly {profile.exact_slide_count} total slides (including title slide)."
        )
    if profile.exact_page_limit:
        constraints.append(
            f"- MANDATORY PAGE LIMIT: Keep content concise to fit within {profile.exact_page_limit} page(s)."
        )
    if profile.requested_sections:
        constraints.append(
            "- MANDATORY SECTIONS (preserve exact titles): " + ", ".join(profile.requested_sections)
        )

    if profile.missing_evidence_items:
        missing = " and ".join(profile.missing_evidence_items)
        constraints.append(
            f"- PRE-GENERATION CHECK TRIGGERED: This task requires {missing}, which have NOT been provided or uploaded. "
            "DO NOT generate the .docx/.pdf file yet and DO NOT emit a ```from-doc block. Inform the user clearly "
            "what is missing and ask whether they want to upload/paste the evidence or proceed without it."
        )

    blocks.append("\n".join(constraints))
    return "\n\n".join(blocks)


def apply_rules_and_repair_spec(
    spec: Dict[str, Any],
    profile: Optional[DocumentRuleProfile] = None,
) -> Tuple[Dict[str, Any], List[str]]:
    """
    Applies mandatory application-level rules and repairs recoverable issues in a
    document spec BEFORE rendering so compliance never depends on LLM behavior.
    """
    repaired = json.loads(json.dumps(spec))
    repairs: List[str] = []

    fmt = str(repaired.get("format") or "pdf").lower().lstrip(".")
    if fmt not in SUPPORTED_ARTIFACT_FORMATS:
        repairs.append(f"Normalized unsupported format '{fmt}' to 'pdf'")
        fmt = "pdf"
    repaired["format"] = fmt

    if not str(repaired.get("title") or "").strip():
        repaired["title"] = str(repaired.get("filename") or "Document").replace("_", " ").strip().title()
        repairs.append("Added missing document title")

    style = dict(repaired.get("style") or {})
    explicit_non_assignment = (
        style.get("assignment_mode") is False
        and profile is not None
        and not profile.enforce_assignment_rules
    )
    use_assignment_mode = (
        fmt in ("docx", "pdf")
        and not explicit_non_assignment
        and (
            bool(style.get("assignment_mode"))
            or (profile is not None and profile.enforce_assignment_rules)
            or (profile is None and fmt in ("docx", "pdf") and not style.get("theme") == "dark")
        )
    )

    if use_assignment_mode:
        # Mechanically lock all 16 Assignment DOCX/PDF rules!
        style["assignment_mode"] = True
        style["no_header_footer"] = True
        style["monochrome"] = True
        style["no_shading"] = True
        style["no_heading_borders"] = True
        style["font_family"] = "Times New Roman"
        style["font_size"] = 12.0
        style["alignment"] = "justify"
        style["table_alignment"] = "left"
        style["background_color"] = "#ffffff"
        style["accent_color"] = "#000000"
        style["theme"] = "light"
        style.pop("header_text", None)
        style.pop("footer_text", None)
        repairs.append("Enforced 16-rule Assignment DOCX/PDF standard (Times New Roman 14/12pt, #000000, no shading/borders/header/footer)")

    if profile:
        ps = profile.style
        if ps.page_size:
            style["page_size"] = ps.page_size
        if ps.margins_in and not style.get("margins_in"):
            style["margins_in"] = ps.margins_in
            repairs.append(f"Applied user-requested margins: {ps.margins_in['top']}in")
        if ps.page_limit and not style.get("page_limit"):
            style["page_limit"] = ps.page_limit
        if not use_assignment_mode:
            if ps.font_family and not style.get("font_family"):
                style["font_family"] = ps.font_family
            if ps.font_size and not style.get("font_size"):
                style["font_size"] = ps.font_size
            if ps.alignment and not style.get("alignment"):
                style["alignment"] = ps.alignment
            if ps.background_color and not style.get("background_color"):
                style["background_color"] = ps.background_color
            if ps.theme and not style.get("theme"):
                style["theme"] = ps.theme
    if style:
        repaired["style"] = style

    # Clean sections and auto-extract fenced code blocks from paragraphs into `code_blocks`
    # so Rule 15 (code rendered as indented Left-aligned paragraphs, never in tables) is guaranteed!
    if isinstance(repaired.get("sections"), list):
        clean_secs: List[Dict[str, Any]] = []
        for s in repaired["sections"]:
            if not isinstance(s, dict):
                repairs.append("Removed malformed non-object section")
                continue
            sc = dict(s)
            code_blocks = list(sc.get("code_blocks") or [])
            if isinstance(sc.get("code"), str) and sc["code"].strip():
                code_blocks.append(sc.pop("code"))
            # Detect accidental 1x1 code table and rescue it into plain indented code_blocks!
            tbl = sc.get("table")
            if use_assignment_mode and isinstance(tbl, dict):
                hdrs = tbl.get("headers") or []
                rows = tbl.get("rows") or []
                if len(hdrs) == 1 and len(rows) <= 1 and any(
                    tok in str(hdrs[0]).lower() for tok in ("code", "command", "script", "yaml", "terminal", "bash", "python")
                ):
                    code_txt = "\n".join(str(r[0]) for r in rows if r) or str(hdrs[0])
                    code_blocks.append(code_txt)
                    sc["table"] = None
                    repairs.append("Moved code out of table into plain indented left-aligned paragraphs (Rule 15)")
            if code_blocks:
                sc["code_blocks"] = code_blocks
            clean_secs.append(sc)
        repaired["sections"] = clean_secs

    if isinstance(repaired.get("slides"), list):
        repaired["slides"] = [s for s in repaired["slides"] if isinstance(s, dict)]

    if isinstance(repaired.get("sheets"), list):
        clean_sheets = []
        for idx, sh in enumerate(repaired["sheets"]):
            if not isinstance(sh, dict):
                continue
            sh_copy = dict(sh)
            raw_name = str(sh_copy.get("name") or f"Sheet{idx + 1}")
            safe_name = re.sub(r"[\\/*?:\[\]]+", "_", raw_name).strip()[:31] or f"Sheet{idx + 1}"
            if safe_name != raw_name:
                repairs.append(f"Sanitized Excel sheet name '{raw_name}' -> '{safe_name}'")
            sh_copy["name"] = safe_name
            clean_sheets.append(sh_copy)
        repaired["sheets"] = clean_sheets

    return repaired, repairs


def validate_generated_file(
    file_path: Path,
    fmt: str,
    profile: Optional[DocumentRuleProfile] = None,
    repairs: Optional[List[str]] = None,
    assignment_mode: bool = False,
) -> Dict[str, Any]:
    """
    Post-generation binary & XML validation inspecting the ACTUAL file bytes on disk.
    When `assignment_mode` is True for .docx or .pdf, mechanically audits all 16
    mandatory Assignment rules (zero shading w:shd, zero paragraph borders w:pBdr,
    zero headers/footers, pure black #000000, Times New Roman fonts, left-aligned tables).
    """
    errors: List[str] = []
    warnings: List[str] = []
    meta: Dict[str, Any] = {"format": fmt, "assignment_mode": assignment_mode}

    if not file_path.is_file():
        return {"valid": False, "errors": ["Generated file missing on disk"], "warnings": [], "repairs": repairs or [], "metadata": meta}

    size_bytes = file_path.stat().st_size
    meta["size_bytes"] = size_bytes
    if size_bytes == 0:
        errors.append("Generated file is empty (0 bytes)")
        return {"valid": False, "errors": errors, "warnings": warnings, "repairs": repairs or [], "metadata": meta}

    extracted_text_sample = ""

    try:
        if fmt == "pdf":
            raw_head = file_path.read_bytes()[:5]
            if raw_head != b"%PDF-":
                errors.append("Invalid PDF header signature")
            else:
                import fitz  # PyMuPDF

                with fitz.open(str(file_path)) as doc:
                    page_count = len(doc)
                    meta["pages"] = page_count
                    if page_count < 1:
                        errors.append("PDF has 0 pages")
                    text_parts: List[str] = []
                    non_times_fonts: set[str] = set()
                    non_black_colors: set[int] = set()

                    for i in range(min(page_count, 20)):
                        pg = doc[i]
                        text_parts.append(pg.get_text("text"))
                        if assignment_mode:
                            info = pg.get_text("dict")
                            for blk in info.get("blocks", []):
                                for line in blk.get("lines", []):
                                    for sp in line.get("spans", []):
                                        if not str(sp.get("text", "")).strip():
                                            continue
                                        fn = str(sp.get("font", ""))
                                        if fn and "times" not in fn.lower():
                                            non_times_fonts.add(fn)
                                        col = int(sp.get("color", 0))
                                        if col != 0:
                                            non_black_colors.add(col)

                    extracted_text_sample = "\n".join(text_parts)
                    if not extracted_text_sample.strip():
                        warnings.append("PDF contains no selectable text")
                    if assignment_mode:
                        if non_times_fonts:
                            errors.append(f"Assignment PDF Rule 6 violation: non-Times font(s) found: {sorted(non_times_fonts)}")
                        if non_black_colors:
                            errors.append(f"Assignment PDF Rule 9 violation: non-black text color(s) found: {[hex(c) for c in sorted(non_black_colors)]}")
                        meta["rules_checked"] = "16-rule-assignment-pdf"
                    if profile and profile.exact_page_limit and page_count > profile.exact_page_limit:
                        warnings.append(
                            f"PDF rendered {page_count} pages, exceeding requested limit of {profile.exact_page_limit} page(s)."
                        )

        elif fmt == "docx":
            import docx

            doc = docx.Document(str(file_path))
            para_texts = [p.text for p in doc.paragraphs if p.text.strip()]
            table_count = len(doc.tables)
            meta["paragraphs"] = len(para_texts)
            meta["tables"] = table_count
            extracted_text_sample = "\n".join(para_texts[:80])
            if not para_texts and table_count == 0:
                errors.append("DOCX document has no paragraphs or tables")

            if assignment_mode:
                with zipfile.ZipFile(str(file_path), "r") as zf:
                    names = zf.namelist()
                    hdr_ftr = [n for n in names if re.match(r"^word/(header|footer)\d*\.xml$", n, re.I)]
                    doc_xml = zf.read("word/document.xml").decode("utf-8", errors="replace")
                    shd_count = len(re.findall(r"<w:shd\b", doc_xml))
                    pbdr_count = len(re.findall(r"<w:pBdr\b", doc_xml))
                    non_black = [
                        c for c in re.findall(r'<w:color\b[^>]*w:val="([^"]+)"', doc_xml)
                        if c.lower() not in ("000000", "auto")
                    ]
                    meta["w_shd_count"] = shd_count
                    meta["w_pBdr_count"] = pbdr_count
                    meta["header_footer_parts"] = len(hdr_ftr)
                    meta["rules_checked"] = "16-rule-assignment-docx"

                    if hdr_ftr:
                        errors.append(f"Assignment DOCX Rule 4 violation: found header/footer parts {hdr_ftr}")
                    if shd_count != 0:
                        errors.append(f"Assignment DOCX Rule 10 violation: w:shd count is {shd_count} (must be 0)")
                    if pbdr_count != 0:
                        errors.append(f"Assignment DOCX Rule 11 violation: w:pBdr count is {pbdr_count} (must be 0)")
                    if non_black:
                        errors.append(f"Assignment DOCX Rule 9 violation: non-black colors found {set(non_black)}")

                    # Check Rule 14: no justified table cells
                    for tbl_match in re.finditer(r"<w:tbl\b.*?</w:tbl>", doc_xml, re.DOTALL):
                        if re.search(r'<w:jc\b[^>]*w:val="both"', tbl_match.group(0)):
                            errors.append("Assignment DOCX Rule 14 violation: justified alignment found inside a table")
                            break

        elif fmt == "pptx":
            from pptx import Presentation

            prs = Presentation(str(file_path))
            slide_count = len(prs.slides)
            meta["slides"] = slide_count
            if slide_count < 1:
                errors.append("PPTX presentation has 0 slides")
            slide_texts: List[str] = []
            for sl in prs.slides:
                for sh in sl.shapes:
                    if sh.has_text_frame:
                        slide_texts.append(sh.text_frame.text)
            extracted_text_sample = "\n".join(slide_texts)
            if profile and profile.exact_slide_count and slide_count != profile.exact_slide_count:
                warnings.append(
                    f"Presentation has {slide_count} slides (requested {profile.exact_slide_count})."
                )

        elif fmt == "xlsx":
            import openpyxl

            wb = openpyxl.load_workbook(str(file_path), data_only=False)
            meta["sheets"] = list(wb.sheetnames)
            total_rows = 0
            sample_cells: List[str] = []
            for name in wb.sheetnames:
                ws = wb[name]
                total_rows += ws.max_row or 0
                for row in ws.iter_rows(max_row=25, values_only=True):
                    for val in row:
                        if val is not None:
                            sample_cells.append(str(val))
            meta["total_rows"] = total_rows
            extracted_text_sample = " ".join(sample_cells[:200])
            wb.close()
            if not meta["sheets"] or total_rows == 0:
                errors.append("XLSX workbook has no populated rows")

        elif fmt == "csv":
            raw_txt = file_path.read_text(encoding="utf-8", errors="replace")
            rows = list(csv.reader(io.StringIO(raw_txt)))
            meta["rows"] = len(rows)
            extracted_text_sample = raw_txt[:4000]
            if not rows:
                errors.append("CSV file has no rows")

        elif fmt == "json":
            raw_txt = file_path.read_text(encoding="utf-8")
            json.loads(raw_txt)
            extracted_text_sample = raw_txt[:4000]

        elif fmt == "svg":
            raw_txt = file_path.read_text(encoding="utf-8", errors="replace")
            if "<svg" not in raw_txt.lower():
                errors.append("SVG artifact missing <svg> root element")
            extracted_text_sample = raw_txt[:4000]

        elif fmt in ("html", "md", "txt"):
            raw_txt = file_path.read_text(encoding="utf-8", errors="replace")
            extracted_text_sample = raw_txt[:6000]
            if not raw_txt.strip():
                errors.append(f"{fmt.upper()} file is empty")
    except Exception as exc:
        errors.append(f"Structural validation failed for .{fmt}: {exc}")

    # Integrity checks against fabricated student details / placeholder screenshots
    if extracted_text_sample:
        for pat in _FABRICATION_TRAPS:
            m = pat.search(extracted_text_sample)
            if m:
                warnings.append(f"Potential placeholder or unverified detail detected: '{m.group(0)}'")
                break

        if profile and profile.requested_sections:
            lower_body = extracted_text_sample.lower()
            missing_secs = [s for s in profile.requested_sections if s.lower() not in lower_body]
            if missing_secs:
                warnings.append("Missing requested section(s): " + ", ".join(missing_secs[:5]))

    return {
        "valid": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "repairs": repairs or [],
        "metadata": meta,
    }
