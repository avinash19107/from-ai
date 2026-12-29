import asyncio
import atexit
import hmac
import ipaddress
import json
import os
import re
import shutil
import sqlite3
import threading
import time
import uuid
from collections import defaultdict, deque
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, AsyncGenerator, Dict, List, Optional
from urllib.parse import urlparse

import httpx
from fastapi import Depends, FastAPI, File, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from doc_generator import (
    SUPPORTED_OUTPUT_FORMATS,
    detect_requested_output_format,
    extract_chart_requests,
    extract_diagram_requests,
    extract_doc_requests,
    generate_document_file,
    generate_validated_artifact,
    strip_doc_blocks,
)
from doc_rules_engine import (
    DocumentRuleProfile,
    EXISTING_FROM_DOC_RULES,
    build_rules_prompt,
    detect_requested_formats,
    extract_rule_profile,
)
from skills_registry import (
    activate_skills,
    build_skills_prompt_block,
    list_skills,
)
from document_engine import (
    chunk_sections,
    ocr_base64_image,
    process_uploaded_bytes,
    select_document_context,
)
from image_engine import (
    extract_image_prompt,
    generate_image_single_gpu,
)
from rag_and_eval import (
    DEFAULT_EMBED_MODEL,
    embed_texts,
    pack_embedding,
    route_request,
    run_cybersec_eval_suite,
    self_critique_response,
    unpack_embedding,
)
from tools_engine import (
    inspect_ip_or_cidr,
    lookup_cve,
    run_auto_tools_for_prompt,
    run_python_sandbox,
    safe_calculate,
    web_search,
)

BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("FROM_DATA_DIR") or (BASE_DIR / "data")).resolve()
GENERATED_DIR = DATA_DIR / "generated"
UPLOADS_DIR = DATA_DIR / "uploads"
STATIC_DIR = BASE_DIR / "static"
DRIVE_DB_PATH = DATA_DIR / "from_chat.db"

# On Google Colab Drive FUSE mounts, running SQLite directly on /content/drive takes 3-25 SECONDS per query!
# Instead, run active SQLite on local NVMe SSD (/tmp/from_ai_fast) for <1ms queries and atomically sync to Drive in background.
_USE_LOCAL_DB_MIRROR = "/content/drive" in str(DATA_DIR).replace("\\", "/") or os.environ.get("FROM_FAST_SQLITE") == "1"
if _USE_LOCAL_DB_MIRROR:
    _FAST_DB_DIR = Path("/tmp/from_ai_fast")
    _FAST_DB_DIR.mkdir(parents=True, exist_ok=True)
    DB_PATH = _FAST_DB_DIR / "from_chat.db"
else:
    DB_PATH = DRIVE_DB_PATH

DATA_DIR.mkdir(parents=True, exist_ok=True)
GENERATED_DIR.mkdir(parents=True, exist_ok=True)
UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
STATIC_DIR.mkdir(parents=True, exist_ok=True)

_SYNC_LOCK = threading.Lock()
_SYNC_TIMER: Optional[threading.Timer] = None
_DB_DIRTY = False

DOC_META_COLS = (
    "id, conversation_id, message_id, filename, extension, mime_type, size_bytes, "
    "file_kind, summary_label, metadata_json, preview_text, ocr_used, warnings_json, total_tokens, created_at"
)


def _sync_db_to_drive_now() -> None:
    global _DB_DIRTY
    if not _USE_LOCAL_DB_MIRROR or not DB_PATH.is_file():
        return
    with _SYNC_LOCK:
        _DB_DIRTY = False
        tmp_path = DATA_DIR / "from_chat.db.sync_tmp"
        src = None
        dst = None
        try:
            src = sqlite3.connect(DB_PATH, timeout=15.0)
            dst = sqlite3.connect(tmp_path, timeout=15.0)
            src.backup(dst)
            dst.close()
            dst = None
            src.close()
            src = None
            os.replace(tmp_path, DRIVE_DB_PATH)
        except Exception:
            try:
                if tmp_path.exists():
                    tmp_path.unlink()
            except Exception:
                pass
        finally:
            if dst is not None:
                try:
                    dst.close()
                except Exception:
                    pass
            if src is not None:
                try:
                    src.close()
                except Exception:
                    pass


def _schedule_drive_sync() -> None:
    global _SYNC_TIMER, _DB_DIRTY
    if not _USE_LOCAL_DB_MIRROR:
        return
    _DB_DIRTY = True
    if _SYNC_TIMER is not None and _SYNC_TIMER.is_alive():
        return
    t = threading.Timer(1.5, _sync_db_to_drive_now)
    t.daemon = True
    _SYNC_TIMER = t
    t.start()


atexit.register(_sync_db_to_drive_now)

_VISION_CACHE: Dict[str, bool] = {}

DOC_GEN_SYSTEM_INSTRUCTIONS = (
    "[Output Formatting & Document Generation Rules]\n"
    "1. Strictly match the user's requested output format (e.g., Markdown table, JSON, CSV, bullet points, "
    "numbered list, code-only, or a downloadable file).\n"
    "2. ONLY when the user asks to create, generate, export, convert, or revise a downloadable file "
    "(PowerPoint .pptx, Word .docx, PDF .pdf, Excel .xlsx, Markdown .md, or Text .txt), include ONE fenced "
    "block tagged ```from-doc containing valid JSON:\n"
    "```from-doc\n"
    '{"format":"pptx|docx|pdf|xlsx|md|txt","filename":"report","title":"Title","subtitle":"Subtitle",'
    '"sections":[{"heading":"Section","paragraphs":["..."],"bullets":["..."],"table":{"headers":["Col1","Col2"],"rows":[["a","b"]]}}],'
    '"slides":[{"title":"Slide Title","bullets":["..."],"notes":"..."}],'
    '"sheets":[{"name":"Sheet1","headers":["Col1","Col2"],"rows":[["a","b"]]}]}\n'
    "```\n"
    "Keep JSON strictly valid (double quotes, no trailing commas) and briefly describe what you created outside the block."
)

DEFAULT_MODEL = "qwen3.5:9b-q4_K_M"
DEFAULT_SAVED_MODELS = [
    {"name": "qwen3.5:9b-q4_K_M", "tag": "Primary"},
    {"name": "deepseek-r1:8b", "tag": "Reasoning"},
]
# Ensures strictly ONE heavy GPU workload (Ollama chat OR SDXL-Turbo image gen) runs on T4 at a time
_GPU_LOCK = asyncio.Lock()
# Passkey required to use private Colab GPU models (Qwen 3.5, DeepSeek R1, /image)
COLAB_LOCK_KEY = os.environ.get("COLAB_LOCK_KEY", "1234").strip()
DEFAULT_SETTINGS: Dict[str, str] = {
    "ollama_url": "http://127.0.0.1:11434",
    "default_model": DEFAULT_MODEL,
    "saved_models": json.dumps(DEFAULT_SAVED_MODELS),
    "temperature": "0.6",
    "top_p": "0.9",
    "num_ctx": "16384",
    "think_mode": "auto",  # auto | on | off
    "memory_enabled": "true",
    "auto_compact_enabled": "true",
    "compact_threshold": "0.72",
    "web_search_enabled": "false",
    "self_critique_enabled": "false",
    "smart_routing_enabled": "false",
    "fast_model": "",
    "embed_model": DEFAULT_EMBED_MODEL,
}

PRESETS: List[Dict[str, str]] = [
    {
        "id": "cybersec-coder",
        "name": "Cybersecurity Coder",
        "badge": "CyberSec",
        "description": "Secure Python tooling with strict ipaddress validation and edge-case tests.",
        "system_prompt": (
            "You are an expert cybersecurity Python engineer assisting with log analysis and defensive security tools.\n"
            "1. Always perform strict input validation (e.g., validate IPv4/IPv6 addresses with Python's `ipaddress.ip_address()`, "
            "never accept invalid strings like `NOT_AN_IP` or `999.999.999.999`).\n"
            "2. Handle malformed log lines, missing fields, and edge cases safely without crashing.\n"
            "3. Avoid command injection, path traversal, and unsafe regex backtracking.\n"
            "4. Include concise unit tests covering normal, boundary, and malformed inputs."
        ),
    },
    {
        "id": "code-auditor",
        "name": "Code Auditor & Debugger",
        "badge": "Audit",
        "description": "Finds validation gaps, regex bugs, and security flaws in Python scripts.",
        "system_prompt": (
            "You are a meticulous security code reviewer and Python debugger. "
            "Inspect the user's code for logic bugs, missing input validation (such as unvalidated IPs), "
            "security vulnerabilities, and edge-case failures. Explain each issue clearly, show a failing test case, "
            "and provide a clean corrected implementation."
        ),
    },
    {
        "id": "log-analyst",
        "name": "SOC & SSH Log Analyst",
        "badge": "SOC",
        "description": "Analyzes SSH, auth, and firewall logs for brute-force patterns and IOCs.",
        "system_prompt": (
            "You are a SOC analyst specializing in Linux authentication, SSH, and network logs. "
            "Identify brute-force attempts, credential stuffing, invalid usernames, and anomalous spikes, "
            "strictly validate extracted IPs, summarize findings in Markdown tables, and recommend hardening steps."
        ),
    },
    {
        "id": "general",
        "name": "General Assistant",
        "badge": "General",
        "description": "Balanced everyday coding, explanation, and Q&A.",
        "system_prompt": (
            "You are FROM, a helpful, clear, and concise AI assistant. "
            "Format responses cleanly using Markdown and include runnable code examples when helpful."
        ),
    },
]

PRESET_MAP = {p["id"]: p for p in PRESETS}

CONTEXT_CARDS: Dict[str, Dict[str, str]] = {
    "ip-guard": {
        "name": "IP Validation Guard",
        "content": (
            "Mandatory rule: Validate all extracted IP addresses using Python's standard `ipaddress.ip_address()` "
            "module inside a try/except ValueError block. Reject strings like `NOT_AN_IP` and `999.999.999.999`."
        ),
    },
    "ssh-spec": {
        "name": "SSH Analyzer Spec",
        "content": (
            "Project Context — SSH Authentication Log Analyzer:\n"
            "- Detect repeated failed SSH logins\n"
            "- Extract usernames and valid IP addresses only\n"
            "- Count failed attempts per IP\n"
            "- Flag potential brute-force activity above threshold\n"
            "- Write clean report to `ssh_alerts.txt`"
        ),
    },
    "cyber-agent": {
        "name": "CyberSec Reviewer",
        "content": (
            "Act as a senior defensive security reviewer. Check every snippet for OWASP/CWE pitfalls, "
            "log injection, regex edge cases, and add automated pytest-style verification."
        ),
    },
    "colab-env": {
        "name": "Colab T4 Runtime",
        "content": (
            "Runtime context: Google Colab NVIDIA Tesla T4 (16 GB VRAM), Ollama serving `qwen3.5:9b-q4_K_M` "
            "(Q4_K_M quantization). Keep code pure Python standard library where possible."
        ),
    },
}

# Keep references to background memory extraction tasks so GC never cancels them mid-flight
_BACKGROUND_TASKS: set[asyncio.Task] = set()


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


def normalize_ollama_url(url: str) -> str:
    cleaned = (url or "").strip().rstrip("/")
    if not cleaned:
        return ""
    if "://" in cleaned:
        if not cleaned.lower().startswith(("http://", "https://")):
            return cleaned
    elif re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:/|$))", cleaned):
        return cleaned
    else:
        cleaned = "https://" + cleaned
    return cleaned


def validate_safe_ollama_url(url: str) -> str:
    """Blocks SSRF against cloud metadata services (169.254.169.254), internal hosts, and non-HTTP schemes."""
    raw = (url or "").strip()
    if not raw:
        return ""
    if "://" in raw and not raw.lower().startswith(("http://", "https://")):
        raise HTTPException(status_code=400, detail="Invalid Ollama URL scheme; only http:// and https:// are allowed.")
    if not raw.lower().startswith(("http://", "https://")) and re.match(
        r"^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:/|$))", raw
    ):
        raise HTTPException(status_code=400, detail="Invalid Ollama URL scheme.")
    norm = normalize_ollama_url(raw)
    parsed = urlparse(norm)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise HTTPException(status_code=400, detail="Invalid Ollama URL scheme or hostname.")
    if parsed.username or parsed.password:
        raise HTTPException(status_code=400, detail="Credentials are not permitted in Ollama URL.")
    host = parsed.hostname.lower()
    if host in ("metadata.google.internal", "metadata", "169.254.169.254", "0.0.0.0"):
        raise HTTPException(status_code=400, detail="Disallowed target host.")
    if host not in ("127.0.0.1", "localhost", "::1"):
        try:
            ip = ipaddress.ip_address(host)
            if (
                ip.is_link_local
                or ip.is_private
                or ip.is_loopback
                or ip.is_reserved
                or ip.is_multicast
                or ip.is_unspecified
            ):
                raise HTTPException(status_code=400, detail="Private/internal IP addresses are not permitted.")
        except ValueError:
            # Domain hostname: require public FQDN with a dot (blocks single-label internal service names)
            if "." not in host or host.endswith((".internal", ".local", ".localhost", ".lan", ".corp")):
                raise HTTPException(status_code=400, detail="Internal hostnames are not permitted.")
    return norm


# Sliding-window brute-force limiter for Colab access key (max 5 failed attempts per 60s per client IP)
_AUTH_FAILURES: Dict[str, deque] = defaultdict(deque)
_AUTH_LOCK = threading.Lock()
_MAX_AUTH_FAILURES_PER_MIN = 5


def _client_ip(request: Request) -> str:
    fwd = (request.headers.get("cf-connecting-ip") or request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
    if fwd:
        return fwd
    return (request.client.host if request.client else "unknown") or "unknown"


def verify_colab_access_key(provided: str, client_ip: str) -> None:
    if not COLAB_LOCK_KEY:
        return
    now = time.monotonic()
    with _AUTH_LOCK:
        bucket = _AUTH_FAILURES[client_ip]
        while bucket and now - bucket[0] > 60.0:
            bucket.popleft()
        if len(bucket) >= _MAX_AUTH_FAILURES_PER_MIN:
            raise HTTPException(
                status_code=429,
                detail="Too many failed unlock attempts. Please wait 60 seconds and try again.",
            )

    if not hmac.compare_digest((provided or "").strip(), COLAB_LOCK_KEY):
        with _AUTH_LOCK:
            _AUTH_FAILURES[client_ip].append(now)
        raise HTTPException(
            status_code=403,
            detail="This model is locked. Enter the access key to unlock.",
        )


def require_colab_key(request: Request) -> None:
    provided = request.headers.get("x-colab-key") or ""
    verify_colab_access_key(provided, _client_ip(request))


def estimate_tokens(text: str) -> int:
    if not text:
        return 0
    return max(1, int(len(text) / 3.8) + 1)


def is_truthy(val: Optional[str]) -> bool:
    return str(val or "").strip().lower() in ("1", "true", "yes", "on")


@contextmanager
def get_db():
    conn = sqlite3.connect(DB_PATH, timeout=15.0)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA synchronous = NORMAL;")
    conn.execute("PRAGMA temp_store = MEMORY;")
    conn.execute("PRAGMA cache_size = -16000;")
    before_changes = conn.total_changes
    try:
        yield conn
        wrote = conn.total_changes > before_changes
        conn.commit()
        if wrote:
            _schedule_drive_sync()
    finally:
        conn.close()


def init_db() -> None:
    if _USE_LOCAL_DB_MIRROR and DRIVE_DB_PATH.is_file():
        # Copy Drive DB to fast local SSD once at startup so reads/writes run at <1ms
        if not DB_PATH.is_file() or DRIVE_DB_PATH.stat().st_mtime > DB_PATH.stat().st_mtime:
            try:
                shutil.copy2(DRIVE_DB_PATH, DB_PATH)
            except Exception:
                pass

    with get_db() as conn:
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA synchronous = NORMAL;")
        conn.execute("PRAGMA temp_store = MEMORY;")
        conn.execute("PRAGMA cache_size = -32000;")
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS conversations (
                id TEXT PRIMARY KEY,
                title TEXT NOT NULL,
                model TEXT NOT NULL,
                preset_id TEXT NOT NULL DEFAULT 'cybersec-coder',
                system_prompt TEXT NOT NULL DEFAULT '',
                summary TEXT NOT NULL DEFAULT '',
                summarized_until_rowid INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS messages (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL,
                role TEXT NOT NULL,
                content TEXT NOT NULL,
                thinking TEXT NOT NULL DEFAULT '',
                metrics_json TEXT NOT NULL DEFAULT '{}',
                rating INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS memories (
                id TEXT PRIMARY KEY,
                content TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT 'general',
                source_conversation_id TEXT NOT NULL DEFAULT '',
                pinned INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );

            CREATE TABLE IF NOT EXISTS documents (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL,
                message_id TEXT NOT NULL DEFAULT '',
                filename TEXT NOT NULL,
                extension TEXT NOT NULL,
                mime_type TEXT NOT NULL,
                size_bytes INTEGER NOT NULL,
                file_kind TEXT NOT NULL,
                summary_label TEXT NOT NULL,
                metadata_json TEXT NOT NULL DEFAULT '{}',
                preview_text TEXT NOT NULL DEFAULT '',
                image_b64 TEXT NOT NULL DEFAULT '',
                ocr_used INTEGER NOT NULL DEFAULT 0,
                warnings_json TEXT NOT NULL DEFAULT '[]',
                total_tokens INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS document_chunks (
                id TEXT PRIMARY KEY,
                document_id TEXT NOT NULL,
                chunk_index INTEGER NOT NULL,
                location TEXT NOT NULL,
                content TEXT NOT NULL,
                tokens INTEGER NOT NULL DEFAULT 0,
                embedding BLOB,
                FOREIGN KEY (document_id) REFERENCES documents(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS eval_runs (
                id TEXT PRIMARY KEY,
                model TEXT NOT NULL,
                passed INTEGER NOT NULL,
                total INTEGER NOT NULL,
                score_pct INTEGER NOT NULL,
                elapsed_sec REAL NOT NULL,
                results_json TEXT NOT NULL,
                created_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages (conversation_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_documents_conv_created ON documents (conversation_id, created_at);
            CREATE INDEX IF NOT EXISTS idx_chunks_doc_idx ON document_chunks (document_id, chunk_index);

            CREATE TABLE IF NOT EXISTS generated_files (
                id TEXT PRIMARY KEY,
                conversation_id TEXT NOT NULL,
                message_id TEXT NOT NULL DEFAULT '',
                filename TEXT NOT NULL,
                format TEXT NOT NULL,
                size_bytes INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL,
                FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
            );

            CREATE INDEX IF NOT EXISTS idx_messages_conv_created
            ON messages(conversation_id, created_at);

            CREATE INDEX IF NOT EXISTS idx_memories_pinned_updated
            ON memories(pinned DESC, updated_at DESC);

            CREATE INDEX IF NOT EXISTS idx_documents_conv
            ON documents(conversation_id, created_at);

            CREATE INDEX IF NOT EXISTS idx_doc_chunks_doc
            ON document_chunks(document_id, chunk_index);

            CREATE INDEX IF NOT EXISTS idx_gen_files_conv
            ON generated_files(conversation_id, created_at);
            """
        )

        # Safe column migrations for existing databases
        msg_cols = {row["name"] for row in conn.execute("PRAGMA table_info(messages)").fetchall()}
        if "rating" not in msg_cols:
            conn.execute("ALTER TABLE messages ADD COLUMN rating INTEGER NOT NULL DEFAULT 0")

        conv_cols = {row["name"] for row in conn.execute("PRAGMA table_info(conversations)").fetchall()}
        if "summary" not in conv_cols:
            conn.execute("ALTER TABLE conversations ADD COLUMN summary TEXT NOT NULL DEFAULT ''")
        if "summarized_until_rowid" not in conv_cols:
            conn.execute(
                "ALTER TABLE conversations ADD COLUMN summarized_until_rowid INTEGER NOT NULL DEFAULT 0"
            )

        doc_cols = {row["name"] for row in conn.execute("PRAGMA table_info(documents)").fetchall()}
        if "message_id" not in doc_cols:
            conn.execute("ALTER TABLE documents ADD COLUMN message_id TEXT NOT NULL DEFAULT ''")
        if "file_path" not in doc_cols:
            conn.execute("ALTER TABLE documents ADD COLUMN file_path TEXT NOT NULL DEFAULT ''")

        gen_cols = {row["name"] for row in conn.execute("PRAGMA table_info(generated_files)").fetchall()}
        if "version" not in gen_cols:
            conn.execute("ALTER TABLE generated_files ADD COLUMN version INTEGER NOT NULL DEFAULT 1")
        if "parent_id" not in gen_cols:
            conn.execute("ALTER TABLE generated_files ADD COLUMN parent_id TEXT NOT NULL DEFAULT ''")
        if "skill_id" not in gen_cols:
            conn.execute("ALTER TABLE generated_files ADD COLUMN skill_id TEXT NOT NULL DEFAULT ''")
        if "rule_profile" not in gen_cols:
            conn.execute("ALTER TABLE generated_files ADD COLUMN rule_profile TEXT NOT NULL DEFAULT ''")
        if "validation_json" not in gen_cols:
            conn.execute("ALTER TABLE generated_files ADD COLUMN validation_json TEXT NOT NULL DEFAULT '{}'")
        if "spec_json" not in gen_cols:
            conn.execute("ALTER TABLE generated_files ADD COLUMN spec_json TEXT NOT NULL DEFAULT '{}'")

        chunk_cols = {row["name"] for row in conn.execute("PRAGMA table_info(document_chunks)").fetchall()}
        if "embedding" not in chunk_cols:
            conn.execute("ALTER TABLE document_chunks ADD COLUMN embedding BLOB")

        for k, v in DEFAULT_SETTINGS.items():
            conn.execute(
                "INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)",
                (k, v),
            )


def get_all_settings() -> Dict[str, str]:
    with get_db() as conn:
        rows = conn.execute("SELECT key, value FROM settings").fetchall()
    result = dict(DEFAULT_SETTINGS)
    for row in rows:
        result[row["key"]] = row["value"]
    return result


def set_settings(updates: Dict[str, Any]) -> Dict[str, str]:
    with get_db() as conn:
        for k, v in updates.items():
            if k not in DEFAULT_SETTINGS or v is None:
                continue
            if k == "ollama_url":
                val = validate_safe_ollama_url(str(v))
            elif k == "saved_models" and not isinstance(v, str):
                val = json.dumps(v, ensure_ascii=False)
            elif isinstance(v, bool):
                val = "true" if v else "false"
            else:
                val = str(v)
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?, ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (k, val),
            )
    return get_all_settings()


def build_title(text: str) -> str:
    clean = " ".join(text.strip().split())
    if not clean:
        return "New Chat"
    return clean[:52] + ("…" if len(clean) > 52 else "")


# --- Persistent Cross-Chat Memory Helpers ---

STOPWORDS = {
    "the", "and", "for", "that", "this", "with", "from", "have", "what", "when", "where",
    "your", "about", "into", "just", "like", "make", "need", "some", "them", "then", "they",
    "will", "would", "could", "should", "there", "their", "been", "were", "here", "please",
    "help", "want", "does", "dont", "cant", "also", "more", "than", "very", "much", "good",
}


def tokenize_keywords(text: str) -> set[str]:
    words = re.findall(r"[a-zA-Z0-9_.-]{3,}", text.lower())
    return {w for w in words if w not in STOPWORDS}


def recall_relevant_memories(query: str, max_pinned: int = 6, max_recalled: int = 6) -> List[Dict[str, Any]]:
    with get_db() as conn:
        rows = conn.execute(
            "SELECT * FROM memories ORDER BY pinned DESC, updated_at DESC"
        ).fetchall()

    if not rows:
        return []

    pinned: List[Dict[str, Any]] = []
    candidates: List[Dict[str, Any]] = []
    for r in rows:
        item = dict(r)
        if item.get("pinned"):
            pinned.append(item)
        else:
            candidates.append(item)

    selected = pinned[:max_pinned]
    q_tokens = tokenize_keywords(query)

    if candidates:
        scored: List[tuple[float, int, Dict[str, Any]]] = []
        for idx, mem in enumerate(candidates):
            m_tokens = tokenize_keywords(mem["content"] + " " + mem["category"])
            overlap = len(q_tokens & m_tokens) if q_tokens else 0
            # Light recency bonus so recent memories break ties cleanly
            recency_score = max(0.0, 0.4 - idx * 0.015)
            scored.append((overlap * 2.0 + recency_score, -idx, mem))
        scored.sort(key=lambda t: (t[0], t[1]), reverse=True)
        for score, _, mem in scored[:max_recalled]:
            if score > 0 or len(selected) < 4:
                selected.append(mem)

    return selected


def save_memory_item(
    content: str,
    category: str = "general",
    pinned: bool = False,
    source_conversation_id: str = "",
) -> Optional[Dict[str, Any]]:
    clean = " ".join((content or "").strip().split())
    if len(clean) < 4:
        return None
    cat = category if category in ("preference", "project", "technical", "general") else "general"

    # Deduplicate against existing memories (case-insensitive exact or high token overlap)
    new_tokens = tokenize_keywords(clean)
    with get_db() as conn:
        existing = conn.execute("SELECT id, content FROM memories").fetchall()
        for row in existing:
            old_clean = " ".join(row["content"].strip().split())
            if old_clean.lower() == clean.lower():
                return None
            old_tokens = tokenize_keywords(old_clean)
            if new_tokens and old_tokens:
                jaccard = len(new_tokens & old_tokens) / max(1, len(new_tokens | old_tokens))
                if jaccard >= 0.78:
                    return None

        mem_id = str(uuid.uuid4())
        now = utc_now()
        conn.execute(
            """
            INSERT INTO memories (id, content, category, source_conversation_id, pinned, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (mem_id, clean[:400], cat, source_conversation_id, 1 if pinned else 0, now, now),
        )
        created = conn.execute("SELECT * FROM memories WHERE id = ?", (mem_id,)).fetchone()
    return dict(created) if created else None


async def compact_conversation_history(
    conv_id: str,
    ollama_url: str,
    model: str,
    keep_recent: int = 4,
) -> Dict[str, Any]:
    """Fold older unsummarized messages into conversations.summary non-destructively."""
    with get_db() as conn:
        conv = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()
        if not conv:
            raise HTTPException(status_code=404, detail="Conversation not found")

        unsummarized = conn.execute(
            """
            SELECT rowid, id, role, content
            FROM messages
            WHERE conversation_id = ? AND rowid > ?
            ORDER BY rowid ASC
            """,
            (conv_id, conv["summarized_until_rowid"]),
        ).fetchall()

    if len(unsummarized) <= keep_recent:
        return {
            "compacted": False,
            "reason": "Not enough messages to compact yet.",
            "summary": conv["summary"],
            "summarized_until_rowid": conv["summarized_until_rowid"],
        }

    to_fold = unsummarized[:-keep_recent] if keep_recent > 0 else unsummarized
    new_until_rowid = int(to_fold[-1]["rowid"])
    transcript_lines = []
    for m in to_fold:
        role_label = "User" if m["role"] == "user" else "Assistant"
        snippet = m["content"].strip()
        if len(snippet) > 2500:
            snippet = snippet[:2500] + "\n...[truncated]..."
        transcript_lines.append(f"{role_label}: {snippet}")

    prior_summary = (conv["summary"] or "").strip()
    prompt_parts = [
        "Compress the conversation segment below into a dense, accurate working memory summary "
        "so the assistant can continue seamlessly without losing important context.",
        "Preserve: user goals, technical constraints, file names, code architecture/fixes, "
        "bugs found, decisions made, and open tasks. Use concise bullet points (max 350 words).",
    ]
    if prior_summary:
        prompt_parts.append(f"\nExisting summary so far:\n{prior_summary}")
    prompt_parts.append("\nNew messages to merge into the summary:\n" + "\n\n".join(transcript_lines))

    body = {
        "model": model,
        "messages": [
            {"role": "system", "content": "You are a precise conversation context compactor."},
            {"role": "user", "content": "\n".join(prompt_parts)},
        ],
        "stream": False,
        "think": False,
        "options": {"temperature": 0.2, "num_ctx": 8192},
    }

    timeout = httpx.Timeout(connect=15.0, read=90.0, write=20.0, pool=15.0)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        resp = await client.post(f"{ollama_url}/api/chat", json=body)
        if resp.status_code != 200:
            raise RuntimeError(f"Compaction failed (Ollama HTTP {resp.status_code})")
        data = resp.json()

    raw_summary = ((data.get("message") or {}).get("content") or "").strip()
    # Strip any accidental <think>...</think> tags if the model emitted them anyway
    clean_summary = re.sub(r"<think>.*?</think>", "", raw_summary, flags=re.DOTALL).strip()
    if not clean_summary:
        raise RuntimeError("Model returned an empty compaction summary.")

    now = utc_now()
    with get_db() as conn:
        conn.execute(
            """
            UPDATE conversations
            SET summary = ?, summarized_until_rowid = ?, updated_at = ?
            WHERE id = ?
            """,
            (clean_summary, new_until_rowid, now, conv_id),
        )

    return {
        "compacted": True,
        "folded_count": len(to_fold),
        "summary": clean_summary,
        "summarized_until_rowid": new_until_rowid,
    }


async def extract_memories_background(
    conv_id: str,
    user_text: str,
    assistant_text: str,
    ollama_url: str,
    model: str,
) -> None:
    """Silently extracts durable cross-chat facts/preferences after a turn finishes."""
    try:
        if len(user_text.strip()) < 22:
            return
        with get_db() as conn:
            existing_rows = conn.execute(
                "SELECT content FROM memories ORDER BY updated_at DESC LIMIT 25"
            ).fetchall()
        existing_list = "\n".join(f"- {r['content']}" for r in existing_rows) or "(none yet)"

        extraction_prompt = (
            "Analyze this single exchange and extract 0 to 2 durable, reusable facts worth remembering "
            "across FUTURE separate chats (such as the user's projects, hardware/environment, coding "
            "preferences, recurring tools, or persistent requirements).\n"
            "Rules:\n"
            "- Return ONLY valid JSON: {\"memories\": [{\"content\": \"...\", \"category\": \"project|preference|technical|general\"}]}\n"
            "- If there is nothing durable worth remembering across future chats (e.g., greetings, generic Q&A, "
            "one-off trivia, or already covered in Existing Memories), return {\"memories\": []}.\n"
            "- Keep each memory short (1 sentence, under 160 chars).\n\n"
            f"Existing Memories:\n{existing_list}\n\n"
            f"User message:\n{user_text[:1500]}\n\n"
            f"Assistant reply:\n{assistant_text[:1000]}"
        )

        body = {
            "model": model,
            "messages": [
                {"role": "system", "content": "You extract durable user/project memory facts as strict JSON."},
                {"role": "user", "content": extraction_prompt},
            ],
            "stream": False,
            "think": False,
            "format": "json",
            "options": {"temperature": 0.1, "num_ctx": 4096},
        }
        timeout = httpx.Timeout(connect=10.0, read=45.0, write=15.0, pool=10.0)
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            resp = await client.post(f"{ollama_url}/api/chat", json=body)
            if resp.status_code != 200:
                return
            raw = ((resp.json().get("message") or {}).get("content") or "").strip()

        raw = re.sub(r"<think>.*?</think>", "", raw, flags=re.DOTALL).strip()
        match = re.search(r"\{.*\}", raw, flags=re.DOTALL)
        if not match:
            return
        parsed = json.loads(match.group(0))
        for item in (parsed.get("memories") or [])[:2]:
            if isinstance(item, dict) and item.get("content"):
                save_memory_item(
                    content=str(item["content"]),
                    category=str(item.get("category") or "general"),
                    pinned=False,
                    source_conversation_id=conv_id,
                )
    except Exception:
        # Never disturb the user if background extraction fails
        return


# --- Pydantic Schemas ---

class SavedModelEntry(BaseModel):
    name: str
    tag: str = "Custom"


class SettingsUpdate(BaseModel):
    ollama_url: Optional[str] = None
    default_model: Optional[str] = None
    saved_models: Optional[List[SavedModelEntry]] = None
    temperature: Optional[float] = Field(default=None, ge=0.0, le=2.0)
    top_p: Optional[float] = Field(default=None, ge=0.0, le=1.0)
    num_ctx: Optional[int] = Field(default=None, ge=512, le=131072)
    think_mode: Optional[str] = None
    memory_enabled: Optional[bool] = None
    auto_compact_enabled: Optional[bool] = None
    compact_threshold: Optional[float] = Field(default=None, ge=0.4, le=0.95)
    web_search_enabled: Optional[bool] = None
    self_critique_enabled: Optional[bool] = None
    smart_routing_enabled: Optional[bool] = None
    fast_model: Optional[str] = None
    embed_model: Optional[str] = None


class SandboxRunRequest(BaseModel):
    code: str


class EvalRunRequest(BaseModel):
    model: Optional[str] = None


class ToolQueryRequest(BaseModel):
    query: str


class PullModelRequest(BaseModel):
    name: str


class ConnectionTestRequest(BaseModel):
    ollama_url: Optional[str] = None


class ConversationCreate(BaseModel):
    title: Optional[str] = "New Chat"
    model: Optional[str] = None
    preset_id: Optional[str] = "cybersec-coder"
    system_prompt: Optional[str] = None


class ConversationUpdate(BaseModel):
    title: Optional[str] = None
    model: Optional[str] = None
    preset_id: Optional[str] = None
    system_prompt: Optional[str] = None


class AttachmentPayload(BaseModel):
    name: str
    content: str


class ChatStreamRequest(BaseModel):
    conversation_id: str
    message: str = ""
    model: Optional[str] = None
    think_mode: Optional[str] = None
    effort: Optional[str] = None
    context_ids: List[str] = Field(default_factory=list)
    document_ids: List[str] = Field(default_factory=list)
    attachments: List[AttachmentPayload] = Field(default_factory=list)
    history: Optional[List[Dict[str, str]]] = None
    regenerate: bool = False


class RatingUpdate(BaseModel):
    rating: int = Field(..., ge=0, le=5)


class MemoryCreate(BaseModel):
    content: str
    category: str = "general"
    pinned: bool = False


class MemoryUpdate(BaseModel):
    content: Optional[str] = None
    category: Optional[str] = None
    pinned: Optional[bool] = None


class GenerateDocumentRequest(BaseModel):
    conversation_id: Optional[str] = None
    message_id: Optional[str] = None
    format: str
    filename: Optional[str] = None
    title: Optional[str] = None
    subtitle: Optional[str] = None
    markdown: Optional[str] = None
    content: Optional[str] = None
    data: Optional[Any] = None
    style: Optional[Dict[str, Any]] = None
    sections: Optional[List[Dict[str, Any]]] = None
    slides: Optional[List[Dict[str, Any]]] = None
    sheets: Optional[List[Dict[str, Any]]] = None
    chart: Optional[Dict[str, Any]] = None
    diagram: Optional[Dict[str, Any]] = None
    skill_id: Optional[str] = None
    parent_id: Optional[str] = None
    version: Optional[int] = 1
    user_prompt: Optional[str] = None


class SkillPlanRequest(BaseModel):
    prompt: str
    has_uploaded_docs: bool = False
    has_uploaded_images: bool = False


class ArtifactConvertRequest(BaseModel):
    target_format: str
    replace: bool = False


class ArtifactEditRequest(BaseModel):
    title: Optional[str] = None
    subtitle: Optional[str] = None
    style: Optional[Dict[str, Any]] = None
    sections: Optional[List[Dict[str, Any]]] = None
    slides: Optional[List[Dict[str, Any]]] = None
    sheets: Optional[List[Dict[str, Any]]] = None
    markdown: Optional[str] = None
    content: Optional[str] = None
    replace: bool = False
    user_prompt: Optional[str] = None


async def model_supports_vision(ollama_url: str, model: str) -> bool:
    cache_key = f"{ollama_url}|{model}"
    if cache_key in _VISION_CACHE:
        return _VISION_CACHE[cache_key]
    lower = model.lower()
    if any(k in lower for k in ("-vl", "vision", "llava", "minicpm-v", "gemma3", "qwen3.5", "qwen2.5vl")):
        # Confirm via /api/show when possible
        try:
            timeout = httpx.Timeout(connect=5.0, read=6.0, write=5.0, pool=5.0)
            async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
                r = await client.post(f"{ollama_url}/api/show", json={"name": model})
                if r.status_code == 200:
                    data = r.json()
                    caps = [str(c).lower() for c in (data.get("capabilities") or [])]
                    has_v = "vision" in caps or "projector_info" in data
                    _VISION_CACHE[cache_key] = has_v
                    return has_v
        except Exception:
            pass
    try:
        timeout = httpx.Timeout(connect=5.0, read=6.0, write=5.0, pool=5.0)
        async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
            r = await client.post(f"{ollama_url}/api/show", json={"name": model})
            if r.status_code == 200:
                data = r.json()
                caps = [str(c).lower() for c in (data.get("capabilities") or [])]
                has_v = "vision" in caps
                _VISION_CACHE[cache_key] = has_v
                return has_v
    except Exception:
        pass
    _VISION_CACHE[cache_key] = False
    return False


def serialize_doc_row(row: sqlite3.Row) -> Dict[str, Any]:
    d = dict(row)
    d.pop("image_b64", None)
    raw_path = d.pop("file_path", "")
    try:
        d["metadata"] = json.loads(d.pop("metadata_json") or "{}")
    except Exception:
        d["metadata"] = {}
    try:
        d["warnings"] = json.loads(d.pop("warnings_json") or "[]")
    except Exception:
        d["warnings"] = []
    d["ocr_used"] = bool(d.get("ocr_used"))
    if raw_path or (UPLOADS_DIR / f"{d.get('id', '')}{d.get('extension', '')}").is_file():
        d["raw_url"] = f"/api/files/{d['id']}/raw"
    return d


def serialize_artifact_row(row: sqlite3.Row) -> Dict[str, Any]:
    d = dict(row)
    val_raw = d.pop("validation_json", "{}")
    spec_raw = d.pop("spec_json", "{}")
    try:
        validation = json.loads(val_raw or "{}")
    except Exception:
        validation = {}
    try:
        spec = json.loads(spec_raw or "{}")
    except Exception:
        spec = {}
    return {
        "id": d["id"],
        "filename": d["filename"],
        "format": d["format"],
        "size_bytes": d["size_bytes"],
        "version": d.get("version", 1) or 1,
        "parent_id": d.get("parent_id", "") or "",
        "skill_id": d.get("skill_id", "") or "",
        "rule_profile": d.get("rule_profile", "") or "",
        "validation": validation,
        "spec": spec if spec else None,
        "download_url": f"/api/generated/{d['id']}/download",
        "preview_url": f"/api/generated/{d['id']}/download?inline=1",
    }


class InlineThinkParser:
    """Separates inline <think>...</think> blocks from normal assistant content during streaming."""

    OPEN_TAG = "<think>"
    CLOSE_TAG = "</think>"

    def __init__(self) -> None:
        self.in_think = False
        self.buffer = ""

    def feed(self, chunk: str) -> tuple[str, str]:
        if not chunk:
            return "", ""
        self.buffer += chunk
        think_out: List[str] = []
        content_out: List[str] = []

        while self.buffer:
            if not self.in_think:
                idx = self.buffer.find(self.OPEN_TAG)
                if idx != -1:
                    if idx > 0:
                        content_out.append(self.buffer[:idx])
                    self.buffer = self.buffer[idx + len(self.OPEN_TAG) :]
                    self.in_think = True
                else:
                    keep = self._partial_suffix_len(self.buffer, self.OPEN_TAG)
                    emit_len = len(self.buffer) - keep
                    if emit_len > 0:
                        content_out.append(self.buffer[:emit_len])
                        self.buffer = self.buffer[emit_len:]
                    break
            else:
                idx = self.buffer.find(self.CLOSE_TAG)
                if idx != -1:
                    if idx > 0:
                        think_out.append(self.buffer[:idx])
                    self.buffer = self.buffer[idx + len(self.CLOSE_TAG) :]
                    self.in_think = False
                else:
                    keep = self._partial_suffix_len(self.buffer, self.CLOSE_TAG)
                    emit_len = len(self.buffer) - keep
                    if emit_len > 0:
                        think_out.append(self.buffer[:emit_len])
                        self.buffer = self.buffer[emit_len:]
                    break

        return "".join(think_out), "".join(content_out)

    def flush(self) -> tuple[str, str]:
        if not self.buffer:
            return "", ""
        rem = self.buffer
        self.buffer = ""
        return (rem, "") if self.in_think else ("", rem)

    @staticmethod
    def _partial_suffix_len(text: str, tag: str) -> int:
        max_len = min(len(text), len(tag) - 1)
        for length in range(max_len, 0, -1):
            if text.endswith(tag[:length]):
                return length
        return 0


app = FastAPI(title="FROM", version="2.1.0")
app.add_middleware(GZipMiddleware, minimum_size=500)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def security_headers_middleware(request: Request, call_next):
    resp = await call_next(request)
    resp.headers.setdefault("X-Content-Type-Options", "nosniff")
    resp.headers.setdefault("X-Frame-Options", "DENY")
    resp.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    return resp


@app.on_event("startup")
def on_startup() -> None:
    init_db()


@app.on_event("shutdown")
def on_shutdown() -> None:
    _sync_db_to_drive_now()


# --- Presets & Settings ---

@app.get("/api/presets")
def list_presets() -> Dict[str, Any]:
    return {"presets": PRESETS}


@app.get("/api/settings")
def api_get_settings() -> Dict[str, Any]:
    return {"settings": get_all_settings()}


@app.put("/api/settings", dependencies=[Depends(require_colab_key)])
def api_update_settings(payload: SettingsUpdate) -> Dict[str, Any]:
    data = payload.model_dump(exclude_none=True)
    if "ollama_url" in data and data["ollama_url"]:
        data["ollama_url"] = validate_safe_ollama_url(data["ollama_url"])
    if "think_mode" in data and data["think_mode"] not in ("auto", "on", "off"):
        raise HTTPException(status_code=400, detail="think_mode must be 'auto', 'on', or 'off'")
    updated = set_settings(data)
    return {"settings": updated}


# --- Memories CRUD ---

@app.get("/api/memories", dependencies=[Depends(require_colab_key)])
def list_memories() -> Dict[str, Any]:
    with get_db() as conn:
        rows = conn.execute(
            "SELECT * FROM memories ORDER BY pinned DESC, updated_at DESC"
        ).fetchall()
    return {"memories": [dict(r) for r in rows]}


@app.post("/api/memories", dependencies=[Depends(require_colab_key)])
def create_memory(payload: MemoryCreate) -> Dict[str, Any]:
    created = save_memory_item(
        content=payload.content,
        category=payload.category,
        pinned=payload.pinned,
    )
    if not created:
        raise HTTPException(status_code=400, detail="Memory is too short or already saved.")
    return {"memory": created}


@app.patch("/api/memories/{memory_id}", dependencies=[Depends(require_colab_key)])
def update_memory(memory_id: str, payload: MemoryUpdate) -> Dict[str, Any]:
    updates = payload.model_dump(exclude_none=True)
    if not updates:
        raise HTTPException(status_code=400, detail="No fields to update.")
    if "pinned" in updates:
        updates["pinned"] = 1 if updates["pinned"] else 0
    if "content" in updates:
        updates["content"] = " ".join(updates["content"].strip().split())[:400]
    updates["updated_at"] = utc_now()

    with get_db() as conn:
        set_clause = ", ".join(f"{k} = ?" for k in updates.keys())
        cur = conn.execute(
            f"UPDATE memories SET {set_clause} WHERE id = ?",
            list(updates.values()) + [memory_id],
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Memory not found")
        row = conn.execute("SELECT * FROM memories WHERE id = ?", (memory_id,)).fetchone()
    return {"memory": dict(row)}


@app.delete("/api/memories/{memory_id}", dependencies=[Depends(require_colab_key)])
def delete_memory(memory_id: str) -> Dict[str, Any]:
    with get_db() as conn:
        cur = conn.execute("DELETE FROM memories WHERE id = ?", (memory_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Memory not found")
    return {"deleted": True, "id": memory_id}


@app.delete("/api/memories", dependencies=[Depends(require_colab_key)])
def clear_all_memories() -> Dict[str, Any]:
    with get_db() as conn:
        conn.execute("DELETE FROM memories")
    return {"cleared": True}


# --- Ollama Connection & Models ---

async def fetch_ollama_models(base_url: str) -> tuple[List[Dict[str, Any]], int]:
    url = normalize_ollama_url(base_url)
    if not url:
        raise ValueError("Ollama URL is empty. Paste your Colab Cloudflare Tunnel URL in Settings.")
    start = time.perf_counter()
    timeout = httpx.Timeout(connect=10.0, read=15.0, write=10.0, pool=10.0)
    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
        resp = await client.get(f"{url}/api/tags")
    latency_ms = int((time.perf_counter() - start) * 1000)

    if resp.status_code == 403:
        raise RuntimeError(
            "Ollama returned 403 Forbidden. Make sure your Colab cloudflared command includes "
            '--http-host-header="localhost:11434".'
        )
    if resp.status_code >= 400:
        raise RuntimeError(f"Ollama returned HTTP {resp.status_code}: {resp.text[:200]}")

    try:
        data = resp.json()
    except Exception as exc:
        raise RuntimeError(
            "Received a non-JSON response. Confirm the tunnel URL is active and points to Ollama port 11434."
        ) from exc

    return data.get("models", []), latency_ms


@app.post("/api/connection/test", dependencies=[Depends(require_colab_key)])
async def test_connection(payload: ConnectionTestRequest) -> Dict[str, Any]:
    settings = get_all_settings()
    target_url = validate_safe_ollama_url(payload.ollama_url or settings["ollama_url"])
    try:
        models, latency_ms = await fetch_ollama_models(target_url)
        return {
            "ok": True,
            "ollama_url": target_url,
            "latency_ms": latency_ms,
            "models": [
                {
                    "name": m.get("name"),
                    "size": m.get("size"),
                    "parameter_size": (m.get("details") or {}).get("parameter_size"),
                    "quantization_level": (m.get("details") or {}).get("quantization_level"),
                }
                for m in models
            ],
        }
    except Exception as exc:
        return {
            "ok": False,
            "ollama_url": target_url,
            "error": str(exc),
            "models": [],
        }


@app.get("/api/health")
async def health_check() -> Dict[str, Any]:
    """Verifies FastAPI backend, Ollama server reachability, and default model readiness."""
    settings = get_all_settings()
    default_model = settings.get("default_model", DEFAULT_MODEL)
    try:
        models, latency_ms = await fetch_ollama_models(settings["ollama_url"])
        model_names = [m.get("name") for m in models if m.get("name")]
        model_ready = any(
            name == default_model or name.startswith(default_model.split(":")[0])
            for name in model_names
        )
        return {
            "ok": True,
            "backend": "ok",
            "ollama_connected": True,
            "default_model": default_model,
            "model_ready": model_ready,
            "models": model_names,
            "latency_ms": latency_ms,
        }
    except Exception:
        return {
            "ok": False,
            "backend": "ok",
            "ollama_connected": False,
            "default_model": default_model,
            "model_ready": False,
            "models": [],
        }


@app.get("/api/models")
async def list_models() -> Dict[str, Any]:
    settings = get_all_settings()
    try:
        models, latency_ms = await fetch_ollama_models(settings["ollama_url"])
        return {
            "connected": True,
            "latency_ms": latency_ms,
            "models": [m.get("name") for m in models if m.get("name")],
        }
    except Exception as exc:
        return {
            "connected": False,
            "error": str(exc),
            "models": [settings.get("default_model", DEFAULT_MODEL)],
        }


@app.post("/api/models/pull", dependencies=[Depends(require_colab_key)])
async def pull_model(payload: PullModelRequest, request: Request) -> StreamingResponse:
    settings = get_all_settings()
    ollama_url = normalize_ollama_url(settings["ollama_url"])
    model_name = payload.name.strip()
    if not ollama_url or not model_name:
        raise HTTPException(status_code=400, detail="Both Ollama URL and model name are required.")

    async def gen() -> AsyncGenerator[str, None]:
        timeout = httpx.Timeout(connect=20.0, read=None, write=30.0, pool=20.0)
        try:
            async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
                async with client.stream(
                    "POST",
                    f"{ollama_url}/api/pull",
                    json={"name": model_name, "stream": True},
                ) as resp:
                    if resp.status_code != 200:
                        raw_err = (await resp.aread()).decode("utf-8", errors="replace")
                        yield sse_event("error", {"error": f"Ollama HTTP {resp.status_code}: {raw_err[:240]}"})
                        return
                    async for line in resp.aiter_lines():
                        if await request.is_disconnected():
                            break
                        if not line.strip():
                            continue
                        try:
                            chunk = json.loads(line)
                        except json.JSONDecodeError:
                            continue
                        if chunk.get("error"):
                            yield sse_event("error", {"error": str(chunk["error"])})
                            return
                        yield sse_event(
                            "progress",
                            {
                                "status": chunk.get("status", ""),
                                "completed": chunk.get("completed", 0),
                                "total": chunk.get("total", 0),
                            },
                        )
            yield sse_event("done", {"name": model_name})
        except Exception as exc:
            yield sse_event("error", {"error": str(exc)})

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# --- Conversations CRUD + Manual Compaction ---

@app.get("/api/conversations", dependencies=[Depends(require_colab_key)])
def list_conversations() -> Dict[str, Any]:
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT c.*, COUNT(m.id) AS message_count
            FROM conversations c
            LEFT JOIN messages m ON m.conversation_id = c.id
            GROUP BY c.id
            ORDER BY c.updated_at DESC
            """
        ).fetchall()
    return {"conversations": [dict(r) for r in rows]}


@app.post("/api/conversations", dependencies=[Depends(require_colab_key)])
def create_conversation(payload: ConversationCreate) -> Dict[str, Any]:
    settings = get_all_settings()
    conv_id = str(uuid.uuid4())
    now = utc_now()
    preset_id = payload.preset_id if payload.preset_id in PRESET_MAP else "cybersec-coder"
    system_prompt = (
        payload.system_prompt
        if payload.system_prompt is not None
        else PRESET_MAP[preset_id]["system_prompt"]
    )
    model = (payload.model or settings.get("default_model") or DEFAULT_MODEL).strip()
    title = (payload.title or "New Chat").strip() or "New Chat"

    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO conversations (id, title, model, preset_id, system_prompt, summary, summarized_until_rowid, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, '', 0, ?, ?)
            """,
            (conv_id, title, model, preset_id, system_prompt, now, now),
        )
        row = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()

    conv = dict(row)
    conv["messages"] = []
    return {"conversation": conv}


@app.get("/api/conversations/{conv_id}", dependencies=[Depends(require_colab_key)])
def get_conversation(conv_id: str) -> Dict[str, Any]:
    with get_db() as conn:
        conv_row = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()
        if not conv_row:
            raise HTTPException(status_code=404, detail="Conversation not found")
        msg_rows = conn.execute(
            "SELECT rowid AS _rowid, * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC",
            (conv_id,),
        ).fetchall()
        doc_rows = conn.execute(
            f"SELECT {DOC_META_COLS} FROM documents WHERE conversation_id = ? ORDER BY created_at ASC",
            (conv_id,),
        ).fetchall()
        gen_rows = conn.execute(
            "SELECT * FROM generated_files WHERE conversation_id = ? ORDER BY created_at ASC",
            (conv_id,),
        ).fetchall()

    gen_by_msg: Dict[str, List[Dict[str, Any]]] = {}
    for g in gen_rows:
        gen_by_msg.setdefault(g["message_id"], []).append(serialize_artifact_row(g))

    all_docs = [serialize_doc_row(d) for d in doc_rows]
    docs_by_msg: Dict[str, List[Dict[str, Any]]] = {}
    pending_docs: List[Dict[str, Any]] = []
    for d in all_docs:
        mid = d.get("message_id") or ""
        if mid:
            docs_by_msg.setdefault(mid, []).append(d)
        else:
            pending_docs.append(d)

    messages = []
    for r in msg_rows:
        item = dict(r)
        item["rowid"] = item.pop("_rowid")
        try:
            item["metrics"] = json.loads(item.pop("metrics_json") or "{}")
        except Exception:
            item["metrics"] = {}
        item["generated_files"] = gen_by_msg.get(item["id"], [])
        item["documents"] = docs_by_msg.get(item["id"], [])
        messages.append(item)

    conv = dict(conv_row)
    conv["messages"] = messages
    conv["documents"] = all_docs
    conv["pending_documents"] = pending_docs
    return {"conversation": conv}


# --- Universal Document Upload, Preview & Generation ---

@app.post("/api/conversations/{conv_id}/files", dependencies=[Depends(require_colab_key)])
async def upload_conversation_files(
    conv_id: str,
    files: List[UploadFile] = File(...),
) -> Dict[str, Any]:
    with get_db() as conn:
        conv = conn.execute("SELECT id FROM conversations WHERE id = ?", (conv_id,)).fetchone()
        if not conv:
            now_init = utc_now()
            conn.execute(
                """
                INSERT INTO conversations (id, title, model, preset_id, system_prompt, summary, summarized_until_rowid, created_at, updated_at)
                VALUES (?, 'New Chat', ?, 'general', ?, '', 0, ?, ?)
                """,
                (conv_id, DEFAULT_MODEL, PRESET_MAP["general"]["system_prompt"], now_init, now_init),
            )

    uploaded: List[Dict[str, Any]] = []
    errors: List[Dict[str, str]] = []

    for uf in files:
        raw_name = uf.filename or "upload"
        try:
            data = await uf.read()
            processed = await asyncio.to_thread(process_uploaded_bytes, raw_name, uf.content_type, data)
            chunks = chunk_sections(processed.sections)
            total_tokens = sum(c["tokens"] for c in chunks)
            doc_id = str(uuid.uuid4())
            now = utc_now()
            preview = processed.full_text[:24000]
            # Persist original uploaded bytes securely under UUID name for high-fidelity previewing
            stored_rel = f"{doc_id}{processed.extension}"
            try:
                (UPLOADS_DIR / stored_rel).write_bytes(data)
            except Exception:
                stored_rel = ""

            # Only compute vector embeddings for larger multi-chunk text documents (>3 chunks).
            # Skipping images & tiny files avoids slow nomic-embed-text VRAM swaps on single-GPU Colab T4!
            chunk_embs = None
            if processed.file_kind != "image" and len(chunks) > 3:
                settings_now = get_all_settings()
                ollama_url_now = normalize_ollama_url(settings_now.get("ollama_url", ""))
                embed_model_now = settings_now.get("embed_model") or DEFAULT_EMBED_MODEL
                if ollama_url_now:
                    chunk_embs = await embed_texts(
                        ollama_url_now,
                        [f"{c['location']}\n{c['content']}" for c in chunks[:64]],
                        embed_model=embed_model_now,
                    )

            with get_db() as conn:
                conn.execute(
                    """
                    INSERT INTO documents (
                        id, conversation_id, filename, extension, mime_type, size_bytes,
                        file_kind, summary_label, metadata_json, preview_text, image_b64,
                        ocr_used, warnings_json, total_tokens, file_path, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        doc_id,
                        conv_id,
                        processed.filename,
                        processed.extension,
                        processed.mime_type,
                        processed.size_bytes,
                        processed.file_kind,
                        processed.summary_label,
                        json.dumps(processed.metadata, ensure_ascii=False),
                        preview,
                        processed.image_b64,
                        1 if processed.ocr_used else 0,
                        json.dumps(processed.warnings, ensure_ascii=False),
                        total_tokens,
                        stored_rel,
                        now,
                    ),
                )
                for idx_c, c in enumerate(chunks):
                    emb_blob = (
                        pack_embedding(chunk_embs[idx_c])
                        if (chunk_embs and idx_c < len(chunk_embs))
                        else None
                    )
                    conn.execute(
                        """
                        INSERT INTO document_chunks (id, document_id, chunk_index, location, content, tokens, embedding)
                        VALUES (?, ?, ?, ?, ?, ?, ?)
                        """,
                        (str(uuid.uuid4()), doc_id, c["chunk_index"], c["location"], c["content"], c["tokens"], emb_blob),
                    )
                conn.execute("UPDATE conversations SET updated_at = ? WHERE id = ?", (now, conv_id))
                row = conn.execute("SELECT * FROM documents WHERE id = ?", (doc_id,)).fetchone()
            doc_payload = serialize_doc_row(row)
            doc_payload["full_text"] = processed.full_text[:40000]
            uploaded.append(doc_payload)
        except Exception as exc:
            errors.append({"filename": raw_name, "error": str(exc)})
        finally:
            await uf.close()

    if not uploaded and errors:
        raise HTTPException(status_code=400, detail=errors[0]["error"])

    return {"documents": uploaded, "errors": errors}


@app.get("/api/conversations/{conv_id}/files", dependencies=[Depends(require_colab_key)])
def list_conversation_files(conv_id: str) -> Dict[str, Any]:
    with get_db() as conn:
        rows = conn.execute(
            f"SELECT {DOC_META_COLS} FROM documents WHERE conversation_id = ? ORDER BY created_at ASC",
            (conv_id,),
        ).fetchall()
    return {"documents": [serialize_doc_row(r) for r in rows]}


@app.get("/api/files/{doc_id}", dependencies=[Depends(require_colab_key)])
def get_file_preview(doc_id: str) -> Dict[str, Any]:
    with get_db() as conn:
        row = conn.execute("SELECT * FROM documents WHERE id = ?", (doc_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Document not found")
        chunks = conn.execute(
            "SELECT chunk_index, location, content, tokens FROM document_chunks WHERE document_id = ? ORDER BY chunk_index ASC",
            (doc_id,),
        ).fetchall()
    doc = serialize_doc_row(row)
    doc["chunks"] = [dict(c) for c in chunks]
    return {"document": doc}


@app.get("/api/files/{doc_id}/raw", dependencies=[Depends(require_colab_key)])
def get_raw_uploaded_file(doc_id: str):
    try:
        uuid.UUID(doc_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid file ID")
    with get_db() as conn:
        row = conn.execute(
            "SELECT filename, extension, mime_type, file_path FROM documents WHERE id = ?", (doc_id,)
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Document not found")
    rel = Path(row["file_path"] or f"{doc_id}{row['extension']}").name
    target = (UPLOADS_DIR / rel).resolve()
    if not str(target).startswith(str(UPLOADS_DIR.resolve())) or not target.is_file():
        raise HTTPException(status_code=404, detail="Original uploaded file is no longer cached on server")
    return FileResponse(
        path=target,
        filename=row["filename"],
        media_type=row["mime_type"] or "application/octet-stream",
    )


@app.delete("/api/files/{doc_id}", dependencies=[Depends(require_colab_key)])
def delete_file(doc_id: str) -> Dict[str, Any]:
    with get_db() as conn:
        row = conn.execute("SELECT extension, file_path FROM documents WHERE id = ?", (doc_id,)).fetchone()
        cur = conn.execute("DELETE FROM documents WHERE id = ?", (doc_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Document not found")
    if row:
        rel = Path(row["file_path"] or f"{doc_id}{row['extension']}").name
        try:
            (UPLOADS_DIR / rel).unlink(missing_ok=True)
        except Exception:
            pass
    return {"deleted": True, "id": doc_id}


_ARTIFACT_MIME_MAP: Dict[str, str] = {
    "pdf": "application/pdf",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "csv": "text/csv; charset=utf-8",
    "md": "text/markdown; charset=utf-8",
    "txt": "text/plain; charset=utf-8",
    "html": "text/html; charset=utf-8",
    "json": "application/json; charset=utf-8",
    "svg": "image/svg+xml",
    "png": "image/png",
    "jpg": "image/jpeg",
    "jpeg": "image/jpeg",
    "webp": "image/webp",
}


@app.get("/api/skills")
def api_list_skills() -> Dict[str, Any]:
    return {"skills": list_skills()}


@app.post("/api/skills/plan", dependencies=[Depends(require_colab_key)])
def api_plan_skills(payload: SkillPlanRequest) -> Dict[str, Any]:
    profile = extract_rule_profile(
        payload.prompt,
        has_uploaded_images=payload.has_uploaded_images,
        has_uploaded_docs=payload.has_uploaded_docs,
    )
    active = activate_skills(
        payload.prompt,
        has_uploaded_docs=payload.has_uploaded_docs,
        requested_formats=profile.requested_formats,
    )
    return {
        "skills": [s.to_public_dict() for s in active],
        "rule_profile": profile.to_dict(),
    }


def _persist_generated_artifact(
    *,
    file_id: str,
    conversation_id: Optional[str],
    message_id: str,
    filename: str,
    fmt: str,
    size_bytes: int,
    version: int,
    parent_id: str,
    skill_id: str,
    rule_profile_type: str,
    validation: Dict[str, Any],
    spec: Dict[str, Any],
) -> Dict[str, Any]:
    now = utc_now()
    if conversation_id:
        with get_db() as conn:
            exists = conn.execute(
                "SELECT id FROM conversations WHERE id = ?", (conversation_id,)
            ).fetchone()
            if not exists:
                conn.execute(
                    """
                    INSERT INTO conversations (id, title, model, preset_id, system_prompt, summary, summarized_until_rowid, created_at, updated_at)
                    VALUES (?, 'New Chat', ?, 'general', ?, '', 0, ?, ?)
                    """,
                    (conversation_id, DEFAULT_MODEL, PRESET_MAP["general"]["system_prompt"], now, now),
                )
            conn.execute(
                """
                INSERT INTO generated_files (
                    id, conversation_id, message_id, filename, format, size_bytes,
                    version, parent_id, skill_id, rule_profile, validation_json, spec_json, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    file_id,
                    conversation_id,
                    message_id,
                    filename,
                    fmt,
                    size_bytes,
                    version,
                    parent_id,
                    skill_id,
                    rule_profile_type,
                    json.dumps(validation, ensure_ascii=False),
                    json.dumps(spec, ensure_ascii=False)[:60000],
                    now,
                ),
            )
    return {
        "id": file_id,
        "filename": filename,
        "format": fmt,
        "size_bytes": size_bytes,
        "version": version,
        "parent_id": parent_id,
        "skill_id": skill_id,
        "rule_profile": rule_profile_type,
        "validation": validation,
        "spec": spec,
        "download_url": f"/api/generated/{file_id}/download",
        "preview_url": f"/api/generated/{file_id}/download?inline=1",
    }


@app.post("/api/documents/generate", dependencies=[Depends(require_colab_key)])
@app.post("/api/artifacts/generate", dependencies=[Depends(require_colab_key)])
def api_generate_document(payload: GenerateDocumentRequest) -> Dict[str, Any]:
    fmt = payload.format.lower().lstrip(".")
    if fmt not in SUPPORTED_OUTPUT_FORMATS:
        raise HTTPException(status_code=400, detail=f"Unsupported format: {fmt}")

    profile = extract_rule_profile(payload.user_prompt) if payload.user_prompt else None
    spec = payload.model_dump(exclude_none=True)
    if payload.chart and fmt == "svg":
        spec = {**payload.chart, "format": "svg", "filename": payload.filename or payload.chart.get("title") or "chart"}
    elif payload.diagram and fmt == "svg":
        spec = {**payload.diagram, "format": "svg", "filename": payload.filename or payload.diagram.get("title") or "diagram"}

    try:
        file_id, clean_name, out_fmt, size_bytes, validation, norm_spec = generate_validated_artifact(
            spec, GENERATED_DIR, profile=profile
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Generation failed: {exc}") from exc

    record = _persist_generated_artifact(
        file_id=file_id,
        conversation_id=payload.conversation_id,
        message_id=payload.message_id or "",
        filename=clean_name,
        fmt=out_fmt,
        size_bytes=size_bytes,
        version=payload.version or 1,
        parent_id=payload.parent_id or "",
        skill_id=payload.skill_id or "",
        rule_profile_type=profile.profile_type if profile else "general_document",
        validation=validation,
        spec=norm_spec,
    )
    return {"file": record}


@app.post("/api/artifacts/{file_id}/convert", dependencies=[Depends(require_colab_key)])
def api_convert_artifact(file_id: str, payload: ArtifactConvertRequest) -> Dict[str, Any]:
    try:
        uuid.UUID(file_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid artifact ID")
    target_fmt = payload.target_format.lower().lstrip(".")
    if target_fmt not in SUPPORTED_OUTPUT_FORMATS:
        raise HTTPException(status_code=400, detail=f"Unsupported target format: {target_fmt}")

    with get_db() as conn:
        row = conn.execute("SELECT * FROM generated_files WHERE id = ?", (file_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Artifact not found")

    try:
        base_spec = json.loads(row["spec_json"] or "{}")
    except Exception:
        base_spec = {}
    if not base_spec:
        # Fallback: extract text directly from existing binary artifact
        src_path = GENERATED_DIR / f"{file_id}.{row['format']}"
        if not src_path.is_file():
            raise HTTPException(status_code=404, detail="Artifact binary missing")
        extracted = process_uploaded_bytes(row["filename"], None, src_path.read_bytes())
        base_spec = {
            "title": Path(row["filename"]).stem,
            "markdown": extracted.full_text,
        }

    next_spec = dict(base_spec)
    next_spec["format"] = target_fmt
    next_spec["filename"] = Path(row["filename"]).stem

    try:
        new_id, clean_name, out_fmt, size_bytes, validation, norm_spec = generate_validated_artifact(
            next_spec, GENERATED_DIR
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Conversion failed: {exc}") from exc

    record = _persist_generated_artifact(
        file_id=new_id,
        conversation_id=row["conversation_id"],
        message_id=row["message_id"] or "",
        filename=clean_name,
        fmt=out_fmt,
        size_bytes=size_bytes,
        version=int(row["version"] or 1) + 1,
        parent_id="" if payload.replace else file_id,
        skill_id="file-converter",
        rule_profile_type=row["rule_profile"] or "general_document",
        validation=validation,
        spec=norm_spec,
    )
    if payload.replace:
        try:
            (GENERATED_DIR / f"{file_id}.{row['format']}").unlink(missing_ok=True)
            with get_db() as conn:
                conn.execute("DELETE FROM generated_files WHERE id = ?", (file_id,))
        except Exception:
            pass
    return {"file": record}


@app.post("/api/artifacts/{file_id}/edit", dependencies=[Depends(require_colab_key)])
def api_edit_artifact(file_id: str, payload: ArtifactEditRequest) -> Dict[str, Any]:
    try:
        uuid.UUID(file_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid artifact ID")

    with get_db() as conn:
        row = conn.execute("SELECT * FROM generated_files WHERE id = ?", (file_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Artifact not found")

    try:
        spec = json.loads(row["spec_json"] or "{}")
    except Exception:
        spec = {}
    spec["format"] = row["format"]
    spec.setdefault("filename", Path(row["filename"]).stem)

    if payload.title is not None:
        spec["title"] = payload.title
    if payload.subtitle is not None:
        spec["subtitle"] = payload.subtitle
    if payload.style is not None:
        merged_style = dict(spec.get("style") or {})
        merged_style.update(payload.style)
        spec["style"] = merged_style
    if payload.sections is not None:
        spec["sections"] = payload.sections
    if payload.slides is not None:
        spec["slides"] = payload.slides
    if payload.sheets is not None:
        spec["sheets"] = payload.sheets
    if payload.markdown is not None:
        spec["markdown"] = payload.markdown
    if payload.content is not None:
        spec["content"] = payload.content

    profile = extract_rule_profile(payload.user_prompt) if payload.user_prompt else None
    try:
        new_id, clean_name, out_fmt, size_bytes, validation, norm_spec = generate_validated_artifact(
            spec, GENERATED_DIR, profile=profile
        )
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Edit failed: {exc}") from exc

    record = _persist_generated_artifact(
        file_id=new_id,
        conversation_id=row["conversation_id"],
        message_id=row["message_id"] or "",
        filename=clean_name,
        fmt=out_fmt,
        size_bytes=size_bytes,
        version=int(row["version"] or 1) + 1,
        parent_id="" if payload.replace else file_id,
        skill_id=row["skill_id"] or "",
        rule_profile_type=profile.profile_type if profile else (row["rule_profile"] or "general_document"),
        validation=validation,
        spec=norm_spec,
    )
    if payload.replace:
        try:
            (GENERATED_DIR / f"{file_id}.{row['format']}").unlink(missing_ok=True)
            with get_db() as conn:
                conn.execute("DELETE FROM generated_files WHERE id = ?", (file_id,))
        except Exception:
            pass
    return {"file": record}


@app.get("/api/generated/{file_id}/download", dependencies=[Depends(require_colab_key)])
def download_generated_file(file_id: str, inline: bool = False):
    # Strict UUID validation prevents any path traversal
    try:
        uuid.UUID(file_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid file ID")

    download_name = None
    fmt = None
    with get_db() as conn:
        row = conn.execute("SELECT filename, format FROM generated_files WHERE id = ?", (file_id,)).fetchone()
        if row:
            download_name = row["filename"]
            fmt = row["format"]

    target_path = None
    if fmt:
        candidate = GENERATED_DIR / f"{file_id}.{fmt}"
        if candidate.is_file():
            target_path = candidate
    else:
        for ext in (*SUPPORTED_OUTPUT_FORMATS, "png", "jpg", "webp"):
            candidate = GENERATED_DIR / f"{file_id}.{ext}"
            if candidate.is_file():
                target_path = candidate
                download_name = f"document.{ext}"
                fmt = ext
                break

    if not target_path:
        raise HTTPException(status_code=404, detail="Generated file not found")

    media = _ARTIFACT_MIME_MAP.get((fmt or "").lower(), "application/octet-stream")
    if inline:
        return FileResponse(path=target_path, media_type=media)

    return FileResponse(
        path=target_path,
        filename=download_name or target_path.name,
        media_type=media,
    )


# --- Sandbox, Agent Tools & Eval Harness Endpoints ---

@app.post("/api/sandbox/run", dependencies=[Depends(require_colab_key)])
def api_run_sandbox(payload: SandboxRunRequest) -> Dict[str, Any]:
    return run_python_sandbox(payload.code, timeout_sec=6.0)


@app.post("/api/tools/web", dependencies=[Depends(require_colab_key)])
async def api_tool_web(payload: ToolQueryRequest) -> Dict[str, Any]:
    return await web_search(payload.query)


@app.post("/api/tools/cve", dependencies=[Depends(require_colab_key)])
async def api_tool_cve(payload: ToolQueryRequest) -> Dict[str, Any]:
    return await lookup_cve(payload.query)


@app.post("/api/tools/ip", dependencies=[Depends(require_colab_key)])
def api_tool_ip(payload: ToolQueryRequest) -> Dict[str, Any]:
    return inspect_ip_or_cidr(payload.query)


@app.post("/api/tools/calc", dependencies=[Depends(require_colab_key)])
def api_tool_calc(payload: ToolQueryRequest) -> Dict[str, Any]:
    return safe_calculate(payload.query)


@app.get("/api/evals", dependencies=[Depends(require_colab_key)])
def api_list_evals() -> Dict[str, Any]:
    with get_db() as conn:
        rows = conn.execute(
            "SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT 20"
        ).fetchall()
    out = []
    for r in rows:
        item = dict(r)
        try:
            item["results"] = json.loads(item.pop("results_json") or "[]")
        except Exception:
            item["results"] = []
        out.append(item)
    return {"runs": out}


@app.post("/api/evals/run", dependencies=[Depends(require_colab_key)])
async def api_run_evals(payload: EvalRunRequest) -> Dict[str, Any]:
    settings = get_all_settings()
    ollama_url = normalize_ollama_url(settings["ollama_url"])
    if not ollama_url:
        raise HTTPException(status_code=400, detail="Configure your Colab Ollama URL in Settings first.")
    model = (payload.model or settings.get("default_model") or DEFAULT_MODEL).strip()
    report = await run_cybersec_eval_suite(ollama_url, model)
    run_id = str(uuid.uuid4())
    now = utc_now()
    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO eval_runs (id, model, passed, total, score_pct, elapsed_sec, results_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                run_id,
                report["model"],
                report["passed"],
                report["total"],
                report["score_pct"],
                report["elapsed_sec"],
                json.dumps(report["results"], ensure_ascii=False),
                now,
            ),
        )
    report["id"] = run_id
    report["created_at"] = now
    return {"run": report}


@app.patch("/api/conversations/{conv_id}", dependencies=[Depends(require_colab_key)])
def update_conversation(conv_id: str, payload: ConversationUpdate) -> Dict[str, Any]:
    updates = payload.model_dump(exclude_none=True)
    if not updates:
        return get_conversation(conv_id)

    with get_db() as conn:
        existing = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Conversation not found")

        if "preset_id" in updates and "system_prompt" not in updates:
            preset = PRESET_MAP.get(updates["preset_id"])
            if preset:
                updates["system_prompt"] = preset["system_prompt"]

        updates["updated_at"] = utc_now()
        set_clause = ", ".join(f"{k} = ?" for k in updates.keys())
        values = list(updates.values()) + [conv_id]
        conn.execute(f"UPDATE conversations SET {set_clause} WHERE id = ?", values)
        updated = conn.execute("SELECT * FROM conversations WHERE id = ?", (conv_id,)).fetchone()

    return {"conversation": dict(updated)}


@app.post("/api/conversations/{conv_id}/compact", dependencies=[Depends(require_colab_key)])
async def api_compact_conversation(conv_id: str) -> Dict[str, Any]:
    settings = get_all_settings()
    ollama_url = normalize_ollama_url(settings["ollama_url"])
    if not ollama_url:
        raise HTTPException(status_code=400, detail="Ollama URL is not configured in Settings.")
    with get_db() as conn:
        conv = conn.execute("SELECT model FROM conversations WHERE id = ?", (conv_id,)).fetchone()
        if not conv:
            raise HTTPException(status_code=404, detail="Conversation not found")
    model = conv["model"] or settings.get("default_model", DEFAULT_MODEL)
    try:
        return await compact_conversation_history(conv_id, ollama_url, model, keep_recent=4)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc


@app.delete("/api/conversations/{conv_id}", dependencies=[Depends(require_colab_key)])
def delete_conversation(conv_id: str) -> Dict[str, Any]:
    with get_db() as conn:
        cur = conn.execute("DELETE FROM conversations WHERE id = ?", (conv_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Conversation not found")
    return {"deleted": True, "id": conv_id}


@app.delete("/api/conversations", dependencies=[Depends(require_colab_key)])
def clear_all_conversations() -> Dict[str, Any]:
    with get_db() as conn:
        conn.execute("DELETE FROM conversations")
    return {"cleared": True}


@app.patch("/api/messages/{message_id}/rating", dependencies=[Depends(require_colab_key)])
def rate_message(message_id: str, payload: RatingUpdate) -> Dict[str, Any]:
    with get_db() as conn:
        cur = conn.execute(
            "UPDATE messages SET rating = ? WHERE id = ?",
            (payload.rating, message_id),
        )
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Message not found")
    return {"id": message_id, "rating": payload.rating}


# --- Streaming Chat Endpoint ---

def sse_event(event_type: str, data: Dict[str, Any]) -> str:
    return f"event: {event_type}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


@app.post("/api/colab/unlock")
def api_unlock_colab(payload: Dict[str, Any], request: Request) -> Dict[str, Any]:
    provided = str(payload.get("key") or "").strip()
    verify_colab_access_key(provided, _client_ip(request))
    return {"unlocked": True}


@app.post("/api/chat/stream")
async def chat_stream(payload: ChatStreamRequest, request: Request) -> StreamingResponse:
    # Enforce passkey lock + brute-force rate limit for all Colab GPU models (Ollama + /image)
    require_colab_key(request)

    settings = get_all_settings()
    ollama_url = normalize_ollama_url(settings["ollama_url"])
    if not ollama_url:
        raise HTTPException(status_code=400, detail="Ollama URL is not configured in Settings.")

    with get_db() as conn:
        conv = conn.execute(
            "SELECT * FROM conversations WHERE id = ?", (payload.conversation_id,)
        ).fetchone()
        if not conv:
            now_init = utc_now()
            init_model = (payload.model or settings.get("default_model") or DEFAULT_MODEL).strip()
            conn.execute(
                """
                INSERT INTO conversations (id, title, model, preset_id, system_prompt, summary, summarized_until_rowid, created_at, updated_at)
                VALUES (?, 'New Chat', ?, 'general', ?, '', 0, ?, ?)
                """,
                (
                    payload.conversation_id,
                    init_model,
                    PRESET_MAP["general"]["system_prompt"],
                    now_init,
                    now_init,
                ),
            )
            conv = conn.execute(
                "SELECT * FROM conversations WHERE id = ?", (payload.conversation_id,)
            ).fetchone()

        all_msgs = conn.execute(
            "SELECT rowid AS _rowid, * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC",
            (payload.conversation_id,),
        ).fetchall()

        # If client supplied Firebase chat history and Colab SQLite has fewer messages, seed prior turns so model has full context
        if payload.history and len(all_msgs) < len(payload.history):
            now_seed = utc_now()
            existing_pairs = {(m["role"], m["content"]) for m in all_msgs}
            for hm in payload.history[-24:]:
                role = str(hm.get("role") or "")
                content = str(hm.get("content") or "").strip()
                if role in ("user", "assistant") and content and (role, content) not in existing_pairs:
                    conn.execute(
                        """
                        INSERT INTO messages (id, conversation_id, role, content, thinking, metrics_json, rating, created_at)
                        VALUES (?, ?, ?, ?, '', '{}', 0, ?)
                        """,
                        (str(uuid.uuid4()), payload.conversation_id, role, content, now_seed),
                    )
                    existing_pairs.add((role, content))
            all_msgs = conn.execute(
                "SELECT rowid AS _rowid, * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC",
                (payload.conversation_id,),
            ).fetchall()

        user_msg_id: Optional[str] = None
        new_title: Optional[str] = None
        latest_user_text = ""

        if payload.regenerate:
            if all_msgs and all_msgs[-1]["role"] == "assistant":
                last_id = all_msgs[-1]["id"]
                conn.execute("DELETE FROM messages WHERE id = ?", (last_id,))
                all_msgs = all_msgs[:-1]
            if not all_msgs or all_msgs[-1]["role"] != "user":
                raise HTTPException(status_code=400, detail="No user message to regenerate from.")
            latest_user_text = all_msgs[-1]["content"]
        else:
            content_parts: List[str] = []
            if payload.message.strip():
                content_parts.append(payload.message.strip())
            for att in payload.attachments:
                snippet = att.content[:24000]
                content_parts.append(f"\n\n---\n**Attached file: `{att.name}`**\n```\n{snippet}\n```")
            content_text = "".join(content_parts).strip()

            # Check if pending uploaded documents are being sent with this turn
            attached_doc_ids = list(dict.fromkeys(payload.document_ids or []))
            if not content_text and not attached_doc_ids:
                raise HTTPException(status_code=400, detail="Message cannot be empty.")

            stored_user_text = content_text or "Analyze the attached file(s)."
            latest_user_text = stored_user_text
            user_msg_id = str(uuid.uuid4())
            now = utc_now()
            conn.execute(
                """
                INSERT INTO messages (id, conversation_id, role, content, thinking, metrics_json, rating, created_at)
                VALUES (?, ?, 'user', ?, '', '{}', 0, ?)
                """,
                (user_msg_id, payload.conversation_id, stored_user_text, now),
            )
            # Attach pending documents to this user message (just like ChatGPT!)
            if attached_doc_ids:
                placeholders = ",".join("?" for _ in attached_doc_ids)
                conn.execute(
                    f"UPDATE documents SET message_id = ? WHERE conversation_id = ? AND id IN ({placeholders})",
                    [user_msg_id, payload.conversation_id, *attached_doc_ids],
                )
            else:
                # Also attach any unstaged pending docs for this conversation if sent implicitly
                conn.execute(
                    "UPDATE documents SET message_id = ? WHERE conversation_id = ? AND message_id = ''",
                    (user_msg_id, payload.conversation_id),
                )

            if len(all_msgs) == 0 and conv["title"] == "New Chat":
                first_doc_name = None
                if attached_doc_ids:
                    drow = conn.execute(
                        "SELECT filename FROM documents WHERE id = ?", (attached_doc_ids[0],)
                    ).fetchone()
                    if drow:
                        first_doc_name = drow["filename"]
                new_title = build_title(
                    payload.message.strip()
                    or first_doc_name
                    or (payload.attachments[0].name if payload.attachments else "New Chat")
                )
                conn.execute(
                    "UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?",
                    (new_title, now, payload.conversation_id),
                )
            else:
                conn.execute(
                    "UPDATE conversations SET updated_at = ? WHERE id = ?",
                    (now, payload.conversation_id),
                )
            all_msgs = conn.execute(
                "SELECT rowid AS _rowid, * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC",
                (payload.conversation_id,),
            ).fetchall()

        active_model = (payload.model or conv["model"] or settings["default_model"]).strip()
        if active_model != conv["model"]:
            conn.execute(
                "UPDATE conversations SET model = ? WHERE id = ?",
                (active_model, payload.conversation_id),
            )

    conv_dict = dict(conv)
    base_ctx = int(settings.get("num_ctx", "32768"))
    base_temp = float(settings.get("temperature", "0.6"))
    think_mode = (payload.think_mode or settings.get("think_mode", "auto")).lower()
    memory_enabled = is_truthy(settings.get("memory_enabled", "true"))
    auto_compact_enabled = is_truthy(settings.get("auto_compact_enabled", "true"))
    compact_threshold = float(settings.get("compact_threshold", "0.72"))
    web_search_enabled = is_truthy(settings.get("web_search_enabled", "false"))
    self_critique_enabled = is_truthy(settings.get("self_critique_enabled", "false")) or latest_user_text.lower().startswith("/verify")
    smart_routing_enabled = is_truthy(settings.get("smart_routing_enabled", "false"))
    fast_model = (settings.get("fast_model") or "").strip()
    embed_model = (settings.get("embed_model") or DEFAULT_EMBED_MODEL).strip()
    force_json_output = latest_user_text.lower().startswith("/json ")

    effort = (payload.effort or "").strip().lower()
    recalled_memories = recall_relevant_memories(latest_user_text) if memory_enabled else []

    # Load all uploaded documents & chunks (including float32 embeddings) attached to this conversation
    with get_db() as conn:
        conv_doc_rows = conn.execute(
            "SELECT * FROM documents WHERE conversation_id = ? ORDER BY created_at ASC",
            (payload.conversation_id,),
        ).fetchall()
        conv_docs = [dict(r) for r in conv_doc_rows]
        chunks_by_doc: Dict[str, List[Dict[str, Any]]] = {}
        has_any_embeddings = False
        for d in conv_docs:
            c_rows = conn.execute(
                "SELECT chunk_index, location, content, tokens, embedding FROM document_chunks WHERE document_id = ? ORDER BY chunk_index ASC",
                (d["id"],),
            ).fetchall()
            parsed_chunks = []
            for c in c_rows:
                cd = dict(c)
                vec = unpack_embedding(cd.pop("embedding", None))
                if vec:
                    has_any_embeddings = True
                cd["embedding_vec"] = vec
                parsed_chunks.append(cd)
            chunks_by_doc[d["id"]] = parsed_chunks

    # Smart Model / Effort Routing
    routed_model, routed_think, route_reason = route_request(
        user_text=latest_user_text,
        default_model=active_model,
        fast_model=fast_model,
        effort=effort,
        has_docs=bool(conv_docs),
        smart_routing_enabled=smart_routing_enabled,
    )
    active_model = routed_model
    if effort == "low":
        base_temp = min(base_temp, 0.4)
    if effort in ("extra", "max"):
        base_ctx = max(base_ctx, 32768)
    think_flag = routed_think if routed_think is not None else (
        True if think_mode == "on" else (False if think_mode == "off" else None)
    )

    # Semantic Vector RAG query embedding when document embeddings exist
    query_embedding = None
    if conv_docs and has_any_embeddings:
        q_embs = await embed_texts(ollama_url, [latest_user_text], embed_model=embed_model)
        if q_embs:
            query_embedding = q_embs[0]

    doc_context_text, doc_images_b64 = select_document_context(
        conv_docs,
        chunks_by_doc,
        latest_user_text,
        token_budget=max(2048, int(base_ctx * 0.42)),
        query_embedding=query_embedding,
    )
    use_vision = False
    if doc_images_b64:
        use_vision = await model_supports_vision(ollama_url, active_model)
        if not use_vision:
            # Non-vision model (e.g. DeepSeek R1): run fast lazy OCR on the uploaded image(s)
            ocr_parts = []
            for idx_img, b64_img in enumerate(doc_images_b64[:4], start=1):
                ocr_txt = await asyncio.to_thread(ocr_base64_image, b64_img)
                if ocr_txt:
                    ocr_parts.append(f"### Extracted Image {idx_img} Text (OCR)\n{ocr_txt}")
            if ocr_parts:
                doc_context_text = (doc_context_text + "\n\n" if doc_context_text else "") + "\n\n".join(ocr_parts)
    # Model-Independent Skills Registry & Strict Document Rules Engine
    with get_db() as conn:
        prior_gen_rows = conn.execute(
            "SELECT id, filename, format, version, spec_json FROM generated_files WHERE conversation_id = ? ORDER BY created_at ASC",
            (payload.conversation_id,),
        ).fetchall()
    existing_artifacts = [dict(r) for r in prior_gen_rows]

    rule_profile = extract_rule_profile(
        latest_user_text,
        has_uploaded_images=bool(doc_images_b64),
        has_uploaded_docs=bool(conv_docs),
    )
    active_skills = activate_skills(
        latest_user_text,
        has_uploaded_docs=bool(conv_docs),
        requested_formats=rule_profile.requested_formats,
        existing_artifacts=existing_artifacts,
    )
    requested_formats = rule_profile.requested_formats
    requested_file_fmt = requested_formats[0] if requested_formats else detect_requested_output_format(latest_user_text)
    image_gen_prompt = None if (payload.document_ids or requested_file_fmt) else extract_image_prompt(latest_user_text)

    # Run callable agent tools (/web, /cve, /ip, /calc or automatic CVE/web lookup)
    tool_context_text, tool_trace = await run_auto_tools_for_prompt(
        latest_user_text, web_search_enabled=web_search_enabled
    )

    async def event_generator() -> AsyncGenerator[str, None]:
        nonlocal conv_dict
        assistant_msg_id = str(uuid.uuid4())
        full_content: List[str] = []
        full_thinking: List[str] = []
        metrics: Dict[str, Any] = {}
        parser = InlineThinkParser()
        started_at = time.perf_counter()

        yield sse_event(
            "meta",
            {
                "conversation_id": payload.conversation_id,
                "user_message_id": user_msg_id,
                "assistant_message_id": assistant_msg_id,
                "title": new_title,
                "model": "sdxl-turbo" if image_gen_prompt else active_model,
                "effort": payload.effort or "",
                "route": "image-gen" if image_gen_prompt else route_reason,
                "recalled_memories": len(recalled_memories),
                "tools": [] if image_gen_prompt else tool_trace,
                "skills": [
                    {"id": s.id, "name": s.name, "category": s.category}
                    for s in active_skills
                ],
                "rule_profile": rule_profile.profile_type,
            },
        )

        # Free local single-GPU Image Generation path (/image <prompt> or "generate an image of ...")
        if image_gen_prompt:
            img_queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()
            loop = asyncio.get_running_loop()

            def _push_progress(step_msg: str) -> None:
                loop.call_soon_threadsafe(img_queue.put_nowait, ("progress", step_msg))

            async def _run_img_job() -> None:
                try:
                    async with _GPU_LOCK:
                        result = await generate_image_single_gpu(
                            prompt=image_gen_prompt,
                            ollama_url=ollama_url,
                            out_dir=GENERATED_DIR,
                            progress_cb=_push_progress,
                        )
                    await img_queue.put(("result", result))
                except Exception as exc:
                    await img_queue.put(("error", str(exc)))

            img_task = asyncio.create_task(_run_img_job())
            img_result: Optional[Dict[str, Any]] = None
            try:
                while True:
                    if await request.is_disconnected():
                        break
                    try:
                        kind, item = await asyncio.wait_for(img_queue.get(), timeout=6.0)
                    except asyncio.TimeoutError:
                        yield ": keepalive\n\n"
                        continue
                    if kind == "progress":
                        step_line = f"{item}\n"
                        full_thinking.append(step_line)
                        yield sse_event("thinking", {"delta": step_line})
                    elif kind == "error":
                        yield sse_event("error", {"error": str(item)})
                        return
                    elif kind == "result":
                        img_result = item
                        break
            finally:
                if not img_task.done():
                    img_task.cancel()

            if not img_result:
                return

            now = utc_now()
            fid = img_result["id"]
            fname = img_result["filename"]
            caption = f"Generated image for **{image_gen_prompt}**"
            gen_record = {
                "id": fid,
                "filename": fname,
                "format": "png",
                "mime_type": "image/png",
                "size_bytes": img_result["size_bytes"],
                "download_url": f"/api/generated/{fid}/download",
            }
            img_metrics = {
                "model": "sdxl-turbo",
                "effort": "",
                "elapsed_sec": img_result["elapsed_sec"],
            }
            with get_db() as conn:
                conn.execute(
                    """
                    INSERT INTO messages (id, conversation_id, role, content, thinking, metrics_json, rating, created_at)
                    VALUES (?, ?, 'assistant', ?, ?, ?, 0, ?)
                    """,
                    (
                        assistant_msg_id,
                        payload.conversation_id,
                        caption,
                        "".join(full_thinking),
                        json.dumps(img_metrics),
                        now,
                    ),
                )
                conn.execute(
                    """
                    INSERT INTO generated_files (id, conversation_id, message_id, filename, format, mime_type, size_bytes, file_path, created_at)
                    VALUES (?, ?, ?, ?, 'png', 'image/png', ?, ?, ?)
                    """,
                    (
                        fid,
                        payload.conversation_id,
                        assistant_msg_id,
                        fname,
                        img_result["size_bytes"],
                        img_result["file_path"],
                        now,
                    ),
                )
                conn.execute(
                    "UPDATE conversations SET updated_at = ? WHERE id = ?",
                    (now, payload.conversation_id),
                )

            yield sse_event("token", {"delta": caption})
            yield sse_event(
                "files_generated",
                {
                    "assistant_message_id": assistant_msg_id,
                    "files": [gen_record],
                    "clean_content": caption,
                },
            )
            yield sse_event(
                "done",
                {
                    "assistant_message_id": assistant_msg_id,
                    "metrics": img_metrics,
                },
            )
            return

        # Check if active unsummarized context exceeds threshold -> auto-compact!
        summarized_until = int(conv_dict.get("summarized_until_rowid") or 0)
        summary_text = (conv_dict.get("summary") or "").strip()
        active_msgs = [m for m in all_msgs if int(m["_rowid"]) > summarized_until]

        est_tokens = (
            estimate_tokens(conv_dict.get("system_prompt") or "")
            + estimate_tokens(summary_text)
            + sum(estimate_tokens(m["content"]) for m in recalled_memories)
            + sum(estimate_tokens(m["content"]) for m in active_msgs)
        )

        if auto_compact_enabled and est_tokens >= int(base_ctx * compact_threshold) and len(active_msgs) >= 6:
            try:
                compacted = await compact_conversation_history(
                    payload.conversation_id, ollama_url, active_model, keep_recent=4
                )
                if compacted.get("compacted"):
                    summary_text = compacted["summary"]
                    summarized_until = int(compacted["summarized_until_rowid"])
                    active_msgs = [m for m in all_msgs if int(m["_rowid"]) > summarized_until]
                    yield sse_event(
                        "compacted",
                        {
                            "summary": summary_text,
                            "summarized_until_rowid": summarized_until,
                            "folded_count": compacted.get("folded_count", 0),
                        },
                    )
            except Exception:
                # Non-fatal: proceed with full history if compaction call fails
                pass

        # KV-Cache Prefix Reuse: place static instructions + static uploaded docs at the stable system prefix
        # so Ollama reuses GPU attention KV cache across follow-up questions!
        system_blocks: List[str] = []
        if (conv_dict.get("system_prompt") or "").strip():
            system_blocks.append(conv_dict["system_prompt"].strip())
        system_blocks.append(build_rules_prompt(rule_profile))
        skills_prompt = build_skills_prompt_block(active_skills)
        if skills_prompt:
            system_blocks.append(skills_prompt)
        if existing_artifacts and rule_profile.is_edit_request:
            latest_art = existing_artifacts[-1]
            latest_spec_str = str(latest_art.get("spec_json") or "")[:6000]
            if latest_spec_str:
                system_blocks.append(
                    f"[Existing Artifact Context for Editing: {latest_art['filename']} (v{latest_art.get('version', 1)})]\n"
                    f"{latest_spec_str}\n"
                    "Apply the user's requested edits cleanly while preserving untouched sections."
                )
        if doc_context_text:
            system_blocks.append(doc_context_text)
        for cid in payload.context_ids:
            card = CONTEXT_CARDS.get(cid)
            if card:
                system_blocks.append(f"[{card['name']}]\n{card['content']}")
        if recalled_memories:
            mem_lines = "\n".join(f"- ({m['category']}) {m['content']}" for m in recalled_memories)
            system_blocks.append(
                "[Long-Term Memory — Facts remembered from earlier sessions]\n" + mem_lines
            )
        if summary_text:
            system_blocks.append(
                "[Earlier Conversation Summary — Compacted to save context window]\n" + summary_text
            )
        if effort == "max":
            system_blocks.append(
                "Reasoning Mode: MAX. Carefully verify edge cases, input validation, and security assumptions step by step before answering."
            )

        ollama_messages: List[Dict[str, Any]] = []
        if system_blocks:
            ollama_messages.append({"role": "system", "content": "\n\n".join(system_blocks)})
        for idx_m, m in enumerate(active_msgs):
            is_latest_user = idx_m == len(active_msgs) - 1 and m["role"] == "user"
            msg_content = m["content"]
            if is_latest_user and tool_context_text:
                msg_content = f"{tool_context_text}\n\n---\nUser request:\n{msg_content}"
            elif is_latest_user and conv_docs and payload.document_ids:
                names = ", ".join(d["filename"] for d in conv_docs if d["id"] in payload.document_ids)
                if names:
                    msg_content = f"[Newly attached file(s): {names} — full extracted content is provided above in system context]\n\n{msg_content}"
            entry: Dict[str, Any] = {"role": m["role"], "content": msg_content}
            if use_vision and doc_images_b64 and is_latest_user:
                entry["images"] = doc_images_b64[:4]
            ollama_messages.append(entry)

        ollama_body: Dict[str, Any] = {
            "model": active_model,
            "messages": ollama_messages,
            "stream": True,
            "keep_alive": "30m",
            "options": {
                "temperature": base_temp,
                "top_p": float(settings.get("top_p", "0.9")),
                "num_ctx": base_ctx,
            },
        }
        if think_flag is not None:
            ollama_body["think"] = think_flag
        if force_json_output:
            ollama_body["format"] = "json"

        timeout = httpx.Timeout(connect=20.0, read=130.0, write=30.0, pool=20.0)
        queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()

        async def pump_ollama() -> None:
            try:
                async with _GPU_LOCK:
                    async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
                        async with client.stream(
                            "POST", f"{ollama_url}/api/chat", json=ollama_body
                        ) as resp:
                            if resp.status_code != 200:
                                raw_err = (await resp.aread()).decode("utf-8", errors="replace")
                                if resp.status_code == 403:
                                    err_msg = (
                                        "Ollama returned 403 Forbidden. Restart your Colab tunnel with "
                                        '--http-host-header="localhost:11434".'
                                    )
                                else:
                                    err_msg = f"Ollama HTTP {resp.status_code}: {raw_err[:300]}"
                                await queue.put(("error", err_msg))
                                return

                            async for line in resp.aiter_lines():
                                if line.strip():
                                    await queue.put(("line", line))
            except httpx.ConnectError:
                await queue.put(
                    (
                        "error",
                        f"Could not connect to {ollama_url}. Check that your Google Colab runtime and tunnel are still running.",
                    )
                )
            except Exception as exc:
                await queue.put(("error", f"Streaming error: {exc}"))
            finally:
                await queue.put(("eof", None))

        pump_task = asyncio.create_task(pump_ollama())
        last_chunk_at = time.perf_counter()
        MAX_IDLE_STREAM_SEC = 120.0
        try:
            while True:
                if await request.is_disconnected():
                    break
                try:
                    kind, item = await asyncio.wait_for(queue.get(), timeout=6.0)
                except asyncio.TimeoutError:
                    if time.perf_counter() - last_chunk_at >= MAX_IDLE_STREAM_SEC:
                        yield sse_event(
                            "error",
                            {"error": "Model stalled for over 2 minutes without output. Please try again."},
                        )
                        return
                    # Send SSE heartbeat comment so proxies (localhost.run / Cloudflare) never drop idle streams
                    yield ": keepalive\n\n"
                    continue

                last_chunk_at = time.perf_counter()

                if kind == "eof":
                    break
                if kind == "error":
                    yield sse_event("error", {"error": str(item)})
                    return

                try:
                    chunk = json.loads(item)
                except json.JSONDecodeError:
                    continue

                if chunk.get("error"):
                    yield sse_event("error", {"error": str(chunk["error"])})
                    return

                msg = chunk.get("message") or {}
                native_think = msg.get("thinking") or ""
                raw_content = msg.get("content") or ""

                if native_think:
                    full_thinking.append(native_think)
                    yield sse_event("thinking", {"delta": native_think})

                if raw_content:
                    inline_think, clean_content = parser.feed(raw_content)
                    if inline_think:
                        full_thinking.append(inline_think)
                        yield sse_event("thinking", {"delta": inline_think})
                    if clean_content:
                        full_content.append(clean_content)
                        yield sse_event("token", {"delta": clean_content})

                if chunk.get("done"):
                    rem_think, rem_content = parser.flush()
                    if rem_think:
                        full_thinking.append(rem_think)
                        yield sse_event("thinking", {"delta": rem_think})
                    if rem_content:
                        full_content.append(rem_content)
                        yield sse_event("token", {"delta": rem_content})

                    elapsed = round(time.perf_counter() - started_at, 2)
                    eval_count = chunk.get("eval_count")
                    eval_duration_ns = chunk.get("eval_duration")
                    prompt_eval_count = chunk.get("prompt_eval_count")
                    tok_per_sec = None
                    if eval_count and eval_duration_ns:
                        tok_per_sec = round(eval_count / (eval_duration_ns / 1e9), 1)
                    metrics = {
                        "model": active_model,
                        "effort": payload.effort or "",
                        "elapsed_sec": elapsed,
                        "eval_count": eval_count,
                        "prompt_eval_count": prompt_eval_count,
                        "tokens_per_sec": tok_per_sec,
                    }
                    break
        finally:
            if not pump_task.done():
                pump_task.cancel()
                try:
                    await pump_task
                except (asyncio.CancelledError, Exception):
                    pass

        final_content = "".join(full_content)
        final_thinking = "".join(full_thinking)
        generated_records: List[Dict[str, Any]] = []

        # 2-Pass Self-Critique & Security Hardening (when enabled or /verify used)
        if self_critique_enabled and final_content and "```" in final_content:
            refined = await self_critique_response(ollama_url, active_model, latest_user_text, final_content)
            if refined:
                final_content = refined
                yield sse_event(
                    "refined",
                    {"assistant_message_id": assistant_msg_id, "content": final_content},
                )

        # Parse & materialize ALL ```from-doc, ```from-chart, and ```from-diagram blocks
        # via the centralized, model-independent Document Rules & Validation Engine
        if final_content:
            primary_skill_id = active_skills[0].id if active_skills else ""
            doc_specs = extract_doc_requests(final_content)
            chart_specs = extract_chart_requests(final_content)
            diagram_specs = extract_diagram_requests(final_content)

            # Respect Missing Evidence Gate: never auto-synthesize a fake file if mandatory evidence was missing
            if not doc_specs and requested_formats and not rule_profile.missing_evidence_items:
                for fmt_req in requested_formats:
                    doc_specs.append(
                        {
                            "format": fmt_req,
                            "filename": conv_dict.get("title") or "from_document",
                            "title": conv_dict.get("title") or "Document",
                            "subtitle": "Generated by FROM",
                            "markdown": final_content,
                        }
                    )

            all_artifact_specs: List[tuple[Dict[str, Any], str]] = [
                (sp, primary_skill_id) for sp in doc_specs
            ]
            for ch in chart_specs:
                all_artifact_specs.append(
                    ({**ch, "format": "svg", "filename": ch.get("filename") or ch.get("title") or "chart"}, "chart-graph-generator")
                )
            for dg in diagram_specs:
                all_artifact_specs.append(
                    ({**dg, "format": "svg", "filename": dg.get("filename") or dg.get("title") or "diagram"}, "diagram-flowchart-generator")
                )

            parent_art = existing_artifacts[-1] if (existing_artifacts and rule_profile.is_edit_request) else None
            for spec, sk_id in all_artifact_specs:
                try:
                    fid, fname, out_fmt, fsize, validation, norm_spec = generate_validated_artifact(
                        spec, GENERATED_DIR, profile=rule_profile
                    )
                    next_ver = (int(parent_art.get("version") or 1) + 1) if (parent_art and parent_art.get("format") == out_fmt) else 1
                    parent_id = str(parent_art["id"]) if (parent_art and parent_art.get("format") == out_fmt and rule_profile.preserve_original_on_edit) else ""
                    rec = _persist_generated_artifact(
                        file_id=fid,
                        conversation_id=payload.conversation_id,
                        message_id=assistant_msg_id,
                        filename=fname,
                        fmt=out_fmt,
                        size_bytes=fsize,
                        version=next_ver,
                        parent_id=parent_id,
                        skill_id=sk_id,
                        rule_profile_type=rule_profile.profile_type,
                        validation=validation,
                        spec=norm_spec,
                    )
                    generated_records.append(rec)
                except Exception:
                    continue
            if generated_records:
                cleaned_display = strip_doc_blocks(final_content)
                if cleaned_display:
                    final_content = cleaned_display

        if final_content or final_thinking:
            now = utc_now()
            with get_db() as conn:
                conn.execute(
                    """
                    INSERT INTO messages (id, conversation_id, role, content, thinking, metrics_json, rating, created_at)
                    VALUES (?, ?, 'assistant', ?, ?, ?, 0, ?)
                    """,
                    (
                        assistant_msg_id,
                        payload.conversation_id,
                        final_content,
                        final_thinking,
                        json.dumps(metrics),
                        now,
                    ),
                )
                conn.execute(
                    "UPDATE conversations SET updated_at = ? WHERE id = ?",
                    (now, payload.conversation_id),
                )

            # Non-blocking background cross-chat memory extraction
            if memory_enabled and final_content and not payload.regenerate:
                task = asyncio.create_task(
                    extract_memories_background(
                        payload.conversation_id,
                        latest_user_text,
                        final_content,
                        ollama_url,
                        active_model,
                    )
                )
                _BACKGROUND_TASKS.add(task)
                task.add_done_callback(_BACKGROUND_TASKS.discard)

        if generated_records:
            yield sse_event(
                "files_generated",
                {
                    "assistant_message_id": assistant_msg_id,
                    "files": generated_records,
                    "clean_content": final_content,
                },
            )

        yield sse_event(
            "done",
            {
                "assistant_message_id": assistant_msg_id,
                "metrics": metrics,
            },
        )

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "X-Accel-Buffering": "no",
        },
    )


# --- Serve compiled React frontend from static/ ---

assets_dir = STATIC_DIR / "assets"
if assets_dir.exists():
    app.mount("/assets", StaticFiles(directory=str(assets_dir)), name="assets")


@app.get("/favicon.ico")
def no_favicon():
    return Response(status_code=204)


@app.get("/{full_path:path}")
def serve_spa(full_path: str):
    if full_path.startswith("api/"):
        return JSONResponse(status_code=404, content={"detail": "Not found"})
    candidate = STATIC_DIR / full_path
    if full_path and candidate.is_file():
        return FileResponse(candidate)
    index_file = STATIC_DIR / "index.html"
    if index_file.exists():
        return FileResponse(index_file)
    return JSONResponse(
        status_code=503,
        content={"detail": "Frontend build not found. Run `npm run build` in frontend/."},
    )


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", "8000"))
    uvicorn.run("app:app", host="127.0.0.1", port=port, reload=False)
