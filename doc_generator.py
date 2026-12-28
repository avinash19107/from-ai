"""
Professional Document Generation Engine for FROM.
Generates cleanly formatted PPTX, DOCX, PDF, XLSX, MD, and TXT files from structured JSON
or Markdown content.
"""

import json
import re
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SUPPORTED_OUTPUT_FORMATS = {"pptx", "docx", "pdf", "xlsx", "md", "txt"}

DOC_BLOCK_PATTERN = re.compile(r"```from-doc\s*(\{.*?\})\s*```", re.DOTALL | re.IGNORECASE)

FILE_FORMAT_PATTERNS: List[Tuple[str, re.Pattern]] = [
    ("pptx", re.compile(r"\b(pptx|powerpoint|power\s*point|slide\s*deck|presentation|\.pptx|\.ppt)\b", re.I)),
    ("docx", re.compile(r"\b(docx|word\s*doc(?:ument)?|ms\s*word|\.docx)\b", re.I)),
    ("xlsx", re.compile(r"\b(xlsx|excel|spreadsheet|workbook|\.xlsx)\b", re.I)),
    ("pdf", re.compile(r"\b(pdf|\.pdf)\b", re.I)),
    ("md", re.compile(r"\b(markdown\s*file|\.md\s*file|as\s+\.?md)\b", re.I)),
    ("txt", re.compile(r"\b(text\s*file|\.txt\s*file|as\s+\.?txt)\b", re.I)),
]

FILE_ACTION_PATTERN = re.compile(
    r"\b(create|generate|make|build|export|convert|save|produce|give|prepare|draft|write|output|download|update|change|revise|modify|turn\s+(?:this|it)\s+into|in\s+(?:a\s+)?(?:pdf|docx|pptx|xlsx|word|excel|powerpoint))\b",
    re.I,
)


def detect_requested_output_format(user_text: str) -> Optional[str]:
    """
    Detects if the user is explicitly asking to generate/export/convert/revise output
    into a downloadable file format (pptx, docx, pdf, xlsx, md, txt).
    Avoids false positives when the user is only asking questions *about* an uploaded PDF/DOCX.
    """
    text = (user_text or "").strip()
    if not text or not FILE_ACTION_PATTERN.search(text):
        return None

    # Check explicit output phrases first (e.g. "as a pdf", "into pptx", "generate a word doc")
    explicit_patterns: List[Tuple[str, re.Pattern]] = [
        ("pptx", re.compile(r"(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|as|into|in)\b[^.!?\n]{0,40}(?:\.pptx\b|\bpptx\b|\bpowerpoint\b|\bpower\s*point\b|\bpresentation\b|\bslide\s*deck\b|\bslides\b)", re.I)),
        ("docx", re.compile(r"(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|as|into|in)\b[^.!?\n]{0,40}(?:\.docx\b|\bdocx\b|\bword\s*doc(?:ument)?\b|\bms\s*word\b)", re.I)),
        ("xlsx", re.compile(r"(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|as|into|in)\b[^.!?\n]{0,40}(?:\.xlsx\b|\bxlsx\b|\bexcel\b|\bspreadsheet\b|\bworkbook\b)", re.I)),
        ("pdf", re.compile(r"(?:create|generate|make|build|export|convert|produce|prepare|draft|give|output|update|change|revise|as|into|in)\b[^.!?\n]{0,40}(?:\.pdf\b|\bpdf\b)", re.I)),
        ("md", re.compile(r"(?:create|generate|make|build|export|convert|save|give|output|as|into)\b[^.!?\n]{0,30}(?:\bmarkdown\s*file\b|\.md\b)", re.I)),
        ("txt", re.compile(r"(?:create|generate|make|build|export|convert|save|give|output|as|into)\b[^.!?\n]{0,30}(?:\btext\s*file\b|\.txt\b)", re.I)),
    ]
    for fmt, pat in explicit_patterns:
        if pat.search(text):
            return fmt

    # Fallback: e.g. "PDF report please" / "PowerPoint slides on cybersecurity"
    reverse_pat = re.compile(r"\b(pptx|powerpoint|docx|word\s*doc(?:ument)?|xlsx|excel|spreadsheet|pdf)\b[^.!?\n]{0,25}\b(file|report|deck|slides|sheet|document|download|output|format)\b", re.I)
    m = reverse_pat.search(text)
    if m:
        token = m.group(1).lower()
        for fmt, pat in FILE_FORMAT_PATTERNS:
            if pat.search(token):
                return fmt
    return None


def sanitize_output_filename(raw_name: str, fmt: str) -> str:
    ext = f".{fmt.lower().lstrip('.')}"
    base = Path(raw_name or "generated_document").stem
    clean = re.sub(r"[^A-Za-z0-9._ -]+", "_", base).strip(" ._") or "document"
    return f"{clean[:80]}{ext}"


def extract_doc_requests(text: str) -> List[Dict[str, Any]]:
    """Finds any ```from-doc { ... } ``` JSON specifications inside an assistant reply."""
    specs: List[Dict[str, Any]] = []
    for match in DOC_BLOCK_PATTERN.finditer(text or ""):
        raw_json = match.group(1).strip()
        # Clean minor trailing commas that smaller models occasionally emit
        cleaned = re.sub(r",\s*([}\]])", r"\1", raw_json)
        try:
            parsed = json.loads(cleaned)
            if isinstance(parsed, dict) and str(parsed.get("format", "")).lower() in SUPPORTED_OUTPUT_FORMATS:
                specs.append(parsed)
        except json.JSONDecodeError:
            continue
    return specs


def strip_doc_blocks(text: str) -> str:
    """Replaces raw ```from-doc ...``` JSON blocks with a clean note in displayed text."""
    return DOC_BLOCK_PATTERN.sub("", text or "").strip()


def _markdown_to_sections(title: str, markdown: str) -> Dict[str, Any]:
    """Converts plain Markdown content into a structured spec for DOCX/PDF/PPTX/XLSX generation."""
    sections: List[Dict[str, Any]] = []
    current: Dict[str, Any] = {"heading": title or "Overview", "paragraphs": [], "bullets": [], "table": None}

    lines = (markdown or "").splitlines()
    i = 0
    while i < len(lines):
        line = lines[i].rstrip()
        stripped = line.strip()
        if not stripped:
            i += 1
            continue

        # Markdown heading
        if stripped.startswith("#"):
            if current["paragraphs"] or current["bullets"] or current["table"]:
                sections.append(current)
            heading_text = stripped.lstrip("#").strip()
            current = {"heading": heading_text, "paragraphs": [], "bullets": [], "table": None}
            i += 1
            continue

        # Markdown table
        if stripped.startswith("|") and i + 1 < len(lines) and "---" in lines[i + 1]:
            tbl_rows: List[List[str]] = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                row_str = lines[i].strip().strip("|")
                if not re.fullmatch(r"[\s|:-]+", row_str):
                    tbl_rows.append([c.strip() for c in row_str.split("|")])
                i += 1
            if tbl_rows:
                current["table"] = {"headers": tbl_rows[0], "rows": tbl_rows[1:]}
            continue

        # Bullet list
        if re.match(r"^[-*•]\s+", stripped) or re.match(r"^\d+\.\s+", stripped):
            item = re.sub(r"^([-*•]|\d+\.)\s+", "", stripped).strip()
            current["bullets"].append(item)
            i += 1
            continue

        current["paragraphs"].append(stripped)
        i += 1

    if current["paragraphs"] or current["bullets"] or current["table"]:
        sections.append(current)

    return {"title": title or "Document", "subtitle": "Generated by FROM", "sections": sections}


def _generate_docx(spec: Dict[str, Any], out_path: Path) -> None:
    import docx
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement, parse_xml
    from docx.oxml.ns import nsdecls, qn
    from docx.shared import Inches, Pt, RGBColor

    doc = docx.Document()
    for section in doc.sections:
        section.top_margin = Inches(0.85)
        section.bottom_margin = Inches(0.85)
        section.left_margin = Inches(0.9)
        section.right_margin = Inches(0.9)
        # Footer with automatic page numbering
        footer = section.footer
        fp = footer.paragraphs[0]
        fp.alignment = WD_ALIGN_PARAGRAPH.RIGHT
        run = fp.add_run("Page ")
        run.font.size = Pt(9)
        run.font.color.rgb = RGBColor(120, 120, 130)
        fld_begin = OxmlElement("w:fldChar")
        fld_begin.set(qn("w:fldCharType"), "begin")
        instr = OxmlElement("w:instrText")
        instr.set(qn("xml:space"), "preserve")
        instr.text = "PAGE"
        fld_end = OxmlElement("w:fldChar")
        fld_end.set(qn("w:fldCharType"), "end")
        r_elem = fp.add_run()
        r_elem.font.size = Pt(9)
        r_elem.font.color.rgb = RGBColor(120, 120, 130)
        r_elem._r.append(fld_begin)
        r_elem._r.append(instr)
        r_elem._r.append(fld_end)

    normal_style = doc.styles["Normal"]
    normal_style.font.name = "Calibri"
    normal_style.font.size = Pt(11)
    normal_style.paragraph_format.space_after = Pt(6)
    normal_style.paragraph_format.line_spacing = 1.18

    title_p = doc.add_heading(spec.get("title") or "Document", level=0)
    title_p.runs[0].font.color.rgb = RGBColor(24, 34, 64)
    if spec.get("subtitle"):
        sub = doc.add_paragraph(str(spec["subtitle"]))
        sub.runs[0].font.size = Pt(11.5)
        sub.runs[0].font.color.rgb = RGBColor(100, 110, 125)

    for sec in spec.get("sections") or []:
        if sec.get("heading"):
            h = doc.add_heading(str(sec["heading"]), level=1)
            for r in h.runs:
                r.font.color.rgb = RGBColor(30, 58, 138)
        for p_text in sec.get("paragraphs") or []:
            doc.add_paragraph(str(p_text))
        for b_text in sec.get("bullets") or []:
            doc.add_paragraph(str(b_text), style="List Bullet")

        tbl_spec = sec.get("table")
        if isinstance(tbl_spec, dict) and tbl_spec.get("headers"):
            headers = [str(h) for h in tbl_spec["headers"]]
            rows = tbl_spec.get("rows") or []
            table = doc.add_table(rows=1 + len(rows), cols=len(headers))
            table.style = "Table Grid"
            hdr_cells = table.rows[0].cells
            for idx, h_text in enumerate(headers):
                hdr_cells[idx].text = h_text
                shading = parse_xml(f'<w:shd {nsdecls("w")} w:fill="1E3A8A"/>')
                hdr_cells[idx]._tc.get_or_add_tcPr().append(shading)
                for p in hdr_cells[idx].paragraphs:
                    for r in p.runs:
                        r.bold = True
                        r.font.color.rgb = RGBColor(255, 255, 255)
                        r.font.size = Pt(10)
            for r_i, row_data in enumerate(rows, start=1):
                cells = table.rows[r_i].cells
                for c_i in range(len(headers)):
                    val = str(row_data[c_i]) if c_i < len(row_data) else ""
                    cells[c_i].text = val
                    if r_i % 2 == 0:
                        shading = parse_xml(f'<w:shd {nsdecls("w")} w:fill="F3F6FB"/>')
                        cells[c_i]._tc.get_or_add_tcPr().append(shading)
            doc.add_paragraph("")

    doc.save(str(out_path))


def _generate_pdf(spec: Dict[str, Any], out_path: Path) -> None:
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import LETTER
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.lib.units import inch
    from reportlab.platypus import ListFlowable, ListItem, Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

    def escape_xml(s: str) -> str:
        return (
            str(s)
            .replace("&", "&amp;")
            .replace("<", "&lt;")
            .replace(">", "&gt;")
        )

    def draw_page_number(canvas_obj, doc_obj):
        canvas_obj.saveState()
        canvas_obj.setFont("Helvetica", 9)
        canvas_obj.setFillColor(colors.HexColor("#6b7280"))
        canvas_obj.drawRightString(LETTER[0] - 0.8 * inch, 0.5 * inch, f"Page {doc_obj.page}")
        canvas_obj.restoreState()

    doc = SimpleDocTemplate(
        str(out_path),
        pagesize=LETTER,
        leftMargin=0.85 * inch,
        rightMargin=0.85 * inch,
        topMargin=0.85 * inch,
        bottomMargin=0.85 * inch,
        title=str(spec.get("title") or "Document"),
    )

    styles = getSampleStyleSheet()
    title_style = ParagraphStyle(
        "FromTitle", parent=styles["Title"], fontName="Helvetica-Bold", fontSize=22,
        leading=26, textColor=colors.HexColor("#0f172a"), spaceAfter=6, alignment=0,
    )
    subtitle_style = ParagraphStyle(
        "FromSub", parent=styles["Normal"], fontName="Helvetica", fontSize=11,
        leading=15, textColor=colors.HexColor("#475569"), spaceAfter=18,
    )
    h1_style = ParagraphStyle(
        "FromH1", parent=styles["Heading1"], fontName="Helvetica-Bold", fontSize=14,
        leading=18, textColor=colors.HexColor("#1e3a8a"), spaceBefore=14, spaceAfter=6,
    )
    body_style = ParagraphStyle(
        "FromBody", parent=styles["Normal"], fontName="Helvetica", fontSize=10.5,
        leading=15.5, textColor=colors.HexColor("#1f2937"), spaceAfter=7,
    )

    story = [Paragraph(escape_xml(spec.get("title") or "Document"), title_style)]
    if spec.get("subtitle"):
        story.append(Paragraph(escape_xml(spec["subtitle"]), subtitle_style))

    for sec in spec.get("sections") or []:
        if sec.get("heading"):
            story.append(Paragraph(escape_xml(sec["heading"]), h1_style))
        for p_text in sec.get("paragraphs") or []:
            story.append(Paragraph(escape_xml(p_text), body_style))

        bullets = sec.get("bullets") or []
        if bullets:
            items = [ListItem(Paragraph(escape_xml(b), body_style)) for b in bullets]
            story.append(ListFlowable(items, bulletType="bullet", leftIndent=16, spaceAfter=8))

        tbl_spec = sec.get("table")
        if isinstance(tbl_spec, dict) and tbl_spec.get("headers"):
            headers = [Paragraph(f"<b>{escape_xml(h)}</b>", ParagraphStyle("TH", parent=body_style, textColor=colors.white, fontSize=9.5)) for h in tbl_spec["headers"]]
            data = [headers]
            for row in tbl_spec.get("rows") or []:
                padded = [
                    Paragraph(escape_xml(row[i] if i < len(row) else ""), ParagraphStyle("TD", parent=body_style, fontSize=9.5, leading=13))
                    for i in range(len(headers))
                ]
                data.append(padded)
            avail_w = LETTER[0] - 1.7 * inch
            col_w = [avail_w / max(1, len(headers))] * len(headers)
            table = Table(data, colWidths=col_w, repeatRows=1)
            table.setStyle(
                TableStyle(
                    [
                        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#1e3a8a")),
                        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#f8fafc")]),
                        ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#cbd5e1")),
                        ("TOPPADDING", (0, 0), (-1, -1), 6),
                        ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
                        ("LEFTPADDING", (0, 0), (-1, -1), 7),
                        ("RIGHTPADDING", (0, 0), (-1, -1), 7),
                        ("VALIGN", (0, 0), (-1, -1), "TOP"),
                    ]
                )
            )
            story.append(Spacer(1, 4))
            story.append(table)
            story.append(Spacer(1, 10))

    doc.build(story, onFirstPage=draw_page_number, onLaterPages=draw_page_number)


def _generate_pptx(spec: Dict[str, Any], out_path: Path) -> None:
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.enum.text import PP_ALIGN
    from pptx.util import Inches, Pt

    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    blank = prs.slide_layouts[6]

    bg_dark = RGBColor(15, 18, 28)
    accent = RGBColor(104, 141, 255)
    white = RGBColor(245, 247, 252)
    muted = RGBColor(168, 178, 196)

    def paint_bg(slide):
        fill = slide.background.fill
        fill.solid()
        fill.fore_color.rgb = bg_dark

    # Title Slide
    s0 = prs.slides.add_slide(blank)
    paint_bg(s0)
    tb = s0.shapes.add_textbox(Inches(1.0), Inches(2.3), Inches(11.3), Inches(2.6))
    tf = tb.text_frame
    tf.word_wrap = True
    p = tf.paragraphs[0]
    p.text = str(spec.get("title") or "Presentation")
    p.font.size = Pt(44)
    p.font.bold = True
    p.font.color.rgb = white
    if spec.get("subtitle"):
        sp = tf.add_paragraph()
        sp.text = str(spec["subtitle"])
        sp.space_before = Pt(16)
        sp.font.size = Pt(20)
        sp.font.color.rgb = muted

    slides_data = spec.get("slides") or spec.get("sections") or []
    for idx, slide_spec in enumerate(slides_data, start=2):
        slide = prs.slides.add_slide(blank)
        paint_bg(slide)

        # Title bar
        title_box = slide.shapes.add_textbox(Inches(0.8), Inches(0.55), Inches(11.7), Inches(0.9))
        ttf = title_box.text_frame
        ttf.word_wrap = True
        tp = ttf.paragraphs[0]
        tp.text = str(slide_spec.get("title") or slide_spec.get("heading") or f"Slide {idx}")
        tp.font.size = Pt(30)
        tp.font.bold = True
        tp.font.color.rgb = white

        # Content bullets / paragraphs
        bullets = list(slide_spec.get("bullets") or []) + list(slide_spec.get("paragraphs") or [])
        tbl_spec = slide_spec.get("table")
        top_cursor = Inches(1.65)

        if bullets:
            height = Inches(2.4) if tbl_spec else Inches(4.8)
            cb = slide.shapes.add_textbox(Inches(0.9), top_cursor, Inches(11.5), height)
            ctf = cb.text_frame
            ctf.word_wrap = True
            for b_i, b_text in enumerate(bullets[:10]):
                bp = ctf.paragraphs[0] if b_i == 0 else ctf.add_paragraph()
                bp.text = f"•  {b_text}"
                bp.font.size = Pt(18 if not tbl_spec else 15)
                bp.font.color.rgb = white
                bp.space_after = Pt(10)
            top_cursor = Inches(4.1)

        if isinstance(tbl_spec, dict) and tbl_spec.get("headers"):
            headers = [str(h) for h in tbl_spec["headers"]]
            rows = (tbl_spec.get("rows") or [])[:8]
            t_shape = slide.shapes.add_table(
                1 + len(rows), len(headers), Inches(0.9), top_cursor, Inches(11.5), Inches(2.6)
            )
            tbl = t_shape.table
            for c_i, h_text in enumerate(headers):
                cell = tbl.cell(0, c_i)
                cell.text = h_text
                cell.fill.solid()
                cell.fill.fore_color.rgb = accent
                for p_el in cell.text_frame.paragraphs:
                    p_el.font.size = Pt(13)
                    p_el.font.bold = True
                    p_el.font.color.rgb = white
            for r_i, row_vals in enumerate(rows, start=1):
                for c_i in range(len(headers)):
                    cell = tbl.cell(r_i, c_i)
                    cell.text = str(row_vals[c_i]) if c_i < len(row_vals) else ""
                    cell.fill.solid()
                    cell.fill.fore_color.rgb = RGBColor(26, 30, 44) if r_i % 2 else RGBColor(20, 24, 36)
                    for p_el in cell.text_frame.paragraphs:
                        p_el.font.size = Pt(12)
                        p_el.font.color.rgb = white

        if slide_spec.get("notes"):
            slide.notes_slide.notes_text_frame.text = str(slide_spec["notes"])

        # Slide number footer
        foot = slide.shapes.add_textbox(Inches(11.5), Inches(6.9), Inches(1.2), Inches(0.4))
        fp = foot.text_frame.paragraphs[0]
        fp.alignment = PP_ALIGN.RIGHT
        fp.text = str(idx)
        fp.font.size = Pt(11)
        fp.font.color.rgb = muted

    prs.save(str(out_path))


def _generate_xlsx(spec: Dict[str, Any], out_path: Path) -> None:
    import openpyxl
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

    wb = openpyxl.Workbook()
    sheets = spec.get("sheets") or []
    if not sheets:
        # Derive sheets from sections tables or bullets
        derived_rows = []
        for sec in spec.get("sections") or []:
            tbl = sec.get("table")
            if isinstance(tbl, dict) and tbl.get("headers"):
                sheets.append(
                    {
                        "name": str(sec.get("heading") or "Data")[:31],
                        "headers": tbl["headers"],
                        "rows": tbl.get("rows") or [],
                    }
                )
            else:
                for item in (sec.get("bullets") or []) + (sec.get("paragraphs") or []):
                    derived_rows.append([sec.get("heading") or "Note", item])
        if not sheets:
            sheets = [{"name": "Summary", "headers": ["Section", "Content"], "rows": derived_rows or [["Title", spec.get("title", "Report")]]}]

    header_fill = PatternFill(start_color="1E3A8A", end_color="1E3A8A", fill_type="solid")
    stripe_fill = PatternFill(start_color="F3F6FB", end_color="F3F6FB", fill_type="solid")
    header_font = Font(name="Calibri", size=11, bold=True, color="FFFFFF")
    body_font = Font(name="Calibri", size=10.5, color="111827")
    thin = Side(border_style="thin", color="D1D5DB")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    for idx, sh_spec in enumerate(sheets):
        ws = wb.active if idx == 0 else wb.create_sheet()
        safe_title = re.sub(r"[\\/*?:\[\]]+", "_", str(sh_spec.get("name") or f"Sheet{idx + 1}"))[:31]
        ws.title = safe_title or f"Sheet{idx + 1}"

        headers = [str(h) for h in (sh_spec.get("headers") or [])]
        rows = sh_spec.get("rows") or []
        if headers:
            ws.append(headers)
            for c_i in range(1, len(headers) + 1):
                cell = ws.cell(row=1, column=c_i)
                cell.fill = header_fill
                cell.font = header_font
                cell.alignment = Alignment(horizontal="left", vertical="center", wrap_text=True)
                cell.border = border
            ws.freeze_panes = "A2"

        start_row = 2 if headers else 1
        for r_offset, row_vals in enumerate(rows):
            row_idx = start_row + r_offset
            ws.append(list(row_vals))
            for c_i in range(1, max(len(headers), len(row_vals)) + 1):
                cell = ws.cell(row=row_idx, column=c_i)
                cell.font = body_font
                cell.border = border
                cell.alignment = Alignment(vertical="top", wrap_text=True)
                if r_offset % 2 == 1:
                    cell.fill = stripe_fill

        # Auto-fit column widths
        for col in ws.columns:
            col_letter = col[0].column_letter
            max_len = max((len(str(c.value or "")) for c in col), default=10)
            ws.column_dimensions[col_letter].width = min(56, max(12, max_len + 4))

    wb.save(str(out_path))


def _generate_markdown(spec: Dict[str, Any], out_path: Path) -> None:
    if spec.get("content"):
        out_path.write_text(str(spec["content"]), encoding="utf-8")
        return
    lines = [f"# {spec.get('title') or 'Document'}", ""]
    if spec.get("subtitle"):
        lines.extend([f"*{spec['subtitle']}*", ""])
    for sec in spec.get("sections") or []:
        if sec.get("heading"):
            lines.extend([f"## {sec['heading']}", ""])
        for p in sec.get("paragraphs") or []:
            lines.extend([str(p), ""])
        for b in sec.get("bullets") or []:
            lines.append(f"- {b}")
        if sec.get("bullets"):
            lines.append("")
        tbl = sec.get("table")
        if isinstance(tbl, dict) and tbl.get("headers"):
            headers = [str(h) for h in tbl["headers"]]
            lines.append("| " + " | ".join(headers) + " |")
            lines.append("| " + " | ".join(["---"] * len(headers)) + " |")
            for row in tbl.get("rows") or []:
                lines.append("| " + " | ".join(str(row[i]) if i < len(row) else "" for i in range(len(headers))) + " |")
            lines.append("")
    out_path.write_text("\n".join(lines).strip() + "\n", encoding="utf-8")


def _generate_txt(spec: Dict[str, Any], out_path: Path) -> None:
    if spec.get("content"):
        out_path.write_text(str(spec["content"]), encoding="utf-8")
        return
    lines = [str(spec.get("title") or "Document").upper(), "=" * 48, ""]
    if spec.get("subtitle"):
        lines.extend([str(spec["subtitle"]), ""])
    for sec in spec.get("sections") or []:
        if sec.get("heading"):
            lines.extend([str(sec["heading"]), "-" * min(48, len(str(sec["heading"]))), ""])
        for p in sec.get("paragraphs") or []:
            lines.extend([str(p), ""])
        for b in sec.get("bullets") or []:
            lines.append(f"  * {b}")
        if sec.get("bullets"):
            lines.append("")
    out_path.write_text("\n".join(lines).strip() + "\n", encoding="utf-8")


def generate_document_file(
    spec: Dict[str, Any],
    output_dir: Path,
) -> Tuple[str, str, str, int]:
    """
    Generates a file in `output_dir` and returns `(file_id, clean_filename, format, size_bytes)`.
    """
    fmt = str(spec.get("format") or "docx").lower().lstrip(".")
    if fmt not in SUPPORTED_OUTPUT_FORMATS:
        raise ValueError(f"Unsupported export format '{fmt}'. Choose from: {', '.join(sorted(SUPPORTED_OUTPUT_FORMATS))}")

    output_dir.mkdir(parents=True, exist_ok=True)
    file_id = str(uuid.uuid4())
    clean_name = sanitize_output_filename(spec.get("filename") or spec.get("title") or "document", fmt)
    out_path = output_dir / f"{file_id}.{fmt}"

    # Normalize markdown-only specs into structured sections when needed
    normalized = dict(spec)
    if not normalized.get("sections") and not normalized.get("slides") and not normalized.get("sheets") and normalized.get("markdown"):
        normalized.update(_markdown_to_sections(normalized.get("title") or "Document", str(normalized["markdown"])))

    if fmt == "docx":
        _generate_docx(normalized, out_path)
    elif fmt == "pdf":
        _generate_pdf(normalized, out_path)
    elif fmt == "pptx":
        _generate_pptx(normalized, out_path)
    elif fmt == "xlsx":
        _generate_xlsx(normalized, out_path)
    elif fmt == "md":
        _generate_markdown(normalized, out_path)
    elif fmt == "txt":
        _generate_txt(normalized, out_path)

    return file_id, clean_name, fmt, out_path.stat().st_size
