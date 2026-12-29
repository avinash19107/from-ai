/**
 * GitHub Endpoint Auto-Discovery & Colab Runtime Health Monitor for FROM.
 * - Zero secrets in frontend code (reads public/repo endpoint JSON or user-configured URL).
 * - Never claims recovery succeeded until /api/health verifies backend + Ollama + model readiness.
 */

export type RecoveryPhase =
  | 'checking'
  | 'connected'
  | 'reconnecting'
  | 'verifying_model'
  | 'offline';

export interface CloudSyncConfig {
  githubRepo: string; // e.g. "username/from-ai"
  githubBranch: string; // e.g. "main"
  colabNotebookUrl: string; // e.g. "https://colab.research.google.com/drive/..."
  manualBackendUrl: string; // optional manual override (empty = auto)
  autoOpenColab: boolean;
}

export interface HealthReport {
  ok: boolean;
  backend?: string;
  ollama_connected: boolean;
  model_ready: boolean;
  default_model?: string;
  models: string[];
  latency_ms?: number;
  error?: string;
}

const STORAGE_KEY = 'from-cloud-sync-config';
const LAST_ENDPOINT_KEY = 'from-last-api-base';
let activeApiBase = '';

export function getCachedApiBase(): string {
  try {
    return normalizeBaseUrl(localStorage.getItem(LAST_ENDPOINT_KEY) || '');
  } catch {
    return '';
  }
}

export function isLocalHost(): boolean {
  if (typeof window === 'undefined') return true;
  const h = window.location.hostname;
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = (raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    if (parsed.username || parsed.password) return '';
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return '';
  }
}

export function getApiBase(): string {
  return activeApiBase;
}

export function setApiBase(url: string): void {
  activeApiBase = normalizeBaseUrl(url);
  if (activeApiBase) {
    try {
      localStorage.setItem(LAST_ENDPOINT_KEY, activeApiBase);
    } catch {
      /* ignore */
    }
  }
}

export function resolveApiUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const cleanPath = path.startsWith('/') ? path : `/${path}`;
  return `${activeApiBase}${cleanPath}`;
}

export function loadCloudSyncConfig(): CloudSyncConfig {
  const env = (import.meta as unknown as { env?: Record<string, string> }).env || {};
  const defaults: CloudSyncConfig = {
    githubRepo: (env.VITE_GITHUB_REPO || 'avinash19107/from-ai').trim(),
    githubBranch: (env.VITE_GITHUB_BRANCH || 'main').trim() || 'main',
    colabNotebookUrl: (
      env.VITE_COLAB_NOTEBOOK_URL ||
      'https://colab.research.google.com/github/avinash19107/from-ai/blob/main/colab/from_colab_server.ipynb'
    ).trim(),
    manualBackendUrl: normalizeBaseUrl(env.VITE_BACKEND_URL || ''),
    autoOpenColab: false,
  };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<CloudSyncConfig>;
      return {
        githubRepo: parsed.githubRepo ?? defaults.githubRepo,
        githubBranch: parsed.githubBranch || defaults.githubBranch,
        colabNotebookUrl: parsed.colabNotebookUrl ?? defaults.colabNotebookUrl,
        manualBackendUrl: normalizeBaseUrl(parsed.manualBackendUrl ?? defaults.manualBackendUrl),
        autoOpenColab: parsed.autoOpenColab ?? defaults.autoOpenColab,
      };
    }
  } catch {
    /* ignore */
  }
  return defaults;
}

export function saveCloudSyncConfig(cfg: CloudSyncConfig): CloudSyncConfig {
  const clean: CloudSyncConfig = {
    githubRepo: cfg.githubRepo.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, ''),
    githubBranch: cfg.githubBranch.trim() || 'main',
    colabNotebookUrl: cfg.colabNotebookUrl.trim(),
    manualBackendUrl: normalizeBaseUrl(cfg.manualBackendUrl),
    autoOpenColab: Boolean(cfg.autoOpenColab),
  };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    /* ignore */
  }
  return clean;
}

export interface GitHubEndpointPayload {
  backend_url: string;
  model?: string;
  updated_at?: string;
  colab_notebook_url?: string;
}

/**
 * Fetches `colab_endpoint.json` directly from GitHub with zero CDN staleness.
 */
export async function fetchGitHubEndpoint(
  githubRepo: string,
  branch = 'main'
): Promise<GitHubEndpointPayload | null> {
  const repo = githubRepo.trim();
  if (!repo || !repo.includes('/')) return null;

  // 1. Try GitHub Contents API first (instant updates, no 5-min raw CDN cache)
  try {
    const apiRes = await fetch(
      `https://api.github.com/repos/${repo}/contents/colab_endpoint.json?ref=${encodeURIComponent(branch)}&_t=${Date.now()}`,
      { headers: { Accept: 'application/vnd.github.v3+json' }, cache: 'no-store' }
    );
    if (apiRes.ok) {
      const meta = (await apiRes.json()) as { content?: string; encoding?: string };
      if (meta.content && meta.encoding === 'base64') {
        const decoded = atob(meta.content.replace(/\n/g, ''));
        const parsed = JSON.parse(decoded) as GitHubEndpointPayload;
        if (parsed.backend_url) {
          return { ...parsed, backend_url: normalizeBaseUrl(parsed.backend_url) };
        }
      }
    }
  } catch {
    /* fall through to raw URL */
  }

  // 2. Fallback to raw.githubusercontent.com
  try {
    const rawRes = await fetch(
      `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(branch)}/colab_endpoint.json?t=${Date.now()}`,
      { cache: 'no-store' }
    );
    if (rawRes.ok) {
      const parsed = (await rawRes.json()) as GitHubEndpointPayload;
      if (parsed.backend_url) {
        return { ...parsed, backend_url: normalizeBaseUrl(parsed.backend_url) };
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

/**
 * Strictly probes `{baseUrl}/api/health` and confirms FastAPI + Ollama + model readiness.
 */
export async function probeBackendHealth(baseUrl: string, timeoutMs = 8000): Promise<HealthReport> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  const url = `${normalizeBaseUrl(baseUrl)}/api/health`;
  try {
    const res = await fetch(url, { signal: controller.signal, cache: 'no-store' });
    if (!res.ok) {
      return {
        ok: false,
        ollama_connected: false,
        model_ready: false,
        models: [],
        error: `Backend HTTP ${res.status}`,
      };
    }
    const data = (await res.json()) as HealthReport;
    return {
      ok: Boolean(data.ok && data.ollama_connected && data.model_ready),
      backend: data.backend,
      ollama_connected: Boolean(data.ollama_connected),
      model_ready: Boolean(data.model_ready),
      default_model: data.default_model,
      models: Array.isArray(data.models) ? data.models : [],
      latency_ms: data.latency_ms,
      error: data.error,
    };
  } catch (err) {
    return {
      ok: false,
      ollama_connected: false,
      model_ready: false,
      models: [],
      error: err instanceof Error ? err.message : 'Unreachable',
    };
  } finally {
    window.clearTimeout(timer);
  }
}
