"""
Universal Document, Chart & Diagram Generation Engine for FROM AI.

Generates validated, rule-enforced PDF, DOCX, PPTX, XLSX, CSV, HTML, JSON, MD,
TXT, and SVG (Charts & Diagrams) artifacts from structured JSON or Markdown.
Operates 100% independently of which LLM produced the spec.
"""

from __future__ import annotations

import csv
import html as html_lib
import io
import json
import math
import re
import tempfile
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from doc_rules_engine import (
    DocumentRuleProfile,
    apply_rules_and_repair_spec,
    detect_requested_formats,
    validate_generated_file,
)

SUPPORTED_OUTPUT_FORMATS = {"pptx", "docx", "pdf", "xlsx", "csv", "md", "txt", "html", "json", "svg"}

DOC_BLOCK_PATTERN = re.compile(r"```(?:from-doc|json)?\s*(\{.*?\})\s*```", re.DOTALL | re.IGNORECASE)
CHART_BLOCK_PATTERN = re.compile(r"```from-chart\s*(\{.*?\})\s*```", re.DOTALL | re.IGNORECASE)
DIAGRAM_BLOCK_PATTERN = re.compile(r"```from-diagram\s*(\{.*?\})\s*```", re.DOTALL | re.IGNORECASE)


def detect_requested_output_format(user_text: str) -> Optional[str]:
    """Backwards-compatible helper returning the primary requested format (if any)."""
    fmts = detect_requested_formats(user_text)
    return fmts[0] if fmts else None


def sanitize_output_filename(raw_name: str, fmt: str) -> str:
    ext = f".{fmt.lower().lstrip('.')}"
    base = Path(raw_name or "generated_document").stem
    clean = re.sub(r"[^A-Za-z0-9._ -]+", "_", base).strip(" ._") or "document"
    return f"{clean[:80]}{ext}"


def _parse_json_blocks(pattern: re.Pattern, text: str) -> List[Dict[str, Any]]:
    specs: List[Dict[str, Any]] = []
    for match in pattern.finditer(text or ""):
        raw_json = match.group(1).strip()
        cleaned = re.sub(r",\s*([}\]])", r"\1", raw_json)
        try:
            parsed = json.loads(cleaned)
            if isinstance(parsed, dict):
                specs.append(parsed)
        except json.JSONDecodeError:
            continue
    return specs


def _is_doc_artifact_spec(parsed: Dict[str, Any]) -> bool:
    fmt = str(parsed.get("format", "")).lower().lstrip(".")
    if fmt not in SUPPORTED_OUTPUT_FORMATS:
        return False
    return any(
        k in parsed
        for k in ("sections", "slides", "sheets", "markdown", "content", "data", "title", "filename")
    )


def extract_doc_requests(text: str) -> List[Dict[str, Any]]:
    """Finds all ```from-doc or ```json document artifact specifications inside an assistant reply."""
    return [
        s
        for s in _parse_json_blocks(DOC_BLOCK_PATTERN, text)
        if _is_doc_artifact_spec(s)
    ]


def extract_chart_requests(text: str) -> List[Dict[str, Any]]:
    """Finds all ```from-chart (or chart JSON) specifications inside an assistant reply."""
    found = _parse_json_blocks(CHART_BLOCK_PATTERN, text)
    if not found:
        for s in _parse_json_blocks(DOC_BLOCK_PATTERN, text):
            if s.get("chart_type") and s.get("series") and not _is_doc_artifact_spec(s):
                found.append(s)
    return found


def extract_diagram_requests(text: str) -> List[Dict[str, Any]]:
    """Finds all ```from-diagram (or diagram JSON) specifications inside an assistant reply."""
    found = _parse_json_blocks(DIAGRAM_BLOCK_PATTERN, text)
    if not found:
        for s in _parse_json_blocks(DOC_BLOCK_PATTERN, text):
            if s.get("diagram_type") and s.get("nodes") and not _is_doc_artifact_spec(s):
                found.append(s)
    return found


def strip_doc_blocks(text: str) -> str:
    """Strips materialized ```from-doc / chart / diagram JSON blocks from displayed chat text while keeping normal code JSON blocks intact."""
    def _strip_if_artifact(match: re.Match) -> str:
        raw_json = match.group(1).strip()
        cleaned = re.sub(r",\s*([}\]])", r"\1", raw_json)
        try:
            parsed = json.loads(cleaned)
            if isinstance(parsed, dict) and (
                _is_doc_artifact_spec(parsed)
                or (parsed.get("chart_type") and parsed.get("series"))
                or (parsed.get("diagram_type") and parsed.get("nodes"))
            ):
                return ""
        except json.JSONDecodeError:
            pass
        return match.group(0)

    out = DOC_BLOCK_PATTERN.sub(_strip_if_artifact, text or "")
    out = CHART_BLOCK_PATTERN.sub("", out)
    out = DIAGRAM_BLOCK_PATTERN.sub("", out)
    return out.strip()


def _markdown_to_sections(title: str, markdown: str) -> Dict[str, Any]:
    """Converts plain Markdown content into a structured spec for PDF/DOCX/PPTX/XLSX/HTML generation."""
    sections: List[Dict[str, Any]] = []
    current: Dict[str, Any] = {"heading": title or "Overview", "paragraphs": [], "bullets": [], "code_blocks": [], "table": None}

    lines = (markdown or "").splitlines()
    i = 0
    while i < len(lines):
        line = lines[i].rstrip()
        stripped = line.strip()
        if not stripped:
            i += 1
            continue

        # Fenced code block -> always captured as plain code_blocks (Rule 15: never inside a table)
        if stripped.startswith("```"):
            i += 1
            code_lines: List[str] = []
            while i < len(lines) and not lines[i].strip().startswith("```"):
                code_lines.append(lines[i].rstrip())
                i += 1
            if code_lines:
                current["code_blocks"].append("\n".join(code_lines))
            i += 1
            continue

        if stripped.startswith("#"):
            if current["paragraphs"] or current["bullets"] or current["code_blocks"] or current["table"]:
                sections.append(current)
            heading_text = stripped.lstrip("#").strip()
            current = {"heading": heading_text, "paragraphs": [], "bullets": [], "code_blocks": [], "table": None}
            i += 1
            continue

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

        if re.match(r"^[-*•]\s+", stripped) or re.match(r"^\d+\.\s+", stripped):
            item = re.sub(r"^([-*•]|\d+\.)\s+", "", stripped).strip()
            current["bullets"].append(item)
            i += 1
            continue

        current["paragraphs"].append(stripped)
        i += 1

    if current["paragraphs"] or current["bullets"] or current["code_blocks"] or current["table"]:
        sections.append(current)

    return {"title": title or "Document", "subtitle": "", "sections": sections}


def _coerce_number(val: Any) -> Any:
    """Preserves numeric values & Excel formulas cleanly."""
    if isinstance(val, (int, float)):
        return val
    s = str(val).strip()
    if not s:
        return ""
    if s.startswith("="):
        return s
    cleaned = s.replace(",", "")
    if re.fullmatch(r"-?\d+", cleaned):
        try:
            return int(cleaned)
        except ValueError:
            return s
    if re.fullmatch(r"-?\d+\.\d+", cleaned):
        try:
            return float(cleaned)
        except ValueError:
            return s
    return s


def _to_float(val: Any) -> float:
    if isinstance(val, (int, float)):
        return float(val) if math.isfinite(float(val)) else 0.0
    cleaned = re.sub(r"[^0-9eE.+-]", "", str(val or ""))
    try:
        num = float(cleaned)
        return num if math.isfinite(num) else 0.0
    except ValueError:
        return 0.0


def _hex_to_rgb_tuple(hex_color: str, fallback: Tuple[int, int, int]) -> Tuple[int, int, int]:
    h = (hex_color or "").strip().lstrip("#")
    if len(h) == 6 and all(c in "0123456789abcdefABCDEF" for c in h):
        return int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return fallback


# ---------------------------------------------------------------------------
# Vector Chart & Flowchart/Diagram SVG Engine (Zero Heavy Dependencies)
# ---------------------------------------------------------------------------

_CHART_PALETTE = [
    "#3b82f6",
    "#10b981",
    "#f59e0b",
    "#ec4899",
    "#8b5cf6",
    "#06b6d4",
    "#ef4444",
    "#84cc16",
]


_BW_PALETTE = [
    "#000000",
    "#444444",
    "#777777",
    "#aaaaaa",
    "#222222",
    "#666666",
    "#999999",
    "#cccccc",
]


def render_chart_svg(chart_spec: Dict[str, Any], monochrome: bool = False) -> str:
    """Generates a clean vector SVG chart (bar, line, area, pie, scatter).
    When monochrome=True (Assignment Rule 16), renders strictly black-and-white only."""
    chart_type = str(chart_spec.get("chart_type") or "bar").lower().strip()
    title = html_lib.escape(str(chart_spec.get("title") or "Chart"))
    x_label = html_lib.escape(str(chart_spec.get("x_label") or ""))
    y_label = html_lib.escape(str(chart_spec.get("y_label") or ""))
    labels = [str(x) for x in (chart_spec.get("labels") or [])]
    raw_series = chart_spec.get("series") or []
    if not raw_series and chart_spec.get("values"):
        raw_series = [{"name": "Value", "values": chart_spec["values"]}]

    palette = _BW_PALETTE if monochrome else _CHART_PALETTE
    bg_fill = "#ffffff" if monochrome else "#0d1117"
    fg_title = "#000000" if monochrome else "#f8fafc"
    fg_label = "#000000" if monochrome else "#cbd5e1"
    fg_muted = "#000000" if monochrome else "#94a3b8"
    grid_col = "#d4d4d4" if monochrome else "#1e293b"
    axis_col = "#000000" if monochrome else "#475569"
    font_fam = "Times New Roman, Times, serif" if monochrome else "Helvetica, Arial, sans-serif"

    series: List[Dict[str, Any]] = []
    for idx, s in enumerate(raw_series):
        if not isinstance(s, dict):
            continue
        vals = [_to_float(v) for v in (s.get("values") or [])]
        if vals:
            series.append(
                {
                    "name": str(s.get("name") or f"Series {idx + 1}"),
                    "values": vals,
                    "color": palette[idx % len(palette)] if monochrome else str(s.get("color") or palette[idx % len(palette)]),
                }
            )
    if not series:
        series = [{"name": "Series 1", "values": [10.0, 20.0, 15.0], "color": palette[0]}]
    max_len = max(len(labels), max(len(s["values"]) for s in series))
    if len(labels) < max_len:
        labels.extend(f"Item {i + 1}" for i in range(len(labels), max_len))

    w, h = 760, 440
    parts: List[str] = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {w} {h}" width="{w}" height="{h}">',
        f'<rect width="100%" height="100%" rx="{"0" if monochrome else "12"}" fill="{bg_fill}"{"" if not monochrome else " stroke=\"#000000\" stroke-width=\"1\""}/>',
        f'<text x="36" y="42" fill="{fg_title}" font-family="{font_fam}" font-size="18" font-weight="700">{title}</text>',
    ]

    if chart_type in ("pie", "doughnut", "donut"):
        vals = series[0]["values"]
        total = sum(max(0.0, v) for v in vals) or 1.0
        cx, cy, r = 240, 240, 145
        angle = -math.pi / 2
        for i, v in enumerate(vals):
            frac = max(0.0, v) / total
            sweep = frac * 2 * math.pi
            x1 = cx + r * math.cos(angle)
            y1 = cy + r * math.sin(angle)
            x2 = cx + r * math.cos(angle + sweep)
            y2 = cy + r * math.sin(angle + sweep)
            large = 1 if sweep > math.pi else 0
            col = palette[i % len(palette)]
            stroke_c = "#000000" if monochrome else bg_fill
            if frac >= 0.9999:
                parts.append(f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="{col}" stroke="{stroke_c}" stroke-width="1.5"/>')
            elif frac > 0:
                d = f"M {cx} {cy} L {x1:.2f} {y1:.2f} A {r} {r} 0 {large} 1 {x2:.2f} {y2:.2f} Z"
                parts.append(f'<path d="{d}" fill="{col}" stroke="{stroke_c}" stroke-width="1.5"/>')
            angle += sweep
        if chart_type in ("doughnut", "donut"):
            parts.append(f'<circle cx="{cx}" cy="{cy}" r="{int(r * 0.52)}" fill="{bg_fill}"{"" if not monochrome else " stroke=\"#000000\" stroke-width=\"1.2\""}/>')
        for i, lbl in enumerate(labels[:12]):
            ly = 105 + i * 26
            col = palette[i % len(palette)]
            val = vals[i] if i < len(vals) else 0.0
            pct = (max(0.0, val) / total) * 100
            parts.append(f'<rect x="435" y="{ly - 11}" width="12" height="12" rx="2" fill="{col}" stroke="#000000" stroke-width="{1 if monochrome else 0}"/>')
            parts.append(
                f'<text x="456" y="{ly}" fill="{fg_label}" font-family="{font_fam}" font-size="12.5">'
                f'{html_lib.escape(lbl[:24])} ({val:g} · {pct:.1f}%)</text>'
            )
    else:
        pad_l, pad_r, pad_t, pad_b = 74, 36, 76, 86
        plot_w = w - pad_l - pad_r
        plot_h = h - pad_t - pad_b
        all_vals = [v for s in series for v in s["values"]]
        min_v = min(0.0, min(all_vals))
        max_v = max(all_vals)
        if max_v <= min_v:
            max_v = min_v + 10.0
        span = max_v - min_v

        def y_pos(val: float) -> float:
            return pad_t + plot_h - ((val - min_v) / span) * plot_h

        ticks = 5
        for t in range(ticks + 1):
            tv = min_v + (span * t / ticks)
            yp = y_pos(tv)
            parts.append(f'<line x1="{pad_l}" y1="{yp:.1f}" x2="{w - pad_r}" y2="{yp:.1f}" stroke="{grid_col}" stroke-width="1"/>')
            parts.append(
                f'<text x="{pad_l - 10}" y="{yp + 4:.1f}" text-anchor="end" fill="{fg_muted}" '
                f'font-family="{font_fam}" font-size="11">{tv:,.1f}</text>'
            )

        parts.append(f'<line x1="{pad_l}" y1="{pad_t}" x2="{pad_l}" y2="{pad_t + plot_h}" stroke="{axis_col}" stroke-width="1.2"/>')
        parts.append(f'<line x1="{pad_l}" y1="{pad_t + plot_h}" x2="{w - pad_r}" y2="{pad_t + plot_h}" stroke="{axis_col}" stroke-width="1.2"/>')

        n_cats = max(1, len(labels))
        step_x = plot_w / n_cats
        zero_y = y_pos(0.0)

        if chart_type == "bar":
            group_w = step_x * 0.72
            bar_w = max(6.0, group_w / max(1, len(series)))
            for s_idx, s in enumerate(series):
                for c_idx, val in enumerate(s["values"][:n_cats]):
                    bx = pad_l + c_idx * step_x + (step_x - group_w) / 2 + s_idx * bar_w
                    by = min(y_pos(val), zero_y)
                    bh = max(2.0, abs(y_pos(val) - zero_y))
                    parts.append(
                        f'<rect x="{bx:.1f}" y="{by:.1f}" width="{max(4.0, bar_w - 3):.1f}" height="{bh:.1f}" rx="{"0" if monochrome else "3"}" fill="{s["color"]}" stroke="#000000" stroke-width="{1 if monochrome else 0}"/>'
                    )
        else:
            for s in series:
                pts: List[Tuple[float, float]] = []
                for c_idx, val in enumerate(s["values"][:n_cats]):
                    px = pad_l + (c_idx + 0.5) * step_x
                    py = y_pos(val)
                    pts.append((px, py))
                if chart_type == "area" and pts:
                    poly = f"{pts[0][0]:.1f},{zero_y:.1f} " + " ".join(f"{x:.1f},{y:.1f}" for x, y in pts) + f" {pts[-1][0]:.1f},{zero_y:.1f}"
                    parts.append(f'<polygon points="{poly}" fill="{s["color"]}" fill-opacity="0.16"/>')
                if chart_type != "scatter" and len(pts) >= 2:
                    poly = " ".join(f"{x:.1f},{y:.1f}" for x, y in pts)
                    parts.append(f'<polyline points="{poly}" fill="none" stroke="{s["color"]}" stroke-width="2.4" stroke-linejoin="round" stroke-linecap="round"/>')
                for px, py in pts:
                    parts.append(f'<circle cx="{px:.1f}" cy="{py:.1f}" r="4.2" fill="{s["color"]}" stroke="{bg_fill}" stroke-width="1.5"/>')

        for c_idx, lbl in enumerate(labels):
            lx = pad_l + (c_idx + 0.5) * step_x
            short = html_lib.escape(lbl[:16])
            parts.append(
                f'<text x="{lx:.1f}" y="{pad_t + plot_h + 22}" text-anchor="middle" fill="{fg_label}" '
                f'font-family="{font_fam}" font-size="11">{short}</text>'
            )

        if x_label:
            parts.append(
                f'<text x="{pad_l + plot_w / 2:.1f}" y="{h - 20}" text-anchor="middle" fill="{fg_muted}" '
                f'font-family="{font_fam}" font-size="12">{x_label}</text>'
            )
        if y_label:
            parts.append(
                f'<text x="20" y="{pad_t + plot_h / 2:.1f}" text-anchor="middle" fill="{fg_muted}" '
                f'font-family="{font_fam}" font-size="12" transform="rotate(-90 20 {pad_t + plot_h / 2:.1f})">{y_label}</text>'
            )

        lx_cursor = w - pad_r
        for s in reversed(series[:6]):
            nm = html_lib.escape(s["name"][:18])
            est_w = len(nm) * 7 + 26
            lx_cursor -= est_w
            parts.append(f'<rect x="{lx_cursor}" y="30" width="10" height="10" rx="1" fill="{s["color"]}" stroke="#000000" stroke-width="{1 if monochrome else 0}"/>')
            parts.append(
                f'<text x="{lx_cursor + 15}" y="39" fill="{fg_label}" font-family="{font_fam}" font-size="11.5">{nm}</text>'
            )

    parts.append("</svg>")
    return "\n".join(parts)


def render_diagram_svg(diagram_spec: Dict[str, Any], monochrome: bool = False) -> str:
    """Generates a clean vector SVG flowchart, architecture, or process diagram.
    When monochrome=True (Assignment Rule 16), renders strictly black-and-white only."""
    title = html_lib.escape(str(diagram_spec.get("title") or "Diagram"))
    direction = str(diagram_spec.get("direction") or "TB").upper()
    raw_nodes = diagram_spec.get("nodes") or []
    raw_edges = diagram_spec.get("edges") or []

    bg_fill = "#ffffff" if monochrome else "#0d1117"
    fg_text = "#000000" if monochrome else "#f8fafc"
    edge_col = "#000000" if monochrome else "#60a5fa"
    edge_lbl_col = "#000000" if monochrome else "#93c5fd"
    node_fill = "#ffffff" if monochrome else "#172033"
    node_stroke = "#000000" if monochrome else "#3b82f6"
    font_fam = "Times New Roman, Times, serif" if monochrome else "Helvetica, Arial, sans-serif"

    nodes: List[Dict[str, str]] = []
    seen_ids: set[str] = set()
    for idx, n in enumerate(raw_nodes):
        if isinstance(n, str):
            nid = f"n{idx + 1}"
            nodes.append({"id": nid, "label": n, "shape": "rounded"})
            seen_ids.add(nid)
        elif isinstance(n, dict):
            nid = str(n.get("id") or f"n{idx + 1}")
            if nid not in seen_ids:
                nodes.append(
                    {
                        "id": nid,
                        "label": str(n.get("label") or nid),
                        "shape": str(n.get("shape") or "rounded").lower(),
                    }
                )
                seen_ids.add(nid)

    edges: List[Dict[str, str]] = []
    for e in raw_edges:
        if not isinstance(e, dict):
            continue
        src = str(e.get("from") or e.get("source") or "")
        dst = str(e.get("to") or e.get("target") or "")
        if not src or not dst:
            continue
        for end_id in (src, dst):
            if end_id not in seen_ids:
                nodes.append({"id": end_id, "label": end_id, "shape": "rounded"})
                seen_ids.add(end_id)
        edges.append({"from": src, "to": dst, "label": str(e.get("label") or "")})

    if not nodes:
        nodes = [
            {"id": "n1", "label": "Start", "shape": "rounded"},
            {"id": "n2", "label": "Process", "shape": "rect"},
            {"id": "n3", "label": "End", "shape": "rounded"},
        ]
        edges = [{"from": "n1", "to": "n2", "label": ""}, {"from": "n2", "to": "n3", "label": ""}]

    indeg: Dict[str, int] = {n["id"]: 0 for n in nodes}
    adj: Dict[str, List[str]] = {n["id"]: [] for n in nodes}
    for e in edges:
        adj[e["from"]].append(e["to"])
        indeg[e["to"]] = indeg.get(e["to"], 0) + 1

    layer_of: Dict[str, int] = {}
    queue = [n["id"] for n in nodes if indeg[n["id"]] == 0] or [nodes[0]["id"]]
    for q in queue:
        layer_of[q] = 0
    idx_q = 0
    while idx_q < len(queue):
        cur = queue[idx_q]
        idx_q += 1
        for nxt in adj.get(cur, []):
            new_layer = layer_of[cur] + 1
            if nxt not in layer_of or (new_layer > layer_of[nxt] and new_layer < len(nodes)):
                layer_of[nxt] = new_layer
                queue.append(nxt)
    for idx, n in enumerate(nodes):
        if n["id"] not in layer_of:
            layer_of[n["id"]] = idx

    layers: Dict[int, List[Dict[str, str]]] = {}
    for n in nodes:
        layers.setdefault(layer_of[n["id"]], []).append(n)

    node_w, node_h = 176, 56
    gap_x, gap_y = 64, 58
    num_layers = len(layers)
    max_breadth = max(len(v) for v in layers.values())

    if direction == "LR":
        svg_w = max(560, 80 + num_layers * (node_w + gap_x))
        svg_h = max(320, 110 + max_breadth * (node_h + gap_y))
    else:
        svg_w = max(560, 80 + max_breadth * (node_w + gap_x))
        svg_h = max(320, 110 + num_layers * (node_h + gap_y))

    pos: Dict[str, Tuple[float, float]] = {}
    for l_idx, l_key in enumerate(sorted(layers.keys())):
        grp = layers[l_key]
        for b_idx, n in enumerate(grp):
            if direction == "LR":
                cx = 60 + node_w / 2 + l_idx * (node_w + gap_x)
                total_h = len(grp) * node_h + (len(grp) - 1) * gap_y
                start_y = 70 + (svg_h - 90 - total_h) / 2
                cy = start_y + node_h / 2 + b_idx * (node_h + gap_y)
            else:
                total_w = len(grp) * node_w + (len(grp) - 1) * gap_x
                start_x = (svg_w - total_w) / 2
                cx = start_x + node_w / 2 + b_idx * (node_w + gap_x)
                cy = 96 + node_h / 2 + l_idx * (node_h + gap_y)
            pos[n["id"]] = (cx, cy)

    parts: List[str] = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {int(svg_w)} {int(svg_h)}" width="{int(svg_w)}" height="{int(svg_h)}">',
        "<defs>"
        '<marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
        f'<path d="M 0 1 L 10 5 L 0 9 z" fill="{edge_col}"/>'
        "</marker>"
        "</defs>",
        f'<rect width="100%" height="100%" rx="{"0" if monochrome else "12"}" fill="{bg_fill}"{"" if not monochrome else " stroke=\"#000000\" stroke-width=\"1\""}/>',
        f'<text x="30" y="38" fill="{fg_text}" font-family="{font_fam}" font-size="18" font-weight="700">{title}</text>',
    ]

    for e in edges:
        x1, y1 = pos[e["from"]]
        x2, y2 = pos[e["to"]]
        dx, dy = x2 - x1, y2 - y1
        if abs(dx) > abs(dy):
            sx = x1 + (node_w / 2 if dx > 0 else -node_w / 2)
            sy = y1
            ex = x2 - (node_w / 2 + 4 if dx > 0 else -(node_w / 2 + 4))
            ey = y2
        else:
            sx = x1
            sy = y1 + (node_h / 2 if dy > 0 else -node_h / 2)
            ex = x2
            ey = y2 - (node_h / 2 + 4 if dy > 0 else -(node_h / 2 + 4))
        parts.append(
            f'<line x1="{sx:.1f}" y1="{sy:.1f}" x2="{ex:.1f}" y2="{ey:.1f}" stroke="{edge_col}" stroke-width="1.8" marker-end="url(#arrow)"/>'
        )
        if e["label"]:
            mx, my = (sx + ex) / 2, (sy + ey) / 2 - 6
            parts.append(
                f'<text x="{mx:.1f}" y="{my:.1f}" text-anchor="middle" fill="{edge_lbl_col}" '
                f'font-family="{font_fam}" font-size="11">{html_lib.escape(e["label"][:20])}</text>'
            )

    for n in nodes:
        cx, cy = pos[n["id"]]
        x, y = cx - node_w / 2, cy - node_h / 2
        shape = n["shape"]
        label = html_lib.escape(n["label"][:28])
        if shape == "diamond":
            pts = f"{cx:.1f},{y - 6:.1f} {x + node_w + 6:.1f},{cy:.1f} {cx:.1f},{y + node_h + 6:.1f} {x - 6:.1f},{cy:.1f}"
            stroke_c = "#000000" if monochrome else "#f59e0b"
            parts.append(f'<polygon points="{pts}" fill="{node_fill}" stroke="{stroke_c}" stroke-width="1.8"/>')
        elif shape == "circle":
            stroke_c = "#000000" if monochrome else "#10b981"
            parts.append(f'<ellipse cx="{cx:.1f}" cy="{cy:.1f}" rx="{node_w / 2:.1f}" ry="{node_h / 2:.1f}" fill="{node_fill}" stroke="{stroke_c}" stroke-width="1.8"/>')
        elif shape == "cylinder":
            stroke_c = "#000000" if monochrome else "#a855f7"
            parts.append(f'<rect x="{x:.1f}" y="{y:.1f}" width="{node_w}" height="{node_h}" rx="18" fill="{node_fill}" stroke="{stroke_c}" stroke-width="1.8"/>')
        else:
            rx = "12" if shape == "rounded" else "2"
            parts.append(f'<rect x="{x:.1f}" y="{y:.1f}" width="{node_w}" height="{node_h}" rx="{rx}" fill="{node_fill}" stroke="{node_stroke}" stroke-width="1.8"/>')
        parts.append(
            f'<text x="{cx:.1f}" y="{cy + 4:.1f}" text-anchor="middle" fill="{fg_text}" '
            f'font-family="{font_fam}" font-size="12.5" font-weight="600">{label}</text>'
        )

    parts.append("</svg>")
    return "\n".join(parts)


def svg_to_png_bytes(svg_text: str, dpi: int = 160) -> Optional[bytes]:
    """Rasterizes vector SVG into crisp PNG bytes via PyMuPDF for embedding in PDF/DOCX/PPTX."""
    try:
        import fitz

        svg_doc = fitz.open(stream=svg_text.encode("utf-8"), filetype="svg")
        pdf_bytes = svg_doc.convert_to_pdf()
        svg_doc.close()
        pdf_doc = fitz.open(stream=pdf_bytes, filetype="pdf")
        pix = pdf_doc[0].get_pixmap(dpi=dpi)
        png = pix.tobytes("png")
        pdf_doc.close()
        return png
    except Exception:
        return None


# ---------------------------------------------------------------------------
# Style-Enforced Document Writers
# ---------------------------------------------------------------------------

def _resolve_reportlab_fonts(font_family: Optional[str]) -> Tuple[str, str, str]:
    fam = (font_family or "").lower()
    if "times" in fam or "georgia" in fam or "garamond" in fam or "cambria" in fam:
        return "Times-Roman", "Times-Bold", "Times-Italic"
    if "courier" in fam or "mono" in fam:
        return "Courier", "Courier-Bold", "Courier-Oblique"
    return "Helvetica", "Helvetica-Bold", "Helvetica-Oblique"


def _set_docx_run_font_all_slots(
    run: Any,
    font_name: str,
    size_pt: float,
    *,
    bold: bool = False,
    italic: bool = False,
    color_rgb: Tuple[int, int, int] = (0, 0, 0),
) -> None:
    """Applies font_name across ascii, hAnsi, cs, and eastAsia XML slots (Rule 6)."""
    from docx.oxml import OxmlElement
    from docx.oxml.ns import qn
    from docx.shared import Pt, RGBColor

    run.font.name = font_name
    run.font.size = Pt(size_pt)
    run.bold = bold
    run.italic = italic
    run.font.color.rgb = RGBColor(*color_rgb)
    rPr = run._r.get_or_add_rPr()
    rFonts = rPr.find(qn("w:rFonts"))
    if rFonts is None:
        rFonts = OxmlElement("w:rFonts")
        rPr.insert(0, rFonts)
    rFonts.set(qn("w:ascii"), font_name)
    rFonts.set(qn("w:hAnsi"), font_name)
    rFonts.set(qn("w:cs"), font_name)
    rFonts.set(qn("w:eastAsia"), font_name)


def _apply_plain_black_table_borders(table: Any) -> None:
    """Plain thin black grid borders only, zero shading (Rule 10 & Rule 12)."""
    from docx.oxml import parse_xml
    from docx.oxml.ns import nsdecls

    tblPr = table._tbl.tblPr
    borders = parse_xml(
        f'<w:tblBorders {nsdecls("w")}>'
        '<w:top w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        '<w:left w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        '<w:right w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="000000"/>'
        "</w:tblBorders>"
    )
    tblPr.append(borders)


def _generate_docx(spec: Dict[str, Any], out_path: Path) -> None:
    import docx
    from docx.enum.text import WD_ALIGN_PARAGRAPH
    from docx.oxml import OxmlElement, parse_xml
    from docx.oxml.ns import nsdecls, qn
    from docx.shared import Inches, Pt, RGBColor

    style = spec.get("style") or {}
    assignment_mode = bool(style.get("assignment_mode"))
    no_header_footer = bool(style.get("no_header_footer")) or assignment_mode
    no_shading = bool(style.get("no_shading")) or assignment_mode
    monochrome = bool(style.get("monochrome")) or assignment_mode

    margins = style.get("margins_in") or {}
    font_family = "Times New Roman" if assignment_mode else str(style.get("font_family") or "Calibri")
    body_size = 12.0 if assignment_mode else float(style.get("font_size") or 11.0)
    title_size = 14.0 if assignment_mode else 20.0
    heading_size = 12.0 if assignment_mode else 14.0
    page_size = str(style.get("page_size") or "letter").lower()

    align_map = {
        "left": WD_ALIGN_PARAGRAPH.LEFT,
        "center": WD_ALIGN_PARAGRAPH.CENTER,
        "right": WD_ALIGN_PARAGRAPH.RIGHT,
        "justify": WD_ALIGN_PARAGRAPH.JUSTIFY,
    }
    prose_align = WD_ALIGN_PARAGRAPH.JUSTIFY if assignment_mode else align_map.get(
        str(style.get("alignment") or "left").lower(), WD_ALIGN_PARAGRAPH.LEFT
    )
    accent_hex = "000000" if assignment_mode else str(style.get("accent_color") or "#1E3A8A").lstrip("#")
    accent_rgb = (0, 0, 0) if assignment_mode else _hex_to_rgb_tuple(accent_hex, (30, 58, 138))
    black_rgb = (0, 0, 0)

    doc = docx.Document()
    for section in doc.sections:
        if page_size == "a4":
            section.page_width = Inches(8.27)
            section.page_height = Inches(11.69)
        else:
            section.page_width = Inches(8.5)
            section.page_height = Inches(11.0)
        default_m = 1.0 if assignment_mode else 0.85
        section.top_margin = Inches(float(margins.get("top", default_m)))
        section.bottom_margin = Inches(float(margins.get("bottom", default_m)))
        section.left_margin = Inches(float(margins.get("left", default_m)))
        section.right_margin = Inches(float(margins.get("right", default_m)))

        # Rule 4: In assignment mode / no_header_footer, DO NOT access section.header or section.footer at all
        # so zero header/footer XML parts are created!
        if not no_header_footer:
            if style.get("header_text"):
                hp = section.header.paragraphs[0]
                hp.alignment = WD_ALIGN_PARAGRAPH.RIGHT
                hr = hp.add_run(str(style["header_text"]))
                _set_docx_run_font_all_slots(hr, font_family, 9, color_rgb=(120, 120, 130))
            footer = section.footer
            fp = footer.paragraphs[0]
            fp.alignment = WD_ALIGN_PARAGRAPH.RIGHT
            prefix = f"{style['footer_text']}  |  Page " if style.get("footer_text") else "Page "
            run = fp.add_run(prefix)
            _set_docx_run_font_all_slots(run, font_family, 9, color_rgb=(120, 120, 130))
            fld_begin = OxmlElement("w:fldChar")
            fld_begin.set(qn("w:fldCharType"), "begin")
            instr = OxmlElement("w:instrText")
            instr.set(qn("xml:space"), "preserve")
            instr.text = "PAGE"
            fld_end = OxmlElement("w:fldChar")
            fld_end.set(qn("w:fldCharType"), "end")
            r_elem = fp.add_run()
            _set_docx_run_font_all_slots(r_elem, font_family, 9, color_rgb=(120, 120, 130))
            r_elem._r.append(fld_begin)
            r_elem._r.append(instr)
            r_elem._r.append(fld_end)

    # Configure Normal style across all 4 font slots + pure black + 1.15 line spacing
    normal_style = doc.styles["Normal"]
    normal_style.font.name = font_family
    normal_style.font.size = Pt(body_size)
    normal_style.font.color.rgb = RGBColor(*black_rgb)
    normal_style.paragraph_format.space_after = Pt(6)
    normal_style.paragraph_format.line_spacing = 1.15
    nrPr = normal_style.element.get_or_add_rPr()
    nrFonts = nrPr.find(qn("w:rFonts"))
    if nrFonts is None:
        nrFonts = OxmlElement("w:rFonts")
        nrPr.insert(0, nrFonts)
    for slot in ("w:ascii", "w:hAnsi", "w:cs", "w:eastAsia"):
        nrFonts.set(qn(slot), font_family)

    # Rule 5 & 7: Main title = plain centered text at top (14 pt bold, #000000, NEVER in a table/border box)
    title_p = doc.add_paragraph()
    title_p.alignment = WD_ALIGN_PARAGRAPH.CENTER if assignment_mode else WD_ALIGN_PARAGRAPH.LEFT
    title_p.paragraph_format.space_before = Pt(0)
    title_p.paragraph_format.space_after = Pt(6)
    title_p.paragraph_format.line_spacing = 1.15
    t_run = title_p.add_run(str(spec.get("title") or "Document"))
    _set_docx_run_font_all_slots(t_run, font_family, title_size, bold=True, color_rgb=black_rgb if assignment_mode else (24, 34, 64))

    if spec.get("subtitle"):
        sub_p = doc.add_paragraph()
        sub_p.alignment = WD_ALIGN_PARAGRAPH.CENTER if assignment_mode else WD_ALIGN_PARAGRAPH.LEFT
        sub_p.paragraph_format.space_after = Pt(10)
        sub_p.paragraph_format.line_spacing = 1.15
        s_run = sub_p.add_run(str(spec["subtitle"]))
        _set_docx_run_font_all_slots(s_run, font_family, body_size, bold=False, color_rgb=black_rgb if assignment_mode else (100, 110, 125))

    for sec in spec.get("sections") or []:
        # Rule 7, 11, 13: Questions / headings = 12 pt bold, Justified, pure black, NO borders under headings
        if sec.get("heading"):
            hp = doc.add_paragraph()
            hp.alignment = prose_align
            hp.paragraph_format.space_before = Pt(10)
            hp.paragraph_format.space_after = Pt(4)
            hp.paragraph_format.line_spacing = 1.15
            hr = hp.add_run(str(sec["heading"]))
            _set_docx_run_font_all_slots(hr, font_family, heading_size, bold=True, color_rgb=accent_rgb)

        if sec.get("subheading"):
            shp = doc.add_paragraph()
            shp.alignment = prose_align
            shp.paragraph_format.space_before = Pt(6)
            shp.paragraph_format.space_after = Pt(3)
            shp.paragraph_format.line_spacing = 1.15
            shr = shp.add_run(str(sec["subheading"]))
            _set_docx_run_font_all_slots(shr, font_family, body_size, bold=True, color_rgb=black_rgb)

        # Rule 8 & 13: Body paragraphs = 12 pt, Justified, 1.15 line spacing
        for p_text in sec.get("paragraphs") or []:
            bp = doc.add_paragraph()
            bp.alignment = prose_align
            bp.paragraph_format.line_spacing = 1.15
            bp.paragraph_format.space_after = Pt(6)
            br = bp.add_run(str(p_text))
            _set_docx_run_font_all_slots(br, font_family, body_size, color_rgb=black_rgb)

        # Rule 8 & 13: Bullet lists = 12 pt, Justified, 1.12 line spacing
        for b_text in sec.get("bullets") or []:
            lp = doc.add_paragraph()
            lp.alignment = prose_align
            lp.paragraph_format.left_indent = Inches(0.32)
            lp.paragraph_format.first_line_indent = Inches(-0.16)
            lp.paragraph_format.line_spacing = 1.12
            lp.paragraph_format.space_after = Pt(3)
            lr = lp.add_run(f"•  {b_text}")
            _set_docx_run_font_all_slots(lr, font_family, body_size, color_rgb=black_rgb)

        # Rule 8 & 15: Code / scripts / YAML / commands = plain indented Left-aligned paragraphs (12 pt, 1.05 spacing, NEVER inside a table!)
        for code_blk in sec.get("code_blocks") or []:
            for code_line in str(code_blk).splitlines() or [""]:
                cp = doc.add_paragraph()
                cp.alignment = WD_ALIGN_PARAGRAPH.LEFT
                cp.paragraph_format.left_indent = Inches(0.35)
                cp.paragraph_format.line_spacing = 1.05
                cp.paragraph_format.space_before = Pt(0)
                cp.paragraph_format.space_after = Pt(1)
                cr = cp.add_run(code_line)
                _set_docx_run_font_all_slots(cr, font_family, body_size, color_rgb=black_rgb)
            spacer_p = doc.add_paragraph()
            spacer_p.paragraph_format.space_after = Pt(4)

        # Rule 8, 10, 12, 14: Tables = plain thin black grid borders, ZERO shading in assignment mode, Left-aligned cells, 1.08 spacing
        tbl_spec = sec.get("table")
        if isinstance(tbl_spec, dict) and tbl_spec.get("headers"):
            headers = [str(h) for h in tbl_spec["headers"]]
            rows = tbl_spec.get("rows") or []
            table = doc.add_table(rows=1 + len(rows), cols=len(headers))
            if assignment_mode or no_shading:
                _apply_plain_black_table_borders(table)
            else:
                table.style = "Table Grid"

            hdr_cells = table.rows[0].cells
            for idx, h_text in enumerate(headers):
                p = hdr_cells[idx].paragraphs[0]
                p.alignment = WD_ALIGN_PARAGRAPH.LEFT
                p.paragraph_format.line_spacing = 1.08
                p.paragraph_format.space_before = Pt(2)
                p.paragraph_format.space_after = Pt(2)
                r = p.add_run(h_text)
                if not no_shading:
                    shading = parse_xml(f'<w:shd {nsdecls("w")} w:fill="{accent_hex[:6].upper()}"/>')
                    hdr_cells[idx]._tc.get_or_add_tcPr().append(shading)
                    _set_docx_run_font_all_slots(r, font_family, max(9.5, body_size - 1), bold=True, color_rgb=(255, 255, 255))
                else:
                    _set_docx_run_font_all_slots(r, font_family, body_size, bold=True, color_rgb=black_rgb)

            for r_i, row_data in enumerate(rows, start=1):
                cells = table.rows[r_i].cells
                for c_i in range(len(headers)):
                    val = str(row_data[c_i]) if c_i < len(row_data) else ""
                    p = cells[c_i].paragraphs[0]
                    p.alignment = WD_ALIGN_PARAGRAPH.LEFT
                    p.paragraph_format.line_spacing = 1.08
                    p.paragraph_format.space_before = Pt(2)
                    p.paragraph_format.space_after = Pt(2)
                    r = p.add_run(val)
                    _set_docx_run_font_all_slots(r, font_family, body_size, color_rgb=black_rgb)
                    if not no_shading and r_i % 2 == 0:
                        shading = parse_xml(f'<w:shd {nsdecls("w")} w:fill="F3F6FB"/>')
                        cells[c_i]._tc.get_or_add_tcPr().append(shading)

            after_tbl = doc.add_paragraph()
            after_tbl.paragraph_format.space_after = Pt(4)

        # Rule 16: Visuals = B&W only in assignment mode + centered 12 pt Times New Roman italic caption
        for visual_key, renderer in (("chart", render_chart_svg), ("diagram", render_diagram_svg)):
            v_spec = sec.get(visual_key)
            if isinstance(v_spec, dict):
                png = svg_to_png_bytes(renderer(v_spec, monochrome=monochrome))
                if png:
                    img_p = doc.add_paragraph()
                    img_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    img_p.add_run().add_picture(io.BytesIO(png), width=Inches(5.8))
                    raw_cap = str(v_spec.get("caption") or v_spec.get("title") or f"Illustrative {visual_key}").strip()
                    if assignment_mode and "illustrative" not in raw_cap.lower():
                        raw_cap = f"Illustrative {visual_key.title()}: {raw_cap}"
                    cap_p = doc.add_paragraph()
                    cap_p.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    cap_p.paragraph_format.line_spacing = 1.15
                    cap_p.paragraph_format.space_after = Pt(8)
                    cap_r = cap_p.add_run(raw_cap)
                    _set_docx_run_font_all_slots(cap_r, font_family, body_size, italic=True, color_rgb=black_rgb)

    doc.save(str(out_path))


def _generate_pdf(spec: Dict[str, Any], out_path: Path) -> None:
    from reportlab.lib import colors
    from reportlab.lib.enums import TA_CENTER, TA_JUSTIFY, TA_LEFT, TA_RIGHT
    from reportlab.lib.pagesizes import A4, LETTER
    from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
    from reportlab.lib.units import inch
    from reportlab.platypus import Image as RLImage
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle

    style = spec.get("style") or {}
    assignment_mode = bool(style.get("assignment_mode"))
    no_header_footer = bool(style.get("no_header_footer")) or assignment_mode
    no_shading = bool(style.get("no_shading")) or assignment_mode
    monochrome = bool(style.get("monochrome")) or assignment_mode

    margins = style.get("margins_in") or {}
    page_dims = A4 if str(style.get("page_size") or "letter").lower() == "a4" else LETTER
    font_reg, font_bold, font_italic = (
        ("Times-Roman", "Times-Bold", "Times-Italic")
        if assignment_mode
        else _resolve_reportlab_fonts(style.get("font_family"))
    )
    font_size = 12.0 if assignment_mode else float(style.get("font_size") or 10.5)
    title_size = 14.0 if assignment_mode else min(26.0, font_size * 2.0)
    heading_size = 12.0 if assignment_mode else font_size + 3.5

    align_map = {"left": TA_LEFT, "center": TA_CENTER, "right": TA_RIGHT, "justify": TA_JUSTIFY}
    prose_align = TA_JUSTIFY if assignment_mode else align_map.get(str(style.get("alignment") or "left").lower(), TA_LEFT)
    bg_hex = "#ffffff" if assignment_mode else style.get("background_color")
    is_dark_bg = (not assignment_mode) and (
        str(style.get("theme") or "").lower() == "dark"
        or (isinstance(bg_hex, str) and bg_hex.lower().startswith(("#0", "#1", "#2")))
    )
    accent_hex = "#000000" if assignment_mode else str(style.get("accent_color") or ("#60a5fa" if is_dark_bg else "#1e3a8a"))
    text_hex = "#000000" if assignment_mode else ("#f1f5f9" if is_dark_bg else "#1f2937")
    title_hex = "#000000" if assignment_mode else ("#ffffff" if is_dark_bg else "#0f172a")
    sub_hex = "#000000" if assignment_mode else ("#94a3b8" if is_dark_bg else "#475569")

    default_m = 1.0 if assignment_mode else 0.85
    left_m = float(margins.get("left", default_m)) * inch
    right_m = float(margins.get("right", default_m)) * inch
    top_m = float(margins.get("top", default_m)) * inch
    bottom_m = float(margins.get("bottom", default_m)) * inch

    def escape_xml(s: str) -> str:
        return str(s).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")

    def draw_chrome(canvas_obj, doc_obj):
        # Rule 4: Zero headers, zero footers, zero page numbers in assignment mode!
        if no_header_footer:
            return
        canvas_obj.saveState()
        if bg_hex and bg_hex.lower() != "#ffffff":
            try:
                canvas_obj.setFillColor(colors.HexColor(bg_hex))
                canvas_obj.rect(0, 0, page_dims[0], page_dims[1], stroke=0, fill=1)
            except Exception:
                pass
        canvas_obj.setFont(font_reg, 9)
        canvas_obj.setFillColor(colors.HexColor("#94a3b8" if is_dark_bg else "#6b7280"))
        if style.get("header_text"):
            canvas_obj.drawRightString(page_dims[0] - right_m, page_dims[1] - 0.45 * inch, str(style["header_text"]))
        footer_prefix = f"{style['footer_text']}  |  Page " if style.get("footer_text") else "Page "
        canvas_obj.drawRightString(page_dims[0] - right_m, 0.48 * inch, f"{footer_prefix}{doc_obj.page}")
        canvas_obj.restoreState()

    doc = SimpleDocTemplate(
        str(out_path),
        pagesize=page_dims,
        leftMargin=left_m,
        rightMargin=right_m,
        topMargin=top_m,
        bottomMargin=bottom_m,
        title=str(spec.get("title") or "Document"),
    )

    styles = getSampleStyleSheet()
    title_style = ParagraphStyle(
        "FromTitle", parent=styles["Title"], fontName=font_bold, fontSize=title_size,
        leading=title_size * 1.2, textColor=colors.HexColor(title_hex),
        spaceAfter=6, alignment=TA_CENTER if assignment_mode else TA_LEFT,
    )
    subtitle_style = ParagraphStyle(
        "FromSub", parent=styles["Normal"], fontName=font_reg, fontSize=font_size,
        leading=font_size * 1.15, textColor=colors.HexColor(sub_hex),
        spaceAfter=12, alignment=TA_CENTER if assignment_mode else TA_LEFT,
    )
    h1_style = ParagraphStyle(
        "FromH1", parent=styles["Heading1"], fontName=font_bold, fontSize=heading_size,
        leading=heading_size * 1.15, textColor=colors.HexColor(accent_hex),
        spaceBefore=10, spaceAfter=4, alignment=prose_align,
    )
    subh_style = ParagraphStyle(
        "FromSubH", parent=styles["Normal"], fontName=font_bold, fontSize=font_size,
        leading=font_size * 1.15, textColor=colors.HexColor(text_hex),
        spaceBefore=6, spaceAfter=3, alignment=prose_align,
    )
    body_style = ParagraphStyle(
        "FromBody", parent=styles["Normal"], fontName=font_reg, fontSize=font_size,
        leading=font_size * 1.15, textColor=colors.HexColor(text_hex),
        spaceAfter=6, alignment=prose_align,
    )
    bullet_style = ParagraphStyle(
        "FromBullet", parent=styles["Normal"], fontName=font_reg, fontSize=font_size,
        leading=font_size * 1.12, textColor=colors.HexColor(text_hex),
        leftIndent=22, firstLineIndent=-11, spaceAfter=3, alignment=prose_align,
    )
    code_style = ParagraphStyle(
        "FromCode", parent=styles["Normal"], fontName=font_reg, fontSize=font_size,
        leading=font_size * 1.05, textColor=colors.HexColor(text_hex),
        leftIndent=25, spaceAfter=1, alignment=TA_LEFT,
    )
    caption_style = ParagraphStyle(
        "FromCaption", parent=styles["Normal"], fontName=font_italic, fontSize=font_size,
        leading=font_size * 1.15, textColor=colors.HexColor(text_hex),
        spaceBefore=4, spaceAfter=10, alignment=TA_CENTER,
    )

    story: List[Any] = [Paragraph(escape_xml(spec.get("title") or "Document"), title_style)]
    if spec.get("subtitle"):
        story.append(Paragraph(escape_xml(spec["subtitle"]), subtitle_style))

    avail_w = page_dims[0] - left_m - right_m

    for sec in spec.get("sections") or []:
        if sec.get("heading"):
            story.append(Paragraph(escape_xml(sec["heading"]), h1_style))
        if sec.get("subheading"):
            story.append(Paragraph(escape_xml(sec["subheading"]), subh_style))
        for p_text in sec.get("paragraphs") or []:
            story.append(Paragraph(escape_xml(p_text), body_style))

        for b in sec.get("bullets") or []:
            story.append(Paragraph(f"•  {escape_xml(b)}", bullet_style))

        # Rule 15: Plain indented Left-aligned paragraphs for code (12 pt, 1.05 spacing, NEVER inside a table)
        for code_blk in sec.get("code_blocks") or []:
            for code_line in str(code_blk).splitlines() or [""]:
                preserved = escape_xml(code_line).replace(" ", "&nbsp;") if code_line else "&nbsp;"
                story.append(Paragraph(preserved, code_style))
            story.append(Spacer(1, 5))

        # Rule 8, 10, 12, 14: Left-aligned table cells (1.08 spacing), plain thin black grid borders, ZERO shading in assignment mode
        tbl_spec = sec.get("table")
        if isinstance(tbl_spec, dict) and tbl_spec.get("headers"):
            tbl_font_sz = font_size if assignment_mode else max(8.5, font_size - 1)
            th_style = ParagraphStyle(
                "TH", parent=body_style, fontName=font_bold, fontSize=tbl_font_sz,
                leading=tbl_font_sz * 1.08, alignment=TA_LEFT, spaceAfter=0,
                textColor=colors.black if no_shading else colors.white,
            )
            td_style = ParagraphStyle(
                "TD", parent=body_style, fontName=font_reg, fontSize=tbl_font_sz,
                leading=tbl_font_sz * 1.08, alignment=TA_LEFT, spaceAfter=0,
                textColor=colors.black if assignment_mode else colors.HexColor(text_hex),
            )
            headers = [Paragraph(escape_xml(h), th_style) for h in tbl_spec["headers"]]
            data = [headers]
            for row in tbl_spec.get("rows") or []:
                data.append([Paragraph(escape_xml(row[i] if i < len(row) else ""), td_style) for i in range(len(headers))])
            col_w = [avail_w / max(1, len(headers))] * len(headers)
            table = Table(data, colWidths=col_w, repeatRows=1)
            if no_shading:
                t_cmds = [
                    ("GRID", (0, 0), (-1, -1), 0.5, colors.black),
                    ("TOPPADDING", (0, 0), (-1, -1), 5),
                    ("BOTTOMPADDING", (0, 0), (-1, -1), 5),
                    ("LEFTPADDING", (0, 0), (-1, -1), 6),
                    ("RIGHTPADDING", (0, 0), (-1, -1), 6),
                    ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ]
            else:
                row_bgs = [colors.HexColor("#111827"), colors.HexColor("#1e293b")] if is_dark_bg else [colors.white, colors.HexColor("#f8fafc")]
                t_cmds = [
                    ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor(accent_hex)),
                    ("ROWBACKGROUNDS", (0, 1), (-1, -1), row_bgs),
                    ("GRID", (0, 0), (-1, -1), 0.5, colors.HexColor("#334155" if is_dark_bg else "#cbd5e1")),
                    ("TOPPADDING", (0, 0), (-1, -1), 6),
                    ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
                    ("LEFTPADDING", (0, 0), (-1, -1), 7),
                    ("RIGHTPADDING", (0, 0), (-1, -1), 7),
                    ("VALIGN", (0, 0), (-1, -1), "TOP"),
                ]
            table.setStyle(TableStyle(t_cmds))
            story.append(Spacer(1, 4))
            story.append(table)
            story.append(Spacer(1, 8))

        # Rule 16: Monochrome B&W visuals with centered 12 pt Times Italic caption
        for visual_key, renderer in (("chart", render_chart_svg), ("diagram", render_diagram_svg)):
            v_spec = sec.get(visual_key)
            if isinstance(v_spec, dict):
                png = svg_to_png_bytes(renderer(v_spec, monochrome=monochrome))
                if png:
                    img_w = min(avail_w, 5.8 * inch)
                    story.append(Spacer(1, 6))
                    img_flow = RLImage(io.BytesIO(png), width=img_w, height=img_w * 0.58)
                    img_flow.hAlign = "CENTER"
                    story.append(img_flow)
                    raw_cap = str(v_spec.get("caption") or v_spec.get("title") or f"Illustrative {visual_key}").strip()
                    if assignment_mode and "illustrative" not in raw_cap.lower():
                        raw_cap = f"Illustrative {visual_key.title()}: {raw_cap}"
                    story.append(Paragraph(escape_xml(raw_cap), caption_style))

    doc.build(story, onFirstPage=draw_chrome, onLaterPages=draw_chrome)


def _generate_pptx(spec: Dict[str, Any], out_path: Path) -> None:
    from pptx import Presentation
    from pptx.dml.color import RGBColor
    from pptx.enum.text import PP_ALIGN
    from pptx.util import Inches, Pt

    style = spec.get("style") or {}
    is_light = str(style.get("theme") or "").lower() == "light" or str(style.get("background_color") or "").lower() in ("#ffffff", "#f8fafc")
    bg_rgb = _hex_to_rgb_tuple(str(style.get("background_color") or ("#ffffff" if is_light else "#0f121c")), (255, 255, 255) if is_light else (15, 18, 28))
    accent_rgb = _hex_to_rgb_tuple(str(style.get("accent_color") or ("#1e3a8a" if is_light else "#688dff")), (30, 58, 138) if is_light else (104, 141, 255))
    fg_rgb = (15, 23, 42) if is_light else (245, 247, 252)
    muted_rgb = (100, 116, 139) if is_light else (168, 178, 196)

    prs = Presentation()
    prs.slide_width = Inches(13.333)
    prs.slide_height = Inches(7.5)
    blank = prs.slide_layouts[6]

    bg_color = RGBColor(*bg_rgb)
    accent = RGBColor(*accent_rgb)
    fg = RGBColor(*fg_rgb)
    muted = RGBColor(*muted_rgb)
    white = RGBColor(255, 255, 255)
    font_name = str(style.get("font_family") or "Calibri")

    def paint_bg(slide):
        fill = slide.background.fill
        fill.solid()
        fill.fore_color.rgb = bg_color

    # Title Slide
    s0 = prs.slides.add_slide(blank)
    paint_bg(s0)
    tb = s0.shapes.add_textbox(Inches(1.0), Inches(2.2), Inches(11.3), Inches(2.8))
    tf = tb.text_frame
    tf.word_wrap = True
    p = tf.paragraphs[0]
    p.text = str(spec.get("title") or "Presentation")
    p.font.name = font_name
    p.font.size = Pt(44)
    p.font.bold = True
    p.font.color.rgb = fg
    if spec.get("subtitle"):
        sp = tf.add_paragraph()
        sp.text = str(spec["subtitle"])
        sp.space_before = Pt(16)
        sp.font.name = font_name
        sp.font.size = Pt(20)
        sp.font.color.rgb = muted

    slides_data = spec.get("slides") or spec.get("sections") or []
    for idx, slide_spec in enumerate(slides_data, start=2):
        slide = prs.slides.add_slide(blank)
        paint_bg(slide)

        title_box = slide.shapes.add_textbox(Inches(0.8), Inches(0.55), Inches(11.7), Inches(0.9))
        ttf = title_box.text_frame
        ttf.word_wrap = True
        tp = ttf.paragraphs[0]
        tp.text = str(slide_spec.get("title") or slide_spec.get("heading") or f"Slide {idx}")
        tp.font.name = font_name
        tp.font.size = Pt(30)
        tp.font.bold = True
        tp.font.color.rgb = fg

        bullets = list(slide_spec.get("bullets") or []) + list(slide_spec.get("paragraphs") or [])
        tbl_spec = slide_spec.get("table")
        visual_spec = slide_spec.get("chart") or slide_spec.get("diagram")
        visual_renderer = render_chart_svg if slide_spec.get("chart") else render_diagram_svg
        top_cursor = Inches(1.65)

        if visual_spec and isinstance(visual_spec, dict):
            png = svg_to_png_bytes(visual_renderer(visual_spec))
            if png:
                if bullets:
                    cb = slide.shapes.add_textbox(Inches(0.8), top_cursor, Inches(5.3), Inches(4.8))
                    ctf = cb.text_frame
                    ctf.word_wrap = True
                    for b_i, b_text in enumerate(bullets[:8]):
                        bp = ctf.paragraphs[0] if b_i == 0 else ctf.add_paragraph()
                        bp.text = f"•  {b_text}"
                        bp.font.name = font_name
                        bp.font.size = Pt(16)
                        bp.font.color.rgb = fg
                        bp.space_after = Pt(8)
                    slide.shapes.add_picture(io.BytesIO(png), Inches(6.3), Inches(1.65), width=Inches(6.2))
                else:
                    slide.shapes.add_picture(io.BytesIO(png), Inches(1.8), Inches(1.6), width=Inches(9.6))
                bullets = []

        if bullets:
            height = Inches(2.3) if tbl_spec else Inches(4.8)
            cb = slide.shapes.add_textbox(Inches(0.9), top_cursor, Inches(11.5), height)
            ctf = cb.text_frame
            ctf.word_wrap = True
            for b_i, b_text in enumerate(bullets[:10]):
                bp = ctf.paragraphs[0] if b_i == 0 else ctf.add_paragraph()
                bp.text = f"•  {b_text}"
                bp.font.name = font_name
                bp.font.size = Pt(18 if not tbl_spec else 15)
                bp.font.color.rgb = fg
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
                    p_el.font.name = font_name
                    p_el.font.size = Pt(13)
                    p_el.font.bold = True
                    p_el.font.color.rgb = white
            for r_i, row_vals in enumerate(rows, start=1):
                for c_i in range(len(headers)):
                    cell = tbl.cell(r_i, c_i)
                    cell.text = str(row_vals[c_i]) if c_i < len(row_vals) else ""
                    cell.fill.solid()
                    if is_light:
                        cell.fill.fore_color.rgb = RGBColor(248, 250, 252) if r_i % 2 else RGBColor(255, 255, 255)
                    else:
                        cell.fill.fore_color.rgb = RGBColor(26, 30, 44) if r_i % 2 else RGBColor(20, 24, 36)
                    for p_el in cell.text_frame.paragraphs:
                        p_el.font.name = font_name
                        p_el.font.size = Pt(12)
                        p_el.font.color.rgb = fg

        if slide_spec.get("notes"):
            slide.notes_slide.notes_text_frame.text = str(slide_spec["notes"])

        foot = slide.shapes.add_textbox(Inches(11.5), Inches(6.9), Inches(1.2), Inches(0.4))
        fp = foot.text_frame.paragraphs[0]
        fp.alignment = PP_ALIGN.RIGHT
        fp.text = str(idx)
        fp.font.name = font_name
        fp.font.size = Pt(11)
        fp.font.color.rgb = muted

    prs.save(str(out_path))


def _generate_xlsx(spec: Dict[str, Any], out_path: Path) -> None:
    import openpyxl
    from openpyxl.chart import BarChart, LineChart, PieChart, Reference
    from openpyxl.styles import Alignment, Border, Font, PatternFill, Side

    wb = openpyxl.Workbook()
    sheets = spec.get("sheets") or []
    if not sheets:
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
            coerced = [_coerce_number(v) for v in row_vals]
            ws.append(coerced)
            for c_i in range(1, max(len(headers), len(coerced)) + 1):
                cell = ws.cell(row=row_idx, column=c_i)
                cell.font = body_font
                cell.border = border
                is_num = isinstance(cell.value, (int, float))
                cell.alignment = Alignment(horizontal="right" if is_num else "left", vertical="top", wrap_text=True)
                if r_offset % 2 == 1:
                    cell.fill = stripe_fill

        for col in ws.columns:
            col_letter = col[0].column_letter
            max_len = max((len(str(c.value or "")) for c in col), default=10)
            ws.column_dimensions[col_letter].width = min(56, max(12, max_len + 4))

        # Optional native Excel chart
        ch_spec = sh_spec.get("chart")
        if isinstance(ch_spec, dict) and headers and len(rows) >= 2 and len(headers) >= 2:
            try:
                ctype = str(ch_spec.get("type") or ch_spec.get("chart_type") or "bar").lower()
                chart = LineChart() if ctype == "line" else PieChart() if ctype == "pie" else BarChart()
                chart.title = str(ch_spec.get("title") or ws.title)
                data_ref = Reference(ws, min_col=2, max_col=len(headers), min_row=1, max_row=1 + len(rows))
                cats_ref = Reference(ws, min_col=1, min_row=2, max_row=1 + len(rows))
                chart.add_data(data_ref, titles_from_data=True)
                chart.set_categories(cats_ref)
                ws.add_chart(chart, f"{openpyxl.utils.get_column_letter(len(headers) + 2)}2")
            except Exception:
                pass

    wb.save(str(out_path))


def _generate_csv(spec: Dict[str, Any], out_path: Path) -> None:
    buf = io.StringIO()
    writer = csv.writer(buf)
    sheets = spec.get("sheets") or []
    if sheets and isinstance(sheets[0], dict):
        if sheets[0].get("headers"):
            writer.writerow(sheets[0]["headers"])
        for row in sheets[0].get("rows") or []:
            writer.writerow(row)
    else:
        wrote = False
        for sec in spec.get("sections") or []:
            tbl = sec.get("table")
            if isinstance(tbl, dict) and tbl.get("headers"):
                writer.writerow(tbl["headers"])
                for row in tbl.get("rows") or []:
                    writer.writerow(row)
                wrote = True
                break
        if not wrote:
            writer.writerow(["Section", "Content"])
            for sec in spec.get("sections") or []:
                for item in (sec.get("paragraphs") or []) + (sec.get("bullets") or []):
                    writer.writerow([sec.get("heading") or "Note", item])
    out_path.write_text(buf.getvalue(), encoding="utf-8")


def _generate_html(spec: Dict[str, Any], out_path: Path) -> None:
    if spec.get("content") and "<html" in str(spec["content"]).lower():
        out_path.write_text(str(spec["content"]), encoding="utf-8")
        return
    title = html_lib.escape(str(spec.get("title") or "Document"))
    subtitle = html_lib.escape(str(spec.get("subtitle") or ""))
    body_parts = [f"<h1>{title}</h1>"]
    if subtitle:
        body_parts.append(f'<p class="sub">{subtitle}</p>')
    for sec in spec.get("sections") or []:
        if sec.get("heading"):
            body_parts.append(f"<h2>{html_lib.escape(str(sec['heading']))}</h2>")
        for p in sec.get("paragraphs") or []:
            body_parts.append(f"<p>{html_lib.escape(str(p))}</p>")
        if sec.get("bullets"):
            items = "".join(f"<li>{html_lib.escape(str(b))}</li>" for b in sec["bullets"])
            body_parts.append(f"<ul>{items}</ul>")
        tbl = sec.get("table")
        if isinstance(tbl, dict) and tbl.get("headers"):
            ths = "".join(f"<th>{html_lib.escape(str(h))}</th>" for h in tbl["headers"])
            trs = "".join(
                "<tr>" + "".join(f"<td>{html_lib.escape(str(r[i] if i < len(r) else ''))}</td>" for i in range(len(tbl["headers"]))) + "</tr>"
                for r in (tbl.get("rows") or [])
            )
            body_parts.append(f"<table><thead><tr>{ths}</tr></thead><tbody>{trs}</tbody></table>")
        if isinstance(sec.get("chart"), dict):
            body_parts.append(render_chart_svg(sec["chart"]))
        if isinstance(sec.get("diagram"), dict):
            body_parts.append(render_diagram_svg(sec["diagram"]))

    doc_html = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<title>{title}</title>
<style>
  body {{ font-family: system-ui, -apple-system, Segoe UI, sans-serif; max-width: 860px; margin: 36px auto; padding: 0 24px; color: #e2e8f0; background: #0a0a0d; line-height: 1.65; }}
  h1 {{ font-size: 28px; margin-bottom: 6px; color: #ffffff; }}
  h2 {{ font-size: 18px; margin-top: 26px; color: #93c5fd; border-bottom: 1px solid #1e293b; padding-bottom: 6px; }}
  .sub {{ color: #94a3b8; margin-top: 0; }}
  table {{ width: 100%; border-collapse: collapse; margin: 16px 0; font-size: 14px; }}
  th, td {{ border: 1px solid #1e293b; padding: 9px 12px; text-align: left; }}
  th {{ background: #172554; color: #ffffff; }}
  tr:nth-child(even) td {{ background: #111827; }}
</style>
</head>
<body>
{''.join(body_parts)}
</body>
</html>"""
    out_path.write_text(doc_html, encoding="utf-8")


def _generate_json(spec: Dict[str, Any], out_path: Path) -> None:
    if spec.get("data") is not None:
        out_path.write_text(json.dumps(spec["data"], indent=2, ensure_ascii=False), encoding="utf-8")
        return
    if spec.get("content"):
        try:
            parsed = json.loads(str(spec["content"]))
            out_path.write_text(json.dumps(parsed, indent=2, ensure_ascii=False), encoding="utf-8")
            return
        except json.JSONDecodeError:
            pass
    payload = {k: v for k, v in spec.items() if k not in ("format", "filename")}
    out_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")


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


def _generate_svg(spec: Dict[str, Any], out_path: Path) -> None:
    if spec.get("svg"):
        out_path.write_text(str(spec["svg"]), encoding="utf-8")
    elif spec.get("chart_type") or spec.get("series"):
        out_path.write_text(render_chart_svg(spec), encoding="utf-8")
    elif spec.get("diagram_type") or spec.get("nodes"):
        out_path.write_text(render_diagram_svg(spec), encoding="utf-8")
    else:
        out_path.write_text(render_diagram_svg({"title": spec.get("title", "Diagram")}), encoding="utf-8")


def generate_validated_artifact(
    spec: Dict[str, Any],
    output_dir: Path,
    profile: Optional[DocumentRuleProfile] = None,
) -> Tuple[str, str, str, int, Dict[str, Any], Dict[str, Any]]:
    """
    Applies Document Rules Engine pre-generation repairs, generates the real file,
    validates the actual binary on disk, and returns:
      (file_id, clean_filename, format, size_bytes, validation_report, normalized_spec)
    """
    repaired, repairs = apply_rules_and_repair_spec(spec, profile)
    fmt = str(repaired.get("format") or "pdf").lower().lstrip(".")
    if fmt not in SUPPORTED_OUTPUT_FORMATS:
        raise ValueError(f"Unsupported export format '{fmt}'. Choose from: {', '.join(sorted(SUPPORTED_OUTPUT_FORMATS))}")

    output_dir.mkdir(parents=True, exist_ok=True)
    file_id = str(uuid.uuid4())
    clean_name = sanitize_output_filename(repaired.get("filename") or repaired.get("title") or "document", fmt)
    out_path = output_dir / f"{file_id}.{fmt}"

    normalized = dict(repaired)
    if (
        not normalized.get("sections")
        and not normalized.get("slides")
        and not normalized.get("sheets")
        and not normalized.get("nodes")
        and not normalized.get("series")
        and normalized.get("markdown")
    ):
        derived = _markdown_to_sections(normalized.get("title") or "Document", str(normalized["markdown"]))
        normalized.setdefault("title", derived["title"])
        normalized.setdefault("subtitle", derived["subtitle"])
        normalized["sections"] = derived["sections"]

    if fmt == "docx":
        _generate_docx(normalized, out_path)
    elif fmt == "pdf":
        _generate_pdf(normalized, out_path)
    elif fmt == "pptx":
        _generate_pptx(normalized, out_path)
    elif fmt == "xlsx":
        _generate_xlsx(normalized, out_path)
    elif fmt == "csv":
        _generate_csv(normalized, out_path)
    elif fmt == "html":
        _generate_html(normalized, out_path)
    elif fmt == "json":
        _generate_json(normalized, out_path)
    elif fmt == "md":
        _generate_markdown(normalized, out_path)
    elif fmt == "txt":
        _generate_txt(normalized, out_path)
    elif fmt == "svg":
        _generate_svg(normalized, out_path)

    is_assignment = bool((normalized.get("style") or {}).get("assignment_mode"))
    validation = validate_generated_file(
        out_path, fmt, profile=profile, repairs=repairs, assignment_mode=is_assignment
    )
    if not validation["valid"]:
        try:
            out_path.unlink(missing_ok=True)
        except Exception:
            pass
        raise ValueError("Generated artifact failed validation: " + "; ".join(validation["errors"]))

    return file_id, clean_name, fmt, out_path.stat().st_size, validation, normalized


def generate_document_file(
    spec: Dict[str, Any],
    output_dir: Path,
) -> Tuple[str, str, str, int]:
    """Backwards-compatible wrapper returning (file_id, clean_filename, format, size_bytes)."""
    fid, clean_name, fmt, size_bytes, _, _ = generate_validated_artifact(spec, output_dir)
    return fid, clean_name, fmt, size_bytes
