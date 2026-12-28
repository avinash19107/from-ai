# FROM

A minimal, pure-black Gargantua AI workspace supporting **Ollama on Google Colab (Tesla T4 GPU)** with universal file uploads, downloadable document generation, semantic Vector RAG, cross-chat memory, auto-compaction, agentic tools, Python sandbox, eval harness, and **GitHub + Vercel zero-copy-paste auto-sync**.

## Deploy to GitHub + Vercel + Google Colab (100% Free)

### 1. Push this folder to GitHub
```powershell
cd C:\Users\kasuk\from-ai
git init
git add .
git commit -m "Initial commit: FROM AI workspace"
git branch -M main
git remote add origin https://github.com/<YOUR_USERNAME>/from-ai.git
git push -u origin main
```
*(Note: `.gitignore` automatically excludes `.venv/`, `data/`, `node_modules/`, and `static/`.)*

### 2. Deploy the Frontend on Vercel
1. Go to [vercel.com/new](https://vercel.com/new) and import your `from-ai` GitHub repository.
2. Vercel automatically picks up `vercel.json` (builds `frontend/` and skips unnecessary rebuilds when Colab updates `colab_endpoint.json`).
3. Add these **Environment Variables** in Vercel Project Settings (all public/non-secret):
   - `VITE_GITHUB_REPO` = `<YOUR_USERNAME>/from-ai`
   - `VITE_GITHUB_BRANCH` = `main`
   - `VITE_COLAB_NOTEBOOK_URL` = your Google Colab notebook URL (optional — opens automatically if Colab shuts down)
4. Click **Deploy**!

### 3. Run the All-in-One Colab Supervisor
1. Open [colab/from_colab_server.ipynb](colab/from_colab_server.ipynb) in Google Colab (**Runtime → Change runtime type → T4 GPU**).
2. In Colab's left sidebar (**🔑 Secrets**), add:
   - `GITHUB_REPO` = `<YOUR_USERNAME>/from-ai`
   - `GITHUB_TOKEN` = GitHub Fine-Grained Personal Access Token (`Contents: Read and write` on `from-ai`)
3. Run all 3 cells:
   - Mounts Google Drive (`/content/drive/MyDrive/from-ai/data`) so all chats, memories, and uploaded files persist forever.
   - Starts Ollama + `qwen3.5:9b-q4_K_M` + `nomic-embed-text` + FROM FastAPI backend.
   - Publishes the verified Cloudflare Tunnel URL to `colab_endpoint.json` in GitHub.
   - Your live Vercel app automatically detects the URL, verifies model readiness, and connects — no copy-pasting needed!

## Run Locally on Windows
Double-click **`start.bat`** and open `http://127.0.0.1:8000`.
