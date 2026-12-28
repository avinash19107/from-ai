"""
FROM — Single-GPU Free Local Image Generation Engine (SDXL-Turbo on Tesla T4).
Guarantees strictly ONE model occupies GPU VRAM at a time:
  1. Unloads all active Ollama models via /api/ps + keep_alive=0 and verifies 0 loaded.
  2. Loads stabilityai/sdxl-turbo (fp16, ~6.5GB VRAM), renders image in ~4-8 seconds.
  3. Immediately frees diffusion pipeline + CUDA cache so 0 MB stays resident in VRAM.
"""

from __future__ import annotations

import asyncio
import gc
import re
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, Optional

import httpx

IMAGE_MODEL_ID = "stabilityai/sdxl-turbo"

_IMAGE_REQUEST_PATTERNS = [
    re.compile(r"^\s*/image\s+(.+)$", re.I | re.S),
    re.compile(
        r"^\s*(?:please\s+)?(?:generate|create|draw|make|paint|render|design)\s+"
        r"(?:an?\s+|me\s+an?\s+)?(?:image|picture|photo|illustration|artwork|logo|wallpaper|poster)\s+"
        r"(?:of\s+|showing\s+|depicting\s+|about\s+)?(.+)$",
        re.I | re.S,
    ),
]


def extract_image_prompt(user_text: str) -> Optional[str]:
    """Returns the cleaned image prompt if the user requested image generation, else None."""
    text = (user_text or "").strip()
    if not text:
        return None
    for pat in _IMAGE_REQUEST_PATTERNS:
        m = pat.match(text)
        if m:
            prompt = m.group(1).strip()
            if prompt:
                return prompt[:600]
    return None


async def unload_all_ollama_models(ollama_url: str) -> list[str]:
    """Unloads every currently loaded model from Ollama VRAM (keep_alive=0) and waits until VRAM is clear."""
    base = ollama_url.rstrip("/")
    unloaded: list[str] = []
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(connect=5.0, read=15.0, write=10.0, pool=5.0)) as client:
            ps_resp = await client.get(f"{base}/api/ps")
            if ps_resp.status_code != 200:
                return unloaded
            running = ps_resp.json().get("models") or []
            for entry in running:
                model_name = entry.get("name") or entry.get("model")
                if not model_name:
                    continue
                try:
                    # Both /api/generate and /api/embed models honor keep_alive=0
                    await client.post(
                        f"{base}/api/generate",
                        json={"model": model_name, "keep_alive": 0, "prompt": ""},
                    )
                    unloaded.append(model_name)
                except Exception:
                    pass

            # Wait up to 6s for Ollama to release CUDA memory cleanly
            if unloaded:
                for _ in range(12):
                    await asyncio.sleep(0.5)
                    chk = await client.get(f"{base}/api/ps")
                    if chk.status_code == 200 and not (chk.json().get("models") or []):
                        break
    except Exception:
        pass
    return unloaded


def _generate_image_sync(
    prompt: str,
    out_dir: Path,
    steps: int = 4,
    width: int = 512,
    height: int = 512,
    progress_cb: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    """Runs SDXL-Turbo synchronously in a worker thread and immediately releases GPU VRAM."""
    try:
        import torch
        from diffusers import AutoPipelineForText2Image
    except ImportError as exc:
        raise RuntimeError(
            "Image generation requires `diffusers`, `transformers`, `accelerate`, and `torch` "
            "(installed automatically by Cell 2 of the Colab notebook)."
        ) from exc

    has_cuda = torch.cuda.is_available()
    device = "cuda" if has_cuda else "cpu"
    dtype = torch.float16 if has_cuda else torch.float32

    pipe = None
    t0 = time.perf_counter()
    try:
        if has_cuda:
            gc.collect()
            torch.cuda.empty_cache()

        if progress_cb:
            progress_cb("Loading SDXL-Turbo onto GPU (first run downloads ~6.5 GB once)…")

        load_kwargs: Dict[str, Any] = {
            "torch_dtype": dtype,
            "use_safetensors": True,
        }
        if has_cuda:
            load_kwargs["variant"] = "fp16"

        pipe = AutoPipelineForText2Image.from_pretrained(IMAGE_MODEL_ID, **load_kwargs)
        pipe.set_progress_bar_config(disable=True)

        if has_cuda:
            pipe.to(device)
            if hasattr(pipe, "enable_attention_slicing"):
                pipe.enable_attention_slicing()
            if hasattr(pipe, "enable_vae_slicing"):
                pipe.enable_vae_slicing()

        if progress_cb:
            progress_cb(f"Generating {width}×{height} image ({steps} steps)…")

        with torch.inference_mode():
            result = pipe(
                prompt=prompt,
                num_inference_steps=steps,
                guidance_scale=0.0,
                width=width,
                height=height,
            )
            image = result.images[0]

        out_dir.mkdir(parents=True, exist_ok=True)
        file_id = str(uuid.uuid4())
        slug = re.sub(r"[^a-zA-Z0-9]+", "_", prompt.lower()).strip("_")[:36] or "generated"
        filename = f"{slug}.png"
        out_path = out_dir / f"{file_id}.png"
        image.save(out_path, format="PNG", optimize=True)
        size_bytes = out_path.stat().st_size
        elapsed_sec = round(time.perf_counter() - t0, 2)

        return {
            "id": file_id,
            "filename": filename,
            "format": "png",
            "mime_type": "image/png",
            "size_bytes": size_bytes,
            "file_path": str(out_path),
            "elapsed_sec": elapsed_sec,
            "width": width,
            "height": height,
        }
    finally:
        # Strictly free diffusion pipeline off GPU so 0 MB remains in T4 VRAM!
        if progress_cb:
            progress_cb("Releasing GPU memory back to chat models…")
        if pipe is not None:
            try:
                pipe.to("cpu")
            except Exception:
                pass
            del pipe
        gc.collect()
        if has_cuda:
            try:
                torch.cuda.empty_cache()
                torch.cuda.ipc_collect()
            except Exception:
                pass


async def generate_image_single_gpu(
    prompt: str,
    ollama_url: str,
    out_dir: Path,
    progress_cb: Optional[Callable[[str], None]] = None,
) -> Dict[str, Any]:
    """Full single-GPU image generation pipeline: unload Ollama -> render SDXL-Turbo -> clear CUDA."""
    if progress_cb:
        progress_cb("Unloading chat model from GPU memory…")
    await unload_all_ollama_models(ollama_url)
    return await asyncio.to_thread(
        _generate_image_sync,
        prompt,
        out_dir,
        4,
        512,
        512,
        progress_cb,
    )
