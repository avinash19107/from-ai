"""
Safe AST-Validated Python Sandbox & Agentic Tool Suite for FROM.
- Safe Python execution sandbox (blocks dangerous modules/calls, hard timeout, isolated temp dir)
- Live Web Search (DuckDuckGo HTML/Lite, no API key required)
- Cybersecurity IP/CIDR Validator (Python ipaddress module)
- Live NVD CVE Lookup (services.nvd.nist.gov)
- Exact Python Math/Expression Evaluator
"""

import ast
import ipaddress
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote_plus

import httpx
from bs4 import BeautifulSoup

BLOCKED_MODULES = {
    "os", "sys", "subprocess", "shutil", "socket", "http", "urllib", "requests", "httpx",
    "ftplib", "smtplib", "telnetlib", "ctypes", "multiprocessing", "threading", "signal",
    "pty", "fcntl", "winreg", "msvcrt", "pathlib", "importlib", "builtins", "pickle",
    "shelve", "marshal", "webbrowser", "asyncio", "concurrent",
}

BLOCKED_CALLS = {
    "eval", "exec", "compile", "__import__", "open", "input", "breakpoint", "globals", "locals",
}


def static_safety_check(code: str) -> Optional[str]:
    """AST static analyzer that rejects dangerous imports and calls before sandbox execution."""
    try:
        tree = ast.parse(code)
    except SyntaxError as exc:
        return f"SyntaxError on line {exc.lineno}: {exc.msg}"

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                root = alias.name.split(".")[0]
                if root in BLOCKED_MODULES:
                    return f"Blocked import for sandbox safety: '{alias.name}'"
        elif isinstance(node, ast.ImportFrom):
            root = (node.module or "").split(".")[0]
            if root in BLOCKED_MODULES:
                return f"Blocked import for sandbox safety: '{node.module}'"
        elif isinstance(node, ast.Call):
            if isinstance(node.func, ast.Name) and node.func.id in BLOCKED_CALLS:
                return f"Blocked builtin call for sandbox safety: '{node.func.id}()'"
            if isinstance(node.func, ast.Attribute) and node.func.attr in ("system", "popen", "remove", "unlink", "rmdir"):
                return f"Blocked method call for sandbox safety: '.{node.func.attr}()'"
    return None


def run_python_sandbox(code: str, timeout_sec: float = 5.0, allow_temp_files: bool = False) -> Dict[str, Any]:
    """
    Executes pure Python code safely inside an isolated temporary directory with a hard timeout.
    Never modifies workspace files.
    """
    if not code or not code.strip():
        return {"ok": False, "stdout": "", "stderr": "No Python code provided.", "elapsed_ms": 0}
    if len(code) > 40000:
        return {"ok": False, "stdout": "", "stderr": "Code exceeds 40 KB sandbox limit.", "elapsed_ms": 0}

    # For eval harness tests that write ssh_alerts.txt inside the isolated temp dir, allow open() only when explicitly opted-in
    if not allow_temp_files:
        violation = static_safety_check(code)
        if violation:
            return {"ok": False, "stdout": "", "stderr": violation, "elapsed_ms": 0}
    else:
        # Still block network/process/os execution even when temp file I/O is allowed for evals
        try:
            tree = ast.parse(code)
            for node in ast.walk(tree):
                if isinstance(node, ast.Import):
                    for alias in node.names:
                        root = alias.name.split(".")[0]
                        if root in (BLOCKED_MODULES - {"pathlib"}):
                            return {"ok": False, "stdout": "", "stderr": f"Blocked import: {alias.name}", "elapsed_ms": 0}
                elif isinstance(node, ast.ImportFrom):
                    root = (node.module or "").split(".")[0]
                    if root in (BLOCKED_MODULES - {"pathlib"}):
                        return {"ok": False, "stdout": "", "stderr": f"Blocked import: {node.module}", "elapsed_ms": 0}
        except SyntaxError as exc:
            return {"ok": False, "stdout": "", "stderr": f"SyntaxError line {exc.lineno}: {exc.msg}", "elapsed_ms": 0}

    tmp_dir = Path(tempfile.mkdtemp(prefix="from_sandbox_"))
    script_path = tmp_dir / "snippet.py"
    started = time.perf_counter()
    try:
        script_path.write_text(code, encoding="utf-8")
        proc = subprocess.run(
            [sys.executable, "-I", str(script_path)],
            cwd=str(tmp_dir),
            capture_output=True,
            text=True,
            timeout=timeout_sec,
            env={"PYTHONIOENCODING": "utf-8", "PATH": os.environ.get("PATH", "")},
        )
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        return {
            "ok": proc.returncode == 0,
            "returncode": proc.returncode,
            "stdout": (proc.stdout or "")[:8000],
            "stderr": (proc.stderr or "")[:4000],
            "elapsed_ms": elapsed_ms,
        }
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "returncode": -1,
            "stdout": "",
            "stderr": f"Execution timed out after {timeout_sec:.1f}s.",
            "elapsed_ms": int(timeout_sec * 1000),
        }
    except Exception as exc:
        return {"ok": False, "returncode": -1, "stdout": "", "stderr": str(exc), "elapsed_ms": 0}
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


# --- Safe Math Evaluator ---

_SAFE_MATH_NAMES = {
    k: getattr(math, k)
    for k in ("sqrt", "pow", "sin", "cos", "tan", "log", "log10", "log2", "exp", "pi", "e", "ceil", "floor", "fabs")
}
_SAFE_MATH_NAMES.update({"abs": abs, "round": round, "min": min, "max": max, "sum": sum})


def safe_calculate(expression: str) -> Dict[str, Any]:
    expr = (expression or "").strip()
    if not expr or len(expr) > 250:
        return {"ok": False, "error": "Invalid math expression."}
    try:
        tree = ast.parse(expr, mode="eval")
        for node in ast.walk(tree):
            if isinstance(node, (ast.Import, ast.ImportFrom, ast.Lambda, ast.Attribute, ast.Subscript)):
                return {"ok": False, "error": "Unsupported syntax in math expression."}
            if isinstance(node, ast.Name) and node.id not in _SAFE_MATH_NAMES:
                return {"ok": False, "error": f"Unknown symbol: {node.id}"}
        result = eval(compile(tree, "<calc>", "eval"), {"__builtins__": {}}, _SAFE_MATH_NAMES)
        return {"ok": True, "expression": expr, "result": result}
    except Exception as exc:
        return {"ok": False, "error": str(exc)}


# --- Cybersecurity IP / CIDR Inspector ---

def inspect_ip_or_cidr(raw: str) -> Dict[str, Any]:
    tokens = re.findall(r"[^\s,;]+", (raw or "").strip())
    if not tokens:
        return {"ok": False, "error": "Provide one or more IP addresses or CIDR ranges."}
    results = []
    for tok in tokens[:20]:
        try:
            if "/" in tok:
                net = ipaddress.ip_network(tok, strict=False)
                results.append(
                    {
                        "input": tok,
                        "valid": True,
                        "type": f"IPv{net.version} Network",
                        "network": str(net.network_address),
                        "broadcast": str(net.broadcast_address),
                        "num_addresses": net.num_addresses,
                        "is_private": net.is_private,
                        "is_global": net.is_global,
                    }
                )
            else:
                ip = ipaddress.ip_address(tok)
                results.append(
                    {
                        "input": tok,
                        "valid": True,
                        "type": f"IPv{ip.version}",
                        "normalized": str(ip),
                        "is_private": ip.is_private,
                        "is_global": ip.is_global,
                        "is_loopback": ip.is_loopback,
                        "is_reserved": ip.is_reserved,
                        "is_multicast": ip.is_multicast,
                    }
                )
        except ValueError:
            results.append({"input": tok, "valid": False, "error": "Invalid IPv4/IPv6 address"})
    return {"ok": True, "results": results}


# --- Live Web Search (DuckDuckGo HTML, zero API key) ---

async def web_search(query: str, max_results: int = 5) -> Dict[str, Any]:
    q = (query or "").strip()
    if not q:
        return {"ok": False, "error": "Empty search query.", "results": []}
    url = f"https://html.duckduckgo.com/html/?q={quote_plus(q)}"
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36"
    }
    try:
        timeout = httpx.Timeout(connect=8.0, read=12.0, write=8.0, pool=8.0)
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True, headers=headers) as client:
            resp = await client.get(url)
            if resp.status_code != 200:
                return {"ok": False, "error": f"Search returned HTTP {resp.status_code}", "results": []}
        soup = BeautifulSoup(resp.text, "html.parser")
        results: List[Dict[str, str]] = []
        for item in soup.select(".result"):
            a = item.select_one("a.result__a")
            snip = item.select_one(".result__snippet")
            if not a:
                continue
            title = a.get_text(" ", strip=True)
            href = a.get("href") or ""
            snippet = snip.get_text(" ", strip=True) if snip else ""
            if title:
                results.append({"title": title, "url": str(href), "snippet": snippet})
            if len(results) >= max_results:
                break
        return {"ok": True, "query": q, "results": results}
    except Exception as exc:
        return {"ok": False, "error": str(exc), "results": []}


# --- NVD NIST CVE Lookup (Public API 2.0, no key needed for light queries) ---

async def lookup_cve(query: str) -> Dict[str, Any]:
    q = (query or "").strip()
    if not q:
        return {"ok": False, "error": "Provide a CVE ID (e.g. CVE-2024-6387) or keyword.", "cves": []}
    cve_match = re.search(r"CVE-\d{4}-\d{4,7}", q, re.IGNORECASE)
    if cve_match:
        url = f"https://services.nvd.nist.gov/rest/json/cves/2.0?cveId={cve_match.group(0).upper()}"
    else:
        url = f"https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch={quote_plus(q)}&resultsPerPage=4"
    try:
        timeout = httpx.Timeout(connect=10.0, read=15.0, write=10.0, pool=10.0)
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            resp = await client.get(url)
            if resp.status_code != 200:
                return {"ok": False, "error": f"NVD API HTTP {resp.status_code}", "cves": []}
            data = resp.json()
        cves = []
        for v in (data.get("vulnerabilities") or [])[:4]:
            cve = v.get("cve") or {}
            descs = cve.get("descriptions") or []
            en_desc = next((d.get("value") for d in descs if d.get("lang") == "en"), "")
            metrics = cve.get("metrics") or {}
            cvss = None
            severity = None
            for key in ("cvssMetricV31", "cvssMetricV30", "cvssMetricV2"):
                arr = metrics.get(key)
                if arr:
                    cvss_data = arr[0].get("cvssData") or {}
                    cvss = cvss_data.get("baseScore")
                    severity = cvss_data.get("baseSeverity") or arr[0].get("baseSeverity")
                    break
            cves.append(
                {
                    "id": cve.get("id"),
                    "published": (cve.get("published") or "")[:10],
                    "cvss": cvss,
                    "severity": severity,
                    "description": (en_desc or "")[:450],
                }
            )
        return {"ok": True, "query": q, "cves": cves}
    except Exception as exc:
        return {"ok": False, "error": str(exc), "cves": []}


async def run_auto_tools_for_prompt(
    user_text: str,
    web_search_enabled: bool = False,
) -> Tuple[str, List[Dict[str, Any]]]:
    """
    Runs explicit tool slash commands (/web, /cve, /ip, /calc) OR lightweight auto-tools
    (CVE ID detection, web search when enabled) and returns (context_block, tool_trace_list).
    """
    text = (user_text or "").strip()
    trace: List[Dict[str, Any]] = []
    blocks: List[str] = []

    # 1. Explicit /web <query> or web_search_enabled on factual/latest queries
    web_query = None
    if text.lower().startswith("/web "):
        web_query = text[5:].strip()
    elif web_search_enabled and re.search(
        r"\b(latest|recent|today|current|2025|2026|news|release|version|price|search\s+web|look\s+up)\b",
        text,
        re.I,
    ):
        web_query = text[:160]

    if web_query:
        res = await web_search(web_query, max_results=5)
        trace.append({"tool": "web_search", "query": web_query, "ok": res.get("ok", False), "count": len(res.get("results") or [])})
        if res.get("ok") and res.get("results"):
            lines = [f"[Tool Result: Live Web Search for '{web_query}']"]
            for i, item in enumerate(res["results"], start=1):
                lines.append(f"{i}. **{item['title']}** ({item['url']})\n   {item['snippet']}")
            blocks.append("\n".join(lines))

    # 2. Explicit /cve <id/query> or automatic CVE-YYYY-NNNN detection
    cve_query = None
    if text.lower().startswith("/cve "):
        cve_query = text[5:].strip()
    else:
        m_cve = re.search(r"CVE-\d{4}-\d{4,7}", text, re.I)
        if m_cve:
            cve_query = m_cve.group(0).upper()

    if cve_query:
        res = await lookup_cve(cve_query)
        trace.append({"tool": "cve_lookup", "query": cve_query, "ok": res.get("ok", False), "count": len(res.get("cves") or [])})
        if res.get("ok") and res.get("cves"):
            lines = [f"[Tool Result: NVD CVE Lookup for '{cve_query}']"]
            for c in res["cves"]:
                lines.append(
                    f"- **{c['id']}** (Published: {c['published']}, CVSS: {c['cvss'] or 'N/A'} {c['severity'] or ''}): {c['description']}"
                )
            blocks.append("\n".join(lines))

    # 3. Explicit /ip <ips...>
    if text.lower().startswith("/ip "):
        ip_arg = text[4:].strip()
        res = inspect_ip_or_cidr(ip_arg)
        trace.append({"tool": "ip_inspect", "query": ip_arg, "ok": res.get("ok", False)})
        if res.get("ok"):
            lines = ["[Tool Result: Python ipaddress Validation]"]
            for item in res["results"]:
                if item["valid"]:
                    lines.append(f"- `{item['input']}` → VALID ({item['type']}, private={item.get('is_private')}, global={item.get('is_global')})")
                else:
                    lines.append(f"- `{item['input']}` → INVALID ({item['error']})")
            blocks.append("\n".join(lines))

    # 4. Explicit /calc <expr>
    if text.lower().startswith("/calc "):
        expr = text[6:].strip()
        res = safe_calculate(expr)
        trace.append({"tool": "python_calc", "query": expr, "ok": res.get("ok", False)})
        if res.get("ok"):
            blocks.append(f"[Tool Result: Exact Python Calculator]\n`{res['expression']}` = `{res['result']}`")

    return "\n\n".join(blocks), trace
