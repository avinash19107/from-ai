"""
Universal Document Processing, OCR, Vision Encoding, Chunking, and Retrieval Engine for FROM.
Supports PDF (text + scanned OCR), DOCX/DOC, PPTX/PPT, XLSX/XLS, CSV, JSON, XML, HTML,
programming languages, plain text/markdown, and images (Vision base64 + Tesseract OCR).
"""

import base64
import csv
import io
import json
import mimetypes
import os
import re
import shutil
import tempfile
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024  # 25 MB per file
MAX_PDF_PAGES = 200
MAX_IMAGE_PIXELS = 40_000_000
MAX_CHUNK_CHARS = 3200
CHUNK_OVERLAP_CHARS = 240

IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".webp"}
DOCUMENT_EXTENSIONS = {".pdf", ".docx", ".doc", ".pptx", ".ppt", ".xlsx", ".xls"}
TEXT_EXTENSIONS = {".txt", ".md", ".csv", ".json", ".xml", ".html", ".htm", ".log", ".yaml", ".yml", ".ini", ".conf"}
CODE_EXTENSIONS = {
    ".py", ".c", ".cpp", ".cc", ".cxx", ".h", ".hpp",
    ".java", ".js", ".jsx", ".ts", ".tsx", ".css", ".sql", ".sh", ".ps1", ".bat",
}
ALLOWED_EXTENSIONS = IMAGE_EXTENSIONS | DOCUMENT_EXTENSIONS | TEXT_EXTENSIONS | CODE_EXTENSIONS

ALLOWED_MIME_PREFIXES = (
    "text/",
    "image/",
    "application/pdf",
    "application/json",
    "application/xml",
    "application/vnd.openxmlformats-officedocument",
    "application/vnd.ms-excel",
    "application/vnd.ms-powerpoint",
    "application/msword",
    "application/octet-stream",
    "application/javascript",
    "application/x-javascript",
    "application/x-sh",
    "application/x-python",
    "application/csv",
)

STOPWORDS = {
    "the", "and", "for", "that", "this", "with", "from", "have", "what", "when", "where",
    "your", "about", "into", "just", "like", "make", "need", "some", "them", "then", "they",
    "will", "would", "could", "should", "there", "their", "been", "were", "here", "please",
    "help", "want", "does", "file", "document", "uploaded", "show", "give", "tell", "explain",
}


@dataclass
class ExtractedSection:
    location: str  # e.g., "Page 1", "Slide 3", "Sheet: Revenue", "Lines 1-80"
    content: str


@dataclass
class ProcessedDocument:
    filename: str
    extension: str
    mime_type: str
    size_bytes: int
    file_kind: str  # pdf | word | powerpoint | excel | image | code | text
    summary_label: str  # e.g., "12 pages", "5 slides", "3 sheets", "Image · OCR"
    metadata: Dict[str, Any] = field(default_factory=dict)
    sections: List[ExtractedSection] = field(default_factory=list)
    full_text: str = ""
    image_b64: str = ""
    ocr_used: bool = False
    warnings: List[str] = field(default_factory=list)


def sanitize_filename(raw_name: str) -> str:
    base = Path(raw_name or "upload").name
    # Strip path traversal or control chars
    base = base.replace("\x00", "").strip()
    stem = re.sub(r"[^A-Za-z0-9._ -]+", "_", Path(base).stem).strip(" ._") or "file"
    ext = Path(base).suffix.lower()
    return f"{stem[:96]}{ext}"


def validate_upload(filename: str, content_type: Optional[str], size_bytes: int) -> Tuple[str, str, str]:
    clean_name = sanitize_filename(filename)
    ext = Path(clean_name).suffix.lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise ValueError(
            f"Unsupported file type '{ext or 'unknown'}'. "
            "Supported: PDF, Word, PowerPoint, Excel, CSV, JSON, XML, HTML, TXT/MD, code files, and images."
        )
    if size_bytes <= 0:
        raise ValueError(f"'{clean_name}' is empty.")
    if size_bytes > MAX_FILE_SIZE_BYTES:
        mb = MAX_FILE_SIZE_BYTES // (1024 * 1024)
        raise ValueError(f"'{clean_name}' exceeds the {mb} MB file size limit.")

    guessed_mime = content_type or mimetypes.guess_type(clean_name)[0] or "application/octet-stream"
    mime_lower = guessed_mime.split(";")[0].strip().lower()
    if mime_lower and not any(mime_lower.startswith(p) for p in ALLOWED_MIME_PREFIXES):
        # Allow if extension is explicitly on our strict allowlist (browsers often misreport .py/.ts/.md)
        if ext not in (CODE_EXTENSIONS | TEXT_EXTENSIONS):
            raise ValueError(f"Disallowed MIME type '{mime_lower}' for '{clean_name}'.")

    return clean_name, ext, mime_lower


def estimate_tokens(text: str) -> int:
    if not text:
        return 0
    return max(1, int(len(text) / 3.8) + 1)


def _tesseract_available() -> bool:
    try:
        import pytesseract

        if shutil.which("tesseract"):
            return True
        # Common Windows install paths
        for candidate in (
            r"C:\Program Files\Tesseract-OCR\tesseract.exe",
            r"C:\Program Files (x86)\Tesseract-OCR\tesseract.exe",
        ):
            if os.path.isfile(candidate):
                pytesseract.pytesseract.tesseract_cmd = candidate
                return True
    except Exception:
        pass
    return False


def _ocr_pil_image(img) -> Tuple[str, Optional[str]]:
    if not _tesseract_available():
        return "", "Tesseract OCR binary not installed on this PC (install Tesseract-OCR for scanned OCR)."
    try:
        import pytesseract

        text = pytesseract.image_to_string(img) or ""
        return text.strip(), None
    except Exception as exc:
        return "", f"OCR failed: {exc}"


def _format_markdown_table(rows: List[List[Any]], max_rows: int = 250) -> str:
    clean_rows = []
    for row in rows[:max_rows]:
        cells = [str(c if c is not None else "").replace("\n", " ").replace("|", "\\|").strip() for c in row]
        if any(cells):
            clean_rows.append(cells)
    if not clean_rows:
        return ""
    col_count = max(len(r) for r in clean_rows)
    padded = [r + [""] * (col_count - len(r)) for r in clean_rows]
    header = "| " + " | ".join(padded[0]) + " |"
    sep = "| " + " | ".join(["---"] * col_count) + " |"
    body = ["| " + " | ".join(r) + " |" for r in padded[1:]]
    extra = f"\n_(Showing first {max_rows} of {len(rows)} rows)_" if len(rows) > max_rows else ""
    return "\n".join([header, sep, *body]) + extra


def _extract_pdf(file_path: Path) -> Tuple[List[ExtractedSection], Dict[str, Any], str, bool, List[str]]:
    import fitz  # PyMuPDF

    warnings: List[str] = []
    ocr_used = False
    sections: List[ExtractedSection] = []
    try:
        doc = fitz.open(str(file_path))
    except Exception as exc:
        raise ValueError(f"Could not open PDF (file may be corrupted): {exc}") from exc

    try:
        if doc.is_encrypted:
            raise ValueError("This PDF is password-protected. Please remove the password and re-upload.")

        meta = {k: v for k, v in (doc.metadata or {}).items() if v}
        raw_page_count = len(doc)
        page_count = min(raw_page_count, MAX_PDF_PAGES)
        if raw_page_count > MAX_PDF_PAGES:
            warnings.append(f"PDF truncated to first {MAX_PDF_PAGES} of {raw_page_count} pages for memory safety.")
        meta["pages"] = raw_page_count

        ocr_pages = 0
        for idx in range(page_count):
            page = doc[idx]
            page_num = idx + 1
            parts: List[str] = []

            text = (page.get_text("text") or "").strip()

            # Extract structured tables when PyMuPDF finds them
            try:
                tables = page.find_tables()
                if tables and tables.tables:
                    for t_idx, tbl in enumerate(tables.tables, start=1):
                        extracted = tbl.extract()
                        md_tbl = _format_markdown_table(extracted)
                        if md_tbl:
                            parts.append(f"**Table {t_idx}:**\n{md_tbl}")
            except Exception:
                pass

            # Scanned page fallback -> render and run OCR
            if len(text) < 25:
                from PIL import Image

                pix = page.get_pixmap(dpi=200)
                img = Image.open(io.BytesIO(pix.tobytes("png")))
                ocr_text, ocr_warn = _ocr_pil_image(img)
                if ocr_text:
                    text = ocr_text
                    ocr_used = True
                    ocr_pages += 1
                elif ocr_warn and ocr_warn not in warnings:
                    warnings.append(ocr_warn)

            if text:
                parts.insert(0, text)

            page_body = "\n\n".join(parts).strip()
            if page_body:
                sections.append(ExtractedSection(location=f"Page {page_num}", content=page_body))

        label = f"{page_count} page{'s' if page_count != 1 else ''}"
        if ocr_used:
            label += f" · OCR ({ocr_pages}p)"
        if not sections:
            warnings.append("No extractable text found in PDF.")
        return sections, meta, label, ocr_used, warnings
    finally:
        doc.close()


def _extract_docx(file_path: Path) -> Tuple[List[ExtractedSection], Dict[str, Any], str, List[str]]:
    import docx
    from docx.oxml.table import CT_Tbl
    from docx.oxml.text.paragraph import CT_P
    from docx.table import Table
    from docx.text.paragraph import Paragraph

    warnings: List[str] = []
    try:
        doc = docx.Document(str(file_path))
    except Exception as exc:
        msg = str(exc).lower()
        if "encrypted" in msg or "password" in msg or "ole2" in msg:
            raise ValueError("This Word document appears to be password-protected or encrypted.") from exc
        raise ValueError(f"Could not read DOCX file: {exc}") from exc

    meta: Dict[str, Any] = {}
    props = doc.core_properties
    for field_name in ("title", "author", "subject", "keywords"):
        val = getattr(props, field_name, None)
        if val:
            meta[field_name] = str(val)

    sections: List[ExtractedSection] = []
    current_heading = "Document"
    current_lines: List[str] = []
    table_count = 0

    def flush():
        nonlocal current_lines
        body = "\n".join(current_lines).strip()
        if body:
            sections.append(ExtractedSection(location=current_heading, content=body))
        current_lines = []

    def _cell_full_text(cell) -> str:
        """Extracts all paragraphs, nested tables, and text boxes inside a table cell."""
        parts: List[str] = []
        for p in cell.paragraphs:
            t = p.text.strip()
            if t:
                parts.append(t)
        for nested in cell.tables:
            nested_rows = []
            for nrow in nested.rows:
                vals = [c.text.strip() for c in nrow.cells]
                if any(vals):
                    nested_rows.append(" | ".join(vals))
            if nested_rows:
                parts.append("; ".join(nested_rows))
        return " ".join(parts).strip()

    def _extract_textbox_lines(elem) -> List[str]:
        """Extracts text from Word drawing/shape text boxes (<w:txbxContent>)."""
        found: List[str] = []
        for txbx in elem.iter():
            if txbx.tag.endswith("}txbxContent"):
                texts = [t.text for t in txbx.iter() if t.tag.endswith("}t") and t.text]
                joined = "".join(texts).strip()
                if joined:
                    found.append(joined)
        return found

    def _walk_container(container) -> None:
        nonlocal current_heading, table_count
        for child in container.iterchildren():
            tag = child.tag.split("}")[-1] if "}" in child.tag else child.tag
            if isinstance(child, CT_P):
                p = Paragraph(child, doc)
                text = p.text.strip()
                if text:
                    style_name = (p.style.name if p.style else "") or ""
                    if style_name.lower().startswith("heading"):
                        flush()
                        level_match = re.search(r"(\d+)", style_name)
                        hashes = "#" * min(4, int(level_match.group(1))) if level_match else "##"
                        current_heading = text[:80]
                        current_lines.append(f"{hashes} {text}")
                    elif "list" in style_name.lower():
                        current_lines.append(f"- {text}")
                    else:
                        current_lines.append(text)
                for tb_line in _extract_textbox_lines(child):
                    if tb_line and tb_line != text:
                        current_lines.append(tb_line)
            elif isinstance(child, CT_Tbl):
                tbl = Table(child, doc)
                table_count += 1
                rows: List[List[str]] = []
                for row in tbl.rows:
                    # Deduplicate horizontally merged cells pointing to the same <w:tc> element
                    seen_tc = set()
                    row_vals: List[str] = []
                    for cell in row.cells:
                        tc_id = id(cell._tc)
                        if tc_id in seen_tc:
                            continue
                        seen_tc.add(tc_id)
                        row_vals.append(_cell_full_text(cell))
                    if any(row_vals):
                        rows.append(row_vals)
                md = _format_markdown_table(rows)
                if md:
                    current_lines.append(f"\n**Table {table_count}:**\n{md}\n")
            elif tag == "sdt":
                # Word Content Controls (<w:sdt><w:sdtContent>...) often wrap headings or tables!
                for sub in child.iterchildren():
                    if sub.tag.endswith("}sdtContent"):
                        _walk_container(sub)

    _walk_container(doc.element.body)
    flush()
    meta["sections"] = len(sections)
    meta["tables"] = table_count
    label = f"Word · {len(sections)} section{'s' if len(sections) != 1 else ''}"
    if table_count:
        label += f", {table_count} table{'s' if table_count != 1 else ''}"
    return sections, meta, label, warnings


def _extract_legacy_binary_strings(file_path: Path, kind_label: str) -> Tuple[List[ExtractedSection], Dict[str, Any], str, List[str]]:
    """Best-effort safe text extraction for legacy binary .doc / .ppt files without executing anything."""
    raw = file_path.read_bytes()
    # Extract UTF-16LE readable runs + ASCII runs
    utf16_chunks = re.findall(rb"(?:[\x20-\x7e]\x00){6,}", raw)
    decoded = [c.decode("utf-16le", errors="ignore").strip() for c in utf16_chunks]
    if not decoded:
        ascii_chunks = re.findall(rb"[\x20-\x7e]{8,}", raw)
        decoded = [c.decode("ascii", errors="ignore").strip() for c in ascii_chunks]
    # Filter noisy binary artifacts
    cleaned = [line for line in decoded if len(re.findall(r"[A-Za-z0-9]", line)) >= 5]
    text = "\n".join(cleaned[:1200]).strip()
    warnings = [
        f"Legacy {kind_label} binary format detected — extracted best-effort text. "
        f"For full formatting and tables, save as .{kind_label.lower()}x."
    ]
    if not text:
        raise ValueError(
            f"Could not extract text from legacy {kind_label} file (it may be encrypted or empty). "
            f"Please re-save it as .{kind_label.lower()}x and upload again."
        )
    return [ExtractedSection(location=f"{kind_label} Content", content=text)], {}, f"{kind_label} (legacy)", warnings


def _extract_pptx(file_path: Path) -> Tuple[List[ExtractedSection], Dict[str, Any], str, List[str]]:
    from pptx import Presentation

    warnings: List[str] = []
    try:
        prs = Presentation(str(file_path))
    except Exception as exc:
        raise ValueError(f"Could not read PPTX file (it may be corrupted or encrypted): {exc}") from exc

    meta: Dict[str, Any] = {"slides": len(prs.slides)}
    props = prs.core_properties
    for field_name in ("title", "author", "subject"):
        val = getattr(props, field_name, None)
        if val:
            meta[field_name] = str(val)

    sections: List[ExtractedSection] = []
    for idx, slide in enumerate(prs.slides, start=1):
        lines: List[str] = []
        title_text = ""
        if slide.shapes.title and slide.shapes.title.text:
            title_text = slide.shapes.title.text.strip()
            lines.append(f"## Slide {idx}: {title_text}")

        for shape in slide.shapes:
            if shape == slide.shapes.title:
                continue
            if shape.has_text_frame:
                for para in shape.text_frame.paragraphs:
                    t = para.text.strip()
                    if not t:
                        continue
                    indent = "  " * min(3, para.level or 0)
                    lines.append(f"{indent}- {t}")
            if shape.has_table:
                rows = [[cell.text.strip() for cell in row.cells] for row in shape.table.rows]
                md = _format_markdown_table(rows)
                if md:
                    lines.append(f"\n**Table:**\n{md}\n")

        if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
            notes = slide.notes_slide.notes_text_frame.text.strip()
            if notes:
                lines.append(f"\n**Speaker Notes:** {notes}")

        body = "\n".join(lines).strip()
        if body:
            loc = f"Slide {idx}" + (f" ({title_text[:40]})" if title_text else "")
            sections.append(ExtractedSection(location=loc, content=body))

    label = f"{len(prs.slides)} slide{'s' if len(prs.slides) != 1 else ''}"
    return sections, meta, label, warnings


def _extract_xlsx(file_path: Path) -> Tuple[List[ExtractedSection], Dict[str, Any], str, List[str]]:
    import openpyxl

    warnings: List[str] = []
    try:
        wb = openpyxl.load_workbook(str(file_path), data_only=True, read_only=True)
    except Exception as exc:
        msg = str(exc).lower()
        if "encrypted" in msg or "password" in msg:
            raise ValueError("This Excel workbook is password-protected.") from exc
        raise ValueError(f"Could not read XLSX file: {exc}") from exc

    try:
        sections: List[ExtractedSection] = []
        sheet_names = list(wb.sheetnames)
        for name in sheet_names:
            ws = wb[name]
            rows = []
            for row in ws.iter_rows(values_only=True):
                if any(v is not None and str(v).strip() != "" for v in row):
                    rows.append(list(row))
                if len(rows) >= 400:
                    warnings.append(f"Sheet '{name}' truncated to first 400 non-empty rows.")
                    break
            if rows:
                md = _format_markdown_table(rows, max_rows=300)
                sections.append(
                    ExtractedSection(location=f"Sheet: {name}", content=f"### Sheet: {name}\n\n{md}")
                )
        meta = {"sheets": sheet_names, "sheet_count": len(sheet_names)}
        label = f"Excel · {len(sheet_names)} sheet{'s' if len(sheet_names) != 1 else ''}"
        return sections, meta, label, warnings
    finally:
        wb.close()


def _extract_xls(file_path: Path) -> Tuple[List[ExtractedSection], Dict[str, Any], str, List[str]]:
    import xlrd

    warnings: List[str] = []
    try:
        wb = xlrd.open_workbook(str(file_path))
    except Exception as exc:
        if "encrypted" in str(exc).lower() or "password" in str(exc).lower():
            raise ValueError("This XLS workbook is password-protected.") from exc
        raise ValueError(f"Could not read XLS file: {exc}") from exc

    sections: List[ExtractedSection] = []
    names = wb.sheet_names()
    for name in names:
        sh = wb.sheet_by_name(name)
        rows = []
        for r in range(min(sh.nrows, 300)):
            vals = [sh.cell_value(r, c) for c in range(sh.ncols)]
            if any(str(v).strip() != "" for v in vals):
                rows.append(vals)
        if rows:
            md = _format_markdown_table(rows, max_rows=300)
            sections.append(
                ExtractedSection(location=f"Sheet: {name}", content=f"### Sheet: {name}\n\n{md}")
            )
    meta = {"sheets": names, "sheet_count": len(names)}
    label = f"Excel · {len(names)} sheet{'s' if len(names) != 1 else ''}"
    return sections, meta, label, warnings


def ocr_base64_image(b64_data: str) -> str:
    """Runs fast on-demand OCR on an already-resized base64 image (used only when chatting with non-vision models)."""
    try:
        from PIL import Image

        raw = base64.b64decode(b64_data)
        with Image.open(io.BytesIO(raw)) as img:
            gray = img.convert("L")
            gray.thumbnail((1024, 1024))
            text, _ = _ocr_pil_image(gray)
            return text or ""
    except Exception:
        return ""


def _extract_image(file_path: Path) -> Tuple[List[ExtractedSection], Dict[str, Any], str, str, bool, List[str]]:
    from PIL import Image

    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    warnings: List[str] = []
    try:
        with Image.open(str(file_path)) as img:
            width, height = img.size
            fmt = img.format or file_path.suffix.lstrip(".").upper()
            rgb = img.convert("RGB")

            # Prepare vision-friendly resized JPEG base64 (max 1280px edge) — fast single pass, no slow CPU OCR blocking upload
            rgb.thumbnail((1280, 1280))
            buf = io.BytesIO()
            rgb.save(buf, format="JPEG", quality=84)
            b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    except Exception as exc:
        raise ValueError(f"Invalid or corrupted image file: {exc}") from exc

    sections = [
        ExtractedSection(
            location="Image",
            content=f"[Uploaded image: {file_path.name} ({width}×{height} {fmt}). Available for vision analysis.]",
        )
    ]
    meta = {"width": width, "height": height, "format": fmt}
    label = f"Image {width}×{height}"
    return sections, meta, label, b64, False, warnings


def _extract_text_like(file_path: Path, ext: str) -> Tuple[List[ExtractedSection], Dict[str, Any], str, List[str]]:
    warnings: List[str] = []
    raw_bytes = file_path.read_bytes()
    text = None
    for enc in ("utf-8-sig", "utf-8", "cp1252", "latin-1"):
        try:
            text = raw_bytes.decode(enc)
            break
        except UnicodeDecodeError:
            continue
    if text is None:
        text = raw_bytes.decode("utf-8", errors="replace")

    if ext == ".csv":
        reader = csv.reader(io.StringIO(text))
        rows = [r for r in reader if any(c.strip() for c in r)]
        md = _format_markdown_table(rows, max_rows=300)
        return (
            [ExtractedSection(location="CSV Table", content=md or text)],
            {"rows": len(rows)},
            f"CSV · {len(rows)} rows",
            warnings,
        )

    if ext == ".json":
        try:
            parsed = json.loads(text)
            pretty = json.dumps(parsed, indent=2, ensure_ascii=False)
            return (
                [ExtractedSection(location="JSON", content=f"```json\n{pretty}\n```")],
                {"valid_json": True},
                "JSON",
                warnings,
            )
        except json.JSONDecodeError as exc:
            warnings.append(f"JSON parse warning: {exc}")
            return [ExtractedSection(location="JSON (raw)", content=f"```json\n{text}\n```")], {}, "JSON", warnings

    if ext in (".html", ".htm"):
        from bs4 import BeautifulSoup

        soup = BeautifulSoup(text, "html.parser")
        for tag in soup(["script", "style", "noscript"]):
            tag.decompose()
        title = soup.title.string.strip() if soup.title and soup.title.string else ""
        extracted = soup.get_text("\n", strip=True)
        meta = {"title": title} if title else {}
        return (
            [ExtractedSection(location=title or "HTML Document", content=extracted)],
            meta,
            "HTML",
            warnings,
        )

    if ext == ".xml":
        if re.search(r"<!\s*(?:DOCTYPE|ENTITY)\b", text, re.IGNORECASE):
            raise ValueError("XML files containing DOCTYPE or ENTITY declarations are rejected for security.")
        try:
            root = ET.fromstring(text)
            lines = []
            for elem in root.iter():
                t = (elem.text or "").strip()
                tag = elem.tag.split("}")[-1]
                if t:
                    lines.append(f"{tag}: {t}")
            structured = "\n".join(lines) or text
            return [ExtractedSection(location="XML Document", content=structured)], {"root": root.tag}, "XML", warnings
        except Exception as exc:
            warnings.append(f"XML parse warning: {exc}")
            return [ExtractedSection(location="XML (raw)", content=f"```xml\n{text}\n```")], {}, "XML", warnings

    lines = text.splitlines()
    line_count = len(lines)
    if ext in CODE_EXTENSIONS:
        lang = ext.lstrip(".")
        # Split long code files into line-numbered sections
        sections = []
        step = 180
        for start in range(0, max(1, line_count), step):
            block = "\n".join(lines[start : start + step])
            end = min(line_count, start + step)
            sections.append(
                ExtractedSection(
                    location=f"Lines {start + 1}-{end}",
                    content=f"```{lang}\n{block}\n```",
                )
            )
        return sections, {"lines": line_count, "language": lang}, f"{lang.upper()} · {line_count} lines", warnings

    return (
        [ExtractedSection(location="Text", content=text)],
        {"lines": line_count},
        f"{ext.lstrip('.').upper()} · {line_count} lines",
        warnings,
    )


def process_uploaded_bytes(filename: str, content_type: Optional[str], data: bytes) -> ProcessedDocument:
    """Safely writes bytes to an isolated temp file, extracts structured content, and cleans up temp file."""
    clean_name, ext, mime = validate_upload(filename, content_type, len(data))

    tmp_dir = Path(tempfile.mkdtemp(prefix="from_upload_"))
    tmp_path = tmp_dir / f"payload{ext}"
    try:
        tmp_path.write_bytes(data)

        image_b64 = ""
        ocr_used = False
        warnings: List[str] = []

        if ext == ".pdf":
            file_kind = "pdf"
            sections, meta, label, ocr_used, warnings = _extract_pdf(tmp_path)
        elif ext == ".docx":
            file_kind = "word"
            sections, meta, label, warnings = _extract_docx(tmp_path)
        elif ext == ".doc":
            file_kind = "word"
            sections, meta, label, warnings = _extract_legacy_binary_strings(tmp_path, "DOC")
        elif ext == ".pptx":
            file_kind = "powerpoint"
            sections, meta, label, warnings = _extract_pptx(tmp_path)
        elif ext == ".ppt":
            file_kind = "powerpoint"
            sections, meta, label, warnings = _extract_legacy_binary_strings(tmp_path, "PPT")
        elif ext == ".xlsx":
            file_kind = "excel"
            sections, meta, label, warnings = _extract_xlsx(tmp_path)
        elif ext == ".xls":
            file_kind = "excel"
            sections, meta, label, warnings = _extract_xls(tmp_path)
        elif ext in IMAGE_EXTENSIONS:
            file_kind = "image"
            sections, meta, label, image_b64, ocr_used, warnings = _extract_image(tmp_path)
        elif ext in CODE_EXTENSIONS:
            file_kind = "code"
            sections, meta, label, warnings = _extract_text_like(tmp_path, ext)
        else:
            file_kind = "text"
            sections, meta, label, warnings = _extract_text_like(tmp_path, ext)

        full_text = "\n\n".join(f"[{s.location}]\n{s.content}" for s in sections).strip()
        return ProcessedDocument(
            filename=clean_name,
            extension=ext,
            mime_type=mime,
            size_bytes=len(data),
            file_kind=file_kind,
            summary_label=label,
            metadata=meta,
            sections=sections,
            full_text=full_text,
            image_b64=image_b64,
            ocr_used=ocr_used,
            warnings=warnings,
        )
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def chunk_sections(sections: List[ExtractedSection]) -> List[Dict[str, Any]]:
    """Splits extracted sections into bounded retrieval chunks while preserving page/slide/sheet labels."""
    chunks: List[Dict[str, Any]] = []
    idx = 0
    for sec in sections:
        text = sec.content.strip()
        if not text:
            continue
        if len(text) <= MAX_CHUNK_CHARS:
            chunks.append(
                {
                    "chunk_index": idx,
                    "location": sec.location,
                    "content": text,
                    "tokens": estimate_tokens(text),
                }
            )
            idx += 1
            continue

        start = 0
        part = 1
        while start < len(text):
            end = min(len(text), start + MAX_CHUNK_CHARS)
            if end < len(text):
                split_at = text.rfind("\n", start + MAX_CHUNK_CHARS // 2, end)
                if split_at > start:
                    end = split_at
            piece = text[start:end].strip()
            if piece:
                chunks.append(
                    {
                        "chunk_index": idx,
                        "location": f"{sec.location} (part {part})",
                        "content": piece,
                        "tokens": estimate_tokens(piece),
                    }
                )
                idx += 1
                part += 1
            if end >= len(text):
                break
            start = max(end - CHUNK_OVERLAP_CHARS, start + 1)

    return chunks


def _query_tokens(query: str) -> set[str]:
    words = re.findall(r"[a-zA-Z0-9_.-]{2,}", query.lower())
    return {w for w in words if w not in STOPWORDS}


def _explicit_locations(query: str) -> set[str]:
    """Detects explicit references like 'page 3', 'slide 5', 'sheet sales' in the user's prompt."""
    refs: set[str] = set()
    for m in re.finditer(r"\b(page|slide|sheet|table|section)\s*#?\s*([a-zA-Z0-9_-]+)\b", query, re.IGNORECASE):
        refs.add(f"{m.group(1).lower()} {m.group(2).lower()}")
        refs.add(m.group(2).lower())
    return refs


def select_document_context(
    docs: List[Dict[str, Any]],
    chunks_by_doc: Dict[str, List[Dict[str, Any]]],
    query: str,
    token_budget: int,
    query_embedding: Optional[List[float]] = None,
) -> Tuple[str, List[str]]:
    """
    Builds a structured context block from all uploaded conversation documents within `token_budget`.
    - Small total docs: includes everything cleanly.
    - Large docs: Hybrid Semantic Vector RAG (cosine similarity) + explicit page/slide/sheet hits + keywords.
    Also returns list of base64 images for vision-capable models.
    """
    if not docs:
        return "", []

    images_b64: List[str] = []
    for d in docs:
        if d.get("image_b64"):
            images_b64.append(d["image_b64"])

    total_chunk_tokens = sum(
        c["tokens"] for doc_id in chunks_by_doc for c in chunks_by_doc[doc_id]
    )

    header_lines = ["[Uploaded Conversation Files]"]
    for d in docs:
        header_lines.append(f"- `{d['filename']}` ({d['summary_label']}, {d['size_bytes']:,} bytes)")

    # Fast path: everything fits comfortably inside budget
    if total_chunk_tokens <= token_budget:
        blocks = ["\n".join(header_lines)]
        for d in docs:
            d_chunks = chunks_by_doc.get(d["id"], [])
            if not d_chunks:
                continue
            body = "\n\n".join(f"### {d['filename']} — {c['location']}\n{c['content']}" for c in d_chunks)
            blocks.append(body)
        return "\n\n".join(blocks), images_b64

    # Smart retrieval path for large documents
    q_toks = _query_tokens(query)
    loc_refs = _explicit_locations(query)
    is_summary_request = bool(re.search(r"\b(summar|overview|outline|all|compare|entire|whole)\b", query, re.I))

    scored: List[Tuple[float, Dict[str, Any], Dict[str, Any]]] = []
    for d in docs:
        d_chunks = chunks_by_doc.get(d["id"], [])
        total_c = max(1, len(d_chunks))
        for c in d_chunks:
            loc_lower = c["location"].lower()
            score = 0.0
            # Semantic vector similarity boost when Ollama embeddings are available
            c_emb = c.get("embedding_vec")
            if query_embedding and c_emb and len(query_embedding) == len(c_emb):
                dot = sum(x * y for x, y in zip(query_embedding, c_emb))
                na = sum(x * x for x in query_embedding) ** 0.5
                nb = sum(y * y for y in c_emb) ** 0.5
                if na > 1e-12 and nb > 1e-12:
                    score += max(0.0, dot / (na * nb)) * 18.0
            # Huge boost for explicit Page / Slide / Sheet references
            for ref in loc_refs:
                if ref in loc_lower:
                    score += 25.0
            # Filename match boost
            if d["filename"].lower() in query.lower():
                score += 6.0
            # Keyword overlap
            if q_toks:
                c_toks = _query_tokens(c["content"] + " " + c["location"])
                overlap = len(q_toks & c_toks)
                score += overlap * 2.5
            # For broad summaries, sample evenly across beginning, middle, end
            if is_summary_request:
                if c["chunk_index"] == 0 or c["chunk_index"] == total_c - 1:
                    score += 5.0
                elif c["chunk_index"] % max(1, total_c // 6) == 0:
                    score += 2.5
            elif c["chunk_index"] == 0:
                score += 1.5  # Always bias slightly toward opening context/metadata

            scored.append((score, d, c))

    scored.sort(key=lambda item: (item[0], -item[2]["chunk_index"]), reverse=True)

    picked: List[Tuple[Dict[str, Any], Dict[str, Any]]] = []
    used_tokens = estimate_tokens("\n".join(header_lines)) + 120
    for _, d, c in scored:
        if used_tokens + c["tokens"] > token_budget and picked:
            continue
        picked.append((d, c))
        used_tokens += c["tokens"]
        if used_tokens >= token_budget:
            break

    # Re-sort picked chunks by document order & chunk index so structure reads naturally
    doc_order = {d["id"]: i for i, d in enumerate(docs)}
    picked.sort(key=lambda pair: (doc_order.get(pair[0]["id"], 0), pair[1]["chunk_index"]))

    blocks = [
        "\n".join(header_lines)
        + "\n_(Large document mode: showing the most relevant pages/slides/sheets for this question. "
        "Ask about any specific page, slide, or sheet number to inspect it directly.)_"
    ]
    for d, c in picked:
        blocks.append(f"### {d['filename']} — {c['location']}\n{c['content']}")

    return "\n\n".join(blocks), images_b64
