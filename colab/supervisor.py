"""
FROM — Google Colab All-in-One Backend + Ollama + Cloudflare Tunnel Supervisor.
- Avoids duplicate processes and unnecessary model re-downloads.
- Uses HTTP/2 Cloudflare tunnel with log file output (no PIPE deadlocks).
- Waits for tunnel registration + DNS propagation before probing (avoids NXDOMAIN caching).
- Strictly verifies /api/health (backend + Ollama + model_ready) before publishing to GitHub.
"""

from __future__ import annotations

import base64
import json
import os
import re
import signal
import subprocess
import sys
import time
from datetime import datetime, timezone
from urllib.parse import urlparse

import requests

GITHUB_REPO = os.environ.get("GITHUB_REPO", "").strip()
GITHUB_TOKEN = os.environ.get("GITHUB_TOKEN", "").strip()
GITHUB_BRANCH = os.environ.get("GITHUB_BRANCH", "main").strip() or "main"
REPO_DIR = os.environ.get("REPO_DIR", "/content/from-ai").strip()
DATA_DIR = os.environ.get("FROM_DATA_DIR", "/content/drive/MyDrive/from-ai/data").strip()
REQUIRED_MODELS = ["qwen3.5:9b-q4_K_M", "deepseek-r1:8b", "nomic-embed-text"]
TUNNEL_LOG = "/tmp/cloudflared.log"
FALLBACK_TUNNEL_LOG = "/tmp/fallback_tunnel.log"
URL_RE = re.compile(r"https://[a-zA-Z0-9-]+\.trycloudflare\.com")
LHR_URL_RE = re.compile(r"https://[a-zA-Z0-9.-]+\.lhr\.life")


def log(msg: str) -> None:
    print(f"[Supervisor] {msg}", flush=True)


def is_http_ok(url: str, timeout: int = 5) -> bool:
    try:
        return requests.get(url, timeout=timeout).status_code == 200
    except Exception:
        return False


def get_local_health() -> dict | None:
    try:
        r = requests.get("http://127.0.0.1:8000/api/health", timeout=6)
        if r.status_code == 200:
            return r.json()
    except Exception:
        return None
    return None


def ensure_image_deps() -> None:
    """Ensures diffusers/accelerate/safetensors are installed for free local SDXL-Turbo image generation."""
    try:
        import diffusers  # noqa: F401
        import accelerate  # noqa: F401
        return
    except ImportError:
        log("Installing SDXL-Turbo image generation libraries (diffusers, transformers, accelerate, safetensors)...")
        subprocess.run(
            ["pip", "install", "-q", "diffusers", "transformers", "accelerate", "safetensors"],
            check=False,
        )


def ensure_ollama(force_restart: bool = False) -> None:
    if force_restart:
        subprocess.run(["pkill", "-f", "ollama serve"], stderr=subprocess.DEVNULL)
        time.sleep(1.5)
    if is_http_ok("http://127.0.0.1:11434/api/tags", timeout=4):
        return
    env = os.environ.copy()
    env["OLLAMA_HOST"] = "127.0.0.1:11434"
    env["OLLAMA_ORIGINS"] = "*"
    env["OLLAMA_FLASH_ATTENTION"] = "1"
    env["OLLAMA_KV_CACHE_TYPE"] = "q8_0"
    # Strictly enforce ONLY ONE model loaded in T4 GPU VRAM at any moment!
    env["OLLAMA_MAX_LOADED_MODELS"] = "1"
    env["OLLAMA_NUM_PARALLEL"] = "1"
    subprocess.Popen(
        ["ollama", "serve"],
        stdout=open("/tmp/ollama.log", "a"),
        stderr=subprocess.STDOUT,
        env=env,
    )
    for _ in range(35):
        if is_http_ok("http://127.0.0.1:11434/api/tags", timeout=3):
            log("Ollama server ready (strict single-model VRAM lock: OLLAMA_MAX_LOADED_MODELS=1).")
            return
        time.sleep(1)
    raise RuntimeError("Ollama server failed to start — check /tmp/ollama.log")


def ensure_models() -> None:
    resp = requests.get("http://127.0.0.1:11434/api/tags", timeout=10).json()
    installed = {m.get("name") for m in resp.get("models", [])}
    for model in REQUIRED_MODELS:
        if not any(name and (name == model or name.startswith(model + ":")) for name in installed):
            log(f"Pulling missing model: {model}...")
            subprocess.run(["ollama", "pull", model], check=True)
        else:
            log(f"Model already present (skipping download): {model}")


def ensure_backend(force_restart: bool = False) -> None:
    if force_restart:
        subprocess.run(["pkill", "-f", "uvicorn app:app"], stderr=subprocess.DEVNULL)
        time.sleep(1.5)

    if not is_http_ok("http://127.0.0.1:8000/api/health", timeout=4):
        env = os.environ.copy()
        env["FROM_DATA_DIR"] = DATA_DIR
        env["PORT"] = "8000"
        subprocess.Popen(
            ["python3", "-m", "uvicorn", "app:app", "--host", "127.0.0.1", "--port", "8000"],
            cwd=REPO_DIR,
            stdout=open("/tmp/from_backend.log", "a"),
            stderr=subprocess.STDOUT,
            env=env,
        )
        for _ in range(30):
            if is_http_ok("http://127.0.0.1:8000/api/health", timeout=3):
                log("FROM FastAPI backend ready.")
                break
            time.sleep(1)
        else:
            raise RuntimeError("FROM FastAPI backend failed to start — check /tmp/from_backend.log")

    # Make sure DB settings point to local Colab Ollama & T4-safe num_ctx (16384 fits 100% in 16GB VRAM)
    try:
        cur_s = requests.get("http://127.0.0.1:8000/api/settings", timeout=6).json().get("settings", {})
        patch: dict = {}
        if cur_s.get("ollama_url") != "http://127.0.0.1:11434":
            patch["ollama_url"] = "http://127.0.0.1:11434"
        if str(cur_s.get("num_ctx", "")) == "32768":
            patch["num_ctx"] = 16384
        if patch:
            log(f"Applying Colab T4 optimal settings: {patch}")
            lock_key = os.environ.get("COLAB_LOCK_KEY", "1234").strip()
            requests.put(
                "http://127.0.0.1:8000/api/settings",
                headers={"X-Colab-Key": lock_key},
                json=patch,
                timeout=8,
            )
    except Exception as exc:
        log(f"Settings sync check skipped: {exc}")

    health = get_local_health()
    if not health or not (health.get("ok") and health.get("model_ready")):
        log(f"Local /api/health not ready yet: {health}")


def prewarm_model() -> None:
    """Preloads Qwen 3.5 into Tesla T4 VRAM so the very first user chat replies in ~1-2s."""
    model = REQUIRED_MODELS[0]
    log(f"Pre-warming {model} into Tesla T4 GPU VRAM (keep_alive=30m)...")
    try:
        r = requests.post(
            "http://127.0.0.1:11434/api/chat",
            json={
                "model": model,
                "messages": [],
                "keep_alive": "30m",
                "options": {"num_ctx": 16384},
            },
            timeout=120,
        )
        if r.status_code == 200:
            log(f"{model} is hot in GPU VRAM!")
        else:
            log(f"Model pre-warm returned HTTP {r.status_code}: {r.text[:160]}")
    except Exception as exc:
        log(f"Model pre-warm warning (non-fatal): {exc}")


def publish_endpoint_to_github(public_url: str) -> bool:
    if not GITHUB_REPO or not GITHUB_TOKEN:
        log("GITHUB_REPO or GITHUB_TOKEN not set — skipping GitHub sync.")
        return False

    api_url = f"https://api.github.com/repos/{GITHUB_REPO}/contents/colab_endpoint.json"
    headers = {
        "Authorization": f"Bearer {GITHUB_TOKEN}",
        "Accept": "application/vnd.github+json",
    }
    sha = None
    cur = requests.get(api_url, headers=headers, params={"ref": GITHUB_BRANCH}, timeout=12)
    if cur.status_code == 200:
        sha = cur.json().get("sha")

    payload_obj = {
        "backend_url": public_url,
        "model": REQUIRED_MODELS[0],
        "status": "ready",
        "updated_at": datetime.now(timezone.utc).isoformat(),
    }
    encoded = base64.b64encode((json.dumps(payload_obj, indent=2) + "\n").encode("utf-8")).decode("ascii")
    body: dict = {
        "message": f"chore: update colab endpoint ({datetime.now(timezone.utc).strftime('%H:%M UTC')})",
        "content": encoded,
        "branch": GITHUB_BRANCH,
    }
    if sha:
        body["sha"] = sha
    put = requests.put(api_url, headers=headers, json=body, timeout=15)
    if put.status_code in (200, 201):
        log(f"Published verified endpoint to GitHub: {public_url}")
        return True
    log(f"GitHub publish error ({put.status_code}): {put.text[:260]}")
    return False


def stop_existing_tunnels() -> None:
    subprocess.run(["pkill", "-f", "/tmp/cloudflared tunnel"], stderr=subprocess.DEVNULL)
    subprocess.run(["pkill", "-f", "nokey@localhost.run"], stderr=subprocess.DEVNULL)
    time.sleep(1)


def start_fallback_ssh_tunnel() -> tuple[subprocess.Popen | None, str | None, bool]:
    """Fallback HTTPS tunnel via localhost.run (zero signup, no interstitial page) when Cloudflare returns 429."""
    stop_existing_tunnels()
    log("Cloudflare quick tunnel rate-limited (429) — launching instant HTTPS fallback tunnel (localhost.run)...")
    log_fh = open(FALLBACK_TUNNEL_LOG, "w", encoding="utf-8")
    proc = subprocess.Popen(
        [
            "ssh",
            "-T",
            "-o", "BatchMode=yes",
            "-o", "StrictHostKeyChecking=no",
            "-o", "UserKnownHostsFile=/dev/null",
            "-o", "ServerAliveInterval=30",
            "-o", "ServerAliveCountMax=3",
            "-o", "ExitOnForwardFailure=yes",
            "-R", "80:127.0.0.1:8000",
            "nokey@localhost.run",
        ],
        stdin=subprocess.DEVNULL,
        stdout=log_fh,
        stderr=subprocess.STDOUT,
    )
    url: str | None = None
    deadline = time.time() + 30
    while time.time() < deadline:
        if proc.poll() is not None:
            break
        try:
            content = open(FALLBACK_TUNNEL_LOG, "r", encoding="utf-8", errors="ignore").read()
        except Exception:
            content = ""
        m = LHR_URL_RE.search(content)
        if m:
            url = m.group(0)
            log(f"Fallback HTTPS tunnel ready: {url}")
            return proc, url, True
        time.sleep(0.5)

    try:
        tail = open(FALLBACK_TUNNEL_LOG, "r", encoding="utf-8", errors="ignore").read()[-500:]
        log(f"Fallback tunnel failed to start. Log tail:\n{tail}")
    except Exception:
        pass
    return proc, None, False


def start_tunnel() -> tuple[subprocess.Popen | None, str | None, bool]:
    """Starts cloudflared (primary) and falls back to localhost.run if Cloudflare rate-limits (429)."""
    stop_existing_tunnels()
    log_fh = open(TUNNEL_LOG, "w", encoding="utf-8")
    proc = subprocess.Popen(
        [
            "/tmp/cloudflared",
            "tunnel",
            "--no-autoupdate",
            "--protocol",
            "http2",
            "--url",
            "http://127.0.0.1:8000",
            "--http-host-header=localhost:8000",
        ],
        stdout=log_fh,
        stderr=subprocess.STDOUT,
    )

    url: str | None = None
    registered = False
    rate_limited = False
    deadline = time.time() + 45

    while time.time() < deadline:
        if proc.poll() is not None:
            break
        try:
            content = open(TUNNEL_LOG, "r", encoding="utf-8", errors="ignore").read()
        except Exception:
            content = ""
        if not url:
            m = URL_RE.search(content)
            if m:
                url = m.group(0)
                log(f"Tunnel URL allocated: {url} (waiting for Cloudflare edge registration...)")
        if "Registered tunnel connection" in content:
            registered = True
            if url:
                break
        if "429" in content or "rate limit" in content.lower():
            rate_limited = True
            break
        time.sleep(0.6)

    if rate_limited:
        return start_fallback_ssh_tunnel()

    if not url:
        try:
            tail = open(TUNNEL_LOG, "r", encoding="utf-8", errors="ignore").read()[-600:]
            log(f"No tunnel URL found. cloudflared log tail:\n{tail}")
        except Exception:
            pass
        return start_fallback_ssh_tunnel()

    return proc, url, registered


def resolve_ip_via_doh(host: str) -> str | None:
    """Resolves A record via Cloudflare 1.1.1.1 DoH (bypasses Colab's container DNS which fails on *.trycloudflare.com)."""
    try:
        r = requests.get(
            "https://1.1.1.1/dns-query",
            params={"name": host, "type": "A"},
            headers={"Accept": "application/dns-json"},
            timeout=5,
        )
        data = r.json()
        if data.get("Status") == 0:
            for ans in data.get("Answer") or []:
                if ans.get("type") == 1 and ans.get("data"):
                    return str(ans["data"])
    except Exception:
        pass
    return None


def probe_public_health_json(public_url: str, resolved_ip: str | None = None, timeout: int = 8) -> tuple[dict | None, str]:
    """Probes public_url/api/health using curl --resolve when an IP is known (bypasses Colab DNS bug while keeping full TLS + SNI verification)."""
    host = urlparse(public_url).hostname or ""
    target = f"{public_url.rstrip('/')}/api/health"
    ip = resolved_ip or (resolve_ip_via_doh(host) if host.endswith(".trycloudflare.com") else None)

    if ip and host:
        try:
            res = subprocess.run(
                [
                    "curl",
                    "-sS",
                    "--max-time",
                    str(timeout),
                    "--resolve",
                    f"{host}:443:{ip}",
                    target,
                ],
                capture_output=True,
                text=True,
                timeout=timeout + 3,
            )
            if res.returncode == 0 and res.stdout.strip():
                return json.loads(res.stdout), "ok"
            err = (res.stderr or res.stdout or f"curl exit {res.returncode}").strip()[:200]
            return None, err
        except Exception as exc:
            return None, f"{type(exc).__name__}: {exc}"

    try:
        r = requests.get(target, timeout=timeout)
        if r.status_code == 200:
            return r.json(), "ok"
        return None, f"HTTP {r.status_code}: {r.text[:160]}"
    except Exception as exc:
        return None, f"{type(exc).__name__}: {exc}"


def verify_public_health(public_url: str) -> tuple[bool, str, str | None]:
    """Waits for DNS propagation (1.1.1.1 DoH for trycloudflare), then strictly verifies end-to-end TLS /api/health."""
    host = urlparse(public_url).hostname or ""
    resolved_ip: str | None = None
    if host.endswith(".trycloudflare.com"):
        for _ in range(8):
            resolved_ip = resolve_ip_via_doh(host)
            if resolved_ip:
                log(f"DNS propagated via 1.1.1.1 ({host} -> {resolved_ip})")
                break
            time.sleep(2)
        if not resolved_ip:
            return False, f"Cloudflare quick-tunnel DNS did not propagate for {host} (NXDOMAIN on 1.1.1.1)", None
    time.sleep(2)

    last_err = "unknown error"
    for attempt in range(1, 7):
        h, err = probe_public_health_json(public_url, resolved_ip=resolved_ip, timeout=8)
        if h is not None:
            if h.get("ok") and h.get("model_ready"):
                return True, "ok", resolved_ip
            last_err = f"health not ready: {h}"
        else:
            last_err = err
        log(f"Public health check {attempt}/6 pending ({last_err})")
        time.sleep(3)
    return False, last_err, resolved_ip


def main() -> None:
    os.makedirs(DATA_DIR, exist_ok=True)
    ensure_image_deps()
    ensure_ollama(force_restart=True)
    ensure_models()
    prewarm_model()
    ensure_backend(force_restart=True)

    local_h = get_local_health()
    log(f"Verified local /api/health: {local_h}")

    tunnel_proc: subprocess.Popen | None = None
    active_url: str | None = None
    active_ip: str | None = None
    consecutive_failures = 0
    backoff_sec = 20

    def handle_sig(_sig, _frame):
        stop_existing_tunnels()
        sys.exit(0)

    signal.signal(signal.SIGTERM, handle_sig)

    while True:
        try:
            ensure_ollama()
            ensure_backend()

            proc_dead = tunnel_proc is None or tunnel_proc.poll() is not None
            health_ok = False
            if active_url and not proc_dead:
                h, _ = probe_public_health_json(active_url, resolved_ip=active_ip, timeout=10)
                health_ok = bool(h and h.get("ok") and h.get("model_ready"))

            if proc_dead or not active_url:
                need_new_tunnel = True
            elif not health_ok:
                consecutive_failures += 1
                log(f"Tunnel health check failed ({consecutive_failures}/2) for {active_url}")
                need_new_tunnel = consecutive_failures >= 2
            else:
                consecutive_failures = 0
                need_new_tunnel = False

            if need_new_tunnel:
                log("Launching fresh Cloudflare tunnel...")
                tunnel_proc, new_url, registered = start_tunnel()
                ok, reason, ip = (False, "tunnel failed to register", None)
                if new_url and registered:
                    log("Tunnel edge registered — verifying end-to-end /api/health...")
                    ok, reason, ip = verify_public_health(new_url)

                # If Cloudflare quick tunnel failed (429 or NXDOMAIN), immediately fail over to localhost.run HTTPS!
                if not ok and (not new_url or new_url.endswith(".trycloudflare.com")):
                    log(f"Cloudflare quick tunnel unavailable ({reason}) — switching immediately to localhost.run HTTPS...")
                    tunnel_proc, new_url, registered = start_fallback_ssh_tunnel()
                    if new_url and registered:
                        log("Fallback tunnel registered — verifying end-to-end /api/health...")
                        ok, reason, ip = verify_public_health(new_url)

                if ok and new_url:
                    active_url = new_url
                    active_ip = ip
                    consecutive_failures = 0
                    backoff_sec = 20
                    publish_endpoint_to_github(active_url)
                    log("READY! Your Vercel FROM app will auto-connect within seconds.")
                else:
                    log(f"Tunnel verification failed ({reason}); retrying after {backoff_sec}s...")
                    active_url = None
                    active_ip = None
                    time.sleep(backoff_sec)
                    backoff_sec = min(90, backoff_sec + 15)
                    continue
        except KeyboardInterrupt:
            log("Supervisor stopped by user.")
            stop_existing_tunnels()
            break
        except Exception as exc:
            log(f"Error: {exc}")

        time.sleep(20)


if __name__ == "__main__":
    main()
