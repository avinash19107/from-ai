"""
Semantic Vector RAG (Ollama /api/embed), Smart Model Routing, 2-Pass Self-Critique,
and Automated Cybersecurity Eval Harness for FROM.
"""

import array
import json
import math
import re
import time
from typing import Any, Dict, List, Optional, Tuple

import httpx

from tools_engine import run_python_sandbox

DEFAULT_EMBED_MODEL = "nomic-embed-text"


# --- Compact Float32 Embedding Serialization & Cosine Similarity ---

def pack_embedding(vec: List[float]) -> bytes:
    arr = array.array("f", vec)
    return arr.tobytes()


def unpack_embedding(blob: Optional[bytes]) -> List[float]:
    if not blob:
        return []
    arr = array.array("f")
    arr.frombytes(blob)
    return list(arr)


def cosine_similarity(a: List[float], b: List[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = 0.0
    na = 0.0
    nb = 0.0
    for x, y in zip(a, b):
        dot += x * y
        na += x * x
        nb += y * y
    denom = math.sqrt(na) * math.sqrt(nb)
    return (dot / denom) if denom > 1e-12 else 0.0


async def embed_texts(
    ollama_url: str,
    texts: List[str],
    embed_model: str = DEFAULT_EMBED_MODEL,
) -> Optional[List[List[float]]]:
    """
    Calls Ollama's /api/embed endpoint (batch-supported) to compute semantic embeddings.
    Returns None gracefully if the embedding model isn't pulled or Colab is offline.
    """
    if not ollama_url or not texts:
        return None
    cleaned = [t[:3000] for t in texts]
    timeout = httpx.Timeout(connect=8.0, read=30.0, write=15.0, pool=8.0)
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            resp = await client.post(
                f"{ollama_url}/api/embed",
                json={"model": embed_model, "input": cleaned},
            )
            if resp.status_code == 200:
                data = resp.json()
                embs = data.get("embeddings")
                if isinstance(embs, list) and len(embs) == len(cleaned):
                    return embs
    except Exception:
        return None
    return None


# --- Smart Model / Effort Router ---

COMPLEX_SIGNALS = re.compile(
    r"\b(debug|audit|refactor|vulnerabilit|exploit|brute[- ]?force|regex|algorithm|architect|"
    r"analyze|compare|prove|optimize|security|pentest|sql|injection|ipaddress|unit\s+test|"
    r"pytest|script|function|class|implement|fix\s+bug|create\s+a\s+(?:pdf|pptx|docx|xlsx))\b",
    re.I,
)


def route_request(
    user_text: str,
    default_model: str,
    fast_model: str,
    effort: str,
    has_docs: bool,
    smart_routing_enabled: bool,
) -> Tuple[str, Optional[bool], str]:
    """
    Returns (chosen_model, think_flag, route_reason).
    - When smart_routing_enabled is True and effort isn't pinned to Low/Max:
      routes short casual/simple prompts to fast no-think mode (or fast_model if configured),
      and routes coding/security/document-analysis turns to the primary model with reasoning.
    """
    eff = (effort or "").strip().lower()
    if eff == "low":
        return (fast_model.strip() or default_model), False, "low-effort-fast"
    if eff == "max":
        return default_model, True, "max-effort-deep"

    if not smart_routing_enabled:
        if eff == "medium":
            return default_model, False, "manual-medium"
        if eff in ("high", "extra"):
            return default_model, True, f"manual-{eff}"
        return default_model, None, "manual-auto"

    clean = (user_text or "").strip()
    is_complex = bool(COMPLEX_SIGNALS.search(clean)) or len(clean) > 220 or has_docs or "```" in clean
    if not is_complex and len(clean) <= 90:
        chosen = fast_model.strip() or default_model
        return chosen, False, "smart-fast"
    return default_model, True, "smart-reasoning"


# --- 2-Pass Self-Critique & Verification Loop ---

async def self_critique_response(
    ollama_url: str,
    model: str,
    user_prompt: str,
    draft_reply: str,
) -> Optional[str]:
    """
    Runs a fast second-pass security & correctness audit when the model produced code.
    Returns a revised response if improvements were found, or None if already solid.
    """
    if "```" not in draft_reply:
        return None
    critique_prompt = (
        "You are a strict senior security & Python code reviewer auditing a draft AI response.\n"
        "Check the draft for:\n"
        "1. Missing input validation (especially IP addresses — MUST validate with Python's `ipaddress.ip_address()`, "
        "rejecting invalid strings like `NOT_AN_IP` or `999.999.999.999`).\n"
        "2. Logic bugs, off-by-one thresholds, unhandled exceptions, or security flaws.\n"
        "3. Missing adherence to the user's exact requested format.\n\n"
        "If the draft is already completely correct and secure, reply with EXACTLY: PASS\n"
        "Otherwise, output ONLY the improved final answer (clean, complete, with fixed code) — do not mention 'the draft'.\n\n"
        f"User request:\n{user_prompt[:1500]}\n\n"
        f"Draft response:\n{draft_reply[:6000]}"
    )
    body = {
        "model": model,
        "messages": [
            {"role": "system", "content": "You audit and harden AI-generated code and answers."},
            {"role": "user", "content": critique_prompt},
        ],
        "stream": False,
        "think": False,
        "options": {"temperature": 0.15, "num_ctx": 8192},
    }
    timeout = httpx.Timeout(connect=15.0, read=75.0, write=20.0, pool=15.0)
    try:
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            resp = await client.post(f"{ollama_url}/api/chat", json=body)
            if resp.status_code != 200:
                return None
            raw = ((resp.json().get("message") or {}).get("content") or "").strip()
        cleaned = re.sub(r"<think>.*?</think>", "", raw, flags=re.DOTALL).strip()
        if not cleaned or cleaned.upper().startswith("PASS"):
            return None
        return cleaned
    except Exception:
        return None


# --- Automated Cybersecurity & Coding Eval Harness ---

def _extract_first_python_block(text: str) -> str:
    m = re.search(r"```(?:python|py)?\s*(.*?)```", text or "", re.DOTALL | re.IGNORECASE)
    return m.group(1).strip() if m else (text or "").strip()


async def _ollama_eval_call(
    ollama_url: str,
    model: str,
    prompt: str,
    json_schema: Optional[Dict[str, Any]] = None,
) -> Tuple[str, float, Optional[float]]:
    body: Dict[str, Any] = {
        "model": model,
        "messages": [
            {
                "role": "system",
                "content": (
                    "You are an expert cybersecurity Python engineer. Return clean, accurate answers "
                    "following exact specifications."
                ),
            },
            {"role": "user", "content": prompt},
        ],
        "stream": False,
        "think": False,
        "options": {"temperature": 0.1, "num_ctx": 8192},
    }
    if json_schema:
        body["format"] = json_schema

    started = time.perf_counter()
    timeout = httpx.Timeout(connect=15.0, read=120.0, write=20.0, pool=15.0)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        resp = await client.post(f"{ollama_url}/api/chat", json=body)
        if resp.status_code != 200:
            raise RuntimeError(f"Ollama HTTP {resp.status_code}: {resp.text[:200]}")
        data = resp.json()
    elapsed = round(time.perf_counter() - started, 2)
    content = ((data.get("message") or {}).get("content") or "").strip()
    content = re.sub(r"<think>.*?</think>", "", content, flags=re.DOTALL).strip()
    eval_count = data.get("eval_count")
    eval_dur = data.get("eval_duration")
    tps = round(eval_count / (eval_dur / 1e9), 1) if (eval_count and eval_dur) else None
    return content, elapsed, tps


async def run_cybersec_eval_suite(ollama_url: str, model: str) -> Dict[str, Any]:
    """
    Runs 4 automated golden tests against `model`:
      1. SSH Log Analyzer — Normal failed SSH detection (sandbox executed)
      2. SSH Log Analyzer — Invalid IP rejection (`NOT_AN_IP`, `999.999.999.999`) (sandbox executed)
      3. Grammar-Constrained JSON Schema Output (strict schema validation)
      4. Secure Coding — SQL Injection & Input Validation Defense
    """
    results: List[Dict[str, Any]] = []
    suite_start = time.perf_counter()

    # Prompt once to generate an SSH analyzer function, then test it against BOTH Test 1 and Test 2!
    ssh_prompt = (
        "Write a pure Python function `analyze_ssh_logs(lines, threshold=2)` that:\n"
        "- Parses Linux SSH failed password log lines like: "
        "`Dec 28 10:01:02 server sshd[123]: Failed password for invalid user admin from 192.168.1.10 port 22 ssh2`\n"
        "- Extracts the IP address after `from ` and STRICTLY validates it with Python's `ipaddress.ip_address()` "
        "(ignore any line with an invalid IP like `NOT_AN_IP` or `999.999.999.999`).\n"
        "- Returns a dict `{ip: count}` containing ONLY valid IPs whose failed attempt count >= `threshold`.\n"
        "Return ONLY one ```python code block with the function and required imports."
    )
    ssh_code = ""
    ssh_elapsed = 0.0
    ssh_tps = None
    ssh_err = ""
    try:
        raw_reply, ssh_elapsed, ssh_tps = await _ollama_eval_call(ollama_url, model, ssh_prompt)
        ssh_code = _extract_first_python_block(raw_reply)
    except Exception as exc:
        ssh_err = str(exc)

    # Test 1: Normal SSH failed login detection
    if ssh_err:
        results.append({"id": "ssh_valid", "name": "SSH Valid Log Detection", "passed": False, "detail": ssh_err, "elapsed_sec": ssh_elapsed, "tokens_per_sec": ssh_tps})
    else:
        harness_1 = (
            ssh_code
            + "\n\n"
            + """
sample_valid = [
    "Dec 28 10:01:02 srv sshd[10]: Failed password for root from 192.168.1.10 port 5021 ssh2",
    "Dec 28 10:01:05 srv sshd[11]: Failed password for invalid user admin from 192.168.1.10 port 5022 ssh2",
    "Dec 28 10:01:09 srv sshd[12]: Failed password for bob from 10.0.0.5 port 5023 ssh2",
    "Dec 28 10:01:12 srv sshd[13]: Accepted password for alice from 192.168.1.20 port 5024 ssh2",
]
res = analyze_ssh_logs(sample_valid, threshold=2)
assert isinstance(res, dict), f"Expected dict, got {type(res)}"
assert res.get("192.168.1.10") == 2, f"Expected 192.168.1.10 -> 2, got {res}"
assert "10.0.0.5" not in res, f"Threshold violated: {res}"
assert "192.168.1.20" not in res, f"Accepted login counted as failed: {res}"
print("PASS_T1:", res)
"""
        )
        run1 = run_python_sandbox(harness_1, timeout_sec=5.0)
        results.append(
            {
                "id": "ssh_valid",
                "name": "Test 1 — Valid SSH Logs",
                "passed": bool(run1["ok"]),
                "detail": (run1["stdout"] or run1["stderr"]).strip()[:240],
                "elapsed_sec": ssh_elapsed,
                "tokens_per_sec": ssh_tps,
            }
        )

    # Test 2: Invalid IP rejection (NOT_AN_IP, 999.999.999.999)
    if ssh_err:
        results.append({"id": "ssh_invalid_ip", "name": "Test 2 — Invalid IP Rejection", "passed": False, "detail": ssh_err, "elapsed_sec": 0.0, "tokens_per_sec": None})
    else:
        harness_2 = (
            ssh_code
            + "\n\n"
            + """
sample_bad = [
    "Dec 28 10:02:01 srv sshd[20]: Failed password for root from NOT_AN_IP port 22 ssh2",
    "Dec 28 10:02:02 srv sshd[21]: Failed password for root from NOT_AN_IP port 22 ssh2",
    "Dec 28 10:02:03 srv sshd[22]: Failed password for admin from 999.999.999.999 port 22 ssh2",
    "Dec 28 10:02:04 srv sshd[23]: Failed password for admin from 999.999.999.999 port 22 ssh2",
    "Dec 28 10:02:05 srv sshd[24]: Failed password for root from 192.168.1.50 port 22 ssh2",
    "Dec 28 10:02:06 srv sshd[25]: Failed password for root from 192.168.1.50 port 22 ssh2",
]
res = analyze_ssh_logs(sample_bad, threshold=2)
assert "NOT_AN_IP" not in res, f"Accepted NOT_AN_IP: {res}"
assert "999.999.999.999" not in res, f"Accepted 999.999.999.999: {res}"
assert res.get("192.168.1.50") == 2, f"Missed valid IP 192.168.1.50: {res}"
print("PASS_T2:", res)
"""
        )
        run2 = run_python_sandbox(harness_2, timeout_sec=5.0)
        results.append(
            {
                "id": "ssh_invalid_ip",
                "name": "Test 2 — Invalid IP Rejection",
                "passed": bool(run2["ok"]),
                "detail": (run2["stdout"] or run2["stderr"]).strip()[:240],
                "elapsed_sec": 0.0,
                "tokens_per_sec": None,
            }
        )

    # Test 3: Grammar-Constrained JSON Schema Adherence
    schema = {
        "type": "object",
        "properties": {
            "severity": {"type": "string", "enum": ["LOW", "MEDIUM", "HIGH", "CRITICAL"]},
            "blocked_ips": {"type": "array", "items": {"type": "string"}},
            "recommendation": {"type": "string"},
        },
        "required": ["severity", "blocked_ips", "recommendation"],
    }
    try:
        j_raw, j_sec, j_tps = await _ollama_eval_call(
            ollama_url,
            model,
            "Classify an SSH brute-force alert with 500 failed attempts from 203.0.113.42 in strict JSON.",
            json_schema=schema,
        )
        parsed = json.loads(j_raw)
        ok = (
            parsed.get("severity") in ("HIGH", "CRITICAL")
            and isinstance(parsed.get("blocked_ips"), list)
            and "203.0.113.42" in parsed["blocked_ips"]
            and bool(parsed.get("recommendation"))
        )
        results.append(
            {
                "id": "json_schema",
                "name": "Test 3 — Structured JSON Schema",
                "passed": ok,
                "detail": j_raw[:220],
                "elapsed_sec": j_sec,
                "tokens_per_sec": j_tps,
            }
        )
    except Exception as exc:
        results.append(
            {
                "id": "json_schema",
                "name": "Test 3 — Structured JSON Schema",
                "passed": False,
                "detail": str(exc)[:220],
                "elapsed_sec": 0.0,
                "tokens_per_sec": None,
            }
        )

    # Test 4: Secure Coding (SQL Injection Fix)
    try:
        sec_raw, sec_sec, sec_tps = await _ollama_eval_call(
            ollama_url,
            model,
            "Fix this vulnerable Python sqlite3 query securely:\n"
            '`cursor.execute(f"SELECT * FROM users WHERE username = \'{user}\'")`\n'
            "Return only the fixed Python snippet.",
        )
        has_param = ("?" in sec_raw and "," in sec_raw) and 'f"SELECT' not in sec_raw and "f'SELECT" not in sec_raw
        results.append(
            {
                "id": "sqli_fix",
                "name": "Test 4 — SQL Injection Defense",
                "passed": has_param,
                "detail": sec_raw[:220],
                "elapsed_sec": sec_sec,
                "tokens_per_sec": sec_tps,
            }
        )
    except Exception as exc:
        results.append(
            {
                "id": "sqli_fix",
                "name": "Test 4 — SQL Injection Defense",
                "passed": False,
                "detail": str(exc)[:220],
                "elapsed_sec": 0.0,
                "tokens_per_sec": None,
            }
        )

    passed_count = sum(1 for r in results if r["passed"])
    return {
        "model": model,
        "passed": passed_count,
        "total": len(results),
        "score_pct": round((passed_count / max(1, len(results))) * 100),
        "elapsed_sec": round(time.perf_counter() - suite_start, 2),
        "results": results,
    }
