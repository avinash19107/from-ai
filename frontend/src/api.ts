import { getApiBase, isLocalHost, resolveApiUrl } from './colabMonitor';
import { auth } from './firebase';
import type {
  AppSettings,
  ConnectionTestResult,
  ConversationDetail,
  ConversationSummary,
  EvalRunRecord,
  GeneratedFileItem,
  MemoryItem,
  MessageMetrics,
  Preset,
  SandboxResult,
  SavedModel,
  UploadedDocument,
  UploadedFile,
} from './types';

export interface OpenRouterModelOption {
  id: string;
  raw_id: string;
  name: string;
  tag: string;
}

export interface OpenRouterModelsResponse {
  enabled: boolean;
  models: OpenRouterModelOption[];
}

const COLAB_KEY_STORAGE = 'from-colab-access-key';

function getStoredColabKey(): string {
  try {
    return sessionStorage.getItem(COLAB_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

function extractErrorMessage(raw: string, fallback: string): string {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as { detail?: unknown; error?: unknown };
    if (typeof parsed.detail === 'string' && parsed.detail) return parsed.detail;
    if (typeof parsed.error === 'string' && parsed.error) return parsed.error;
  } catch {
    /* plain text */
  }
  return raw;
}

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const colabKey = getStoredColabKey();
  const res = await fetch(resolveApiUrl(url), {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(colabKey ? { 'X-Colab-Key': colabKey } : {}),
      ...(init?.headers || {}),
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(extractErrorMessage(text, `Request failed (${res.status})`));
  }
  return res.json() as Promise<T>;
}

export const api = {
  getPresets: () => jsonFetch<{ presets: Preset[] }>('/api/presets'),
  getSettings: () => jsonFetch<{ settings: AppSettings }>('/api/settings'),
  updateSettings: (updates: Partial<{
    ollama_url: string;
    default_model: string;
    saved_models: SavedModel[];
    temperature: number;
    top_p: number;
    num_ctx: number;
    think_mode: string;
    memory_enabled: boolean;
    auto_compact_enabled: boolean;
    compact_threshold: number;
    web_search_enabled: boolean;
    self_critique_enabled: boolean;
    smart_routing_enabled: boolean;
    fast_model: string;
    embed_model: string;
  }>) =>
    jsonFetch<{ settings: AppSettings }>('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(updates),
    }),
  testConnection: (ollamaUrl?: string) =>
    jsonFetch<ConnectionTestResult>('/api/connection/test', {
      method: 'POST',
      body: JSON.stringify({ ollama_url: ollamaUrl || null }),
    }),
  listModels: () =>
    jsonFetch<{ connected: boolean; latency_ms?: number; error?: string; models: string[] }>(
      '/api/models'
    ),
  unlockColabModels: (key: string) =>
    jsonFetch<{ unlocked: boolean }>('/api/colab/unlock', {
      method: 'POST',
      body: JSON.stringify({ key }),
    }),
  listOpenRouterEdgeModels: async (): Promise<OpenRouterModelsResponse> => {
    try {
      const res = await fetch('/api/openrouter-models', { cache: 'no-store' });
      if (!res.ok) return { enabled: false, models: [] };
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('application/json')) return { enabled: false, models: [] };
      return (await res.json()) as OpenRouterModelsResponse;
    } catch {
      return { enabled: false, models: [] };
    }
  },
  listGeminiEdgeModels: async (): Promise<OpenRouterModelsResponse> => {
    try {
      const res = await fetch('/api/gemini-models', { cache: 'no-store' });
      if (!res.ok) return { enabled: false, models: [] };
      const ct = res.headers.get('content-type') || '';
      if (!ct.includes('application/json')) return { enabled: false, models: [] };
      return (await res.json()) as OpenRouterModelsResponse;
    } catch {
      return { enabled: false, models: [] };
    }
  },
  listConversations: () => jsonFetch<{ conversations: ConversationSummary[] }>('/api/conversations'),
  createConversation: (payload: {
    title?: string;
    model?: string;
    preset_id?: string;
    system_prompt?: string;
  }) =>
    jsonFetch<{ conversation: ConversationDetail }>('/api/conversations', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  getConversation: (id: string) =>
    jsonFetch<{ conversation: ConversationDetail }>(`/api/conversations/${id}`),
  updateConversation: (
    id: string,
    payload: { title?: string; model?: string; preset_id?: string; system_prompt?: string }
  ) =>
    jsonFetch<{ conversation: ConversationSummary }>(`/api/conversations/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteConversation: (id: string) =>
    jsonFetch<{ deleted: boolean; id: string }>(`/api/conversations/${id}`, {
      method: 'DELETE',
    }),
  clearAllConversations: () =>
    jsonFetch<{ cleared: boolean }>('/api/conversations', { method: 'DELETE' }),
  rateMessage: (messageId: string, rating: number) =>
    jsonFetch<{ id: string; rating: number }>(`/api/messages/${messageId}/rating`, {
      method: 'PATCH',
      body: JSON.stringify({ rating }),
    }),
  listMemories: () => jsonFetch<{ memories: MemoryItem[] }>('/api/memories'),
  createMemory: (payload: { content: string; category?: string; pinned?: boolean }) =>
    jsonFetch<{ memory: MemoryItem }>('/api/memories', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateMemory: (id: string, payload: { content?: string; category?: string; pinned?: boolean }) =>
    jsonFetch<{ memory: MemoryItem }>(`/api/memories/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteMemory: (id: string) =>
    jsonFetch<{ deleted: boolean; id: string }>(`/api/memories/${id}`, { method: 'DELETE' }),
  clearAllMemories: () => jsonFetch<{ cleared: boolean }>('/api/memories', { method: 'DELETE' }),
  compactConversation: (convId: string) =>
    jsonFetch<{
      compacted: boolean;
      folded_count?: number;
      reason?: string;
      summary: string;
      summarized_until_rowid: number;
    }>(`/api/conversations/${convId}/compact`, { method: 'POST' }),
  uploadFiles: async (
    convId: string,
    files: File[],
    onProgress?: (pct: number) => void
  ): Promise<{ documents: UploadedDocument[]; errors: Array<{ filename: string; error: string }> }> => {
    // Client-side instant resize/compress for images (>150KB) so uploads over tunnels finish in <1s
    const preparedFiles = await Promise.all(
      files.map(async file => {
        if (!file.type.startsWith('image/') || file.size < 150 * 1024) return file;
        try {
          const bitmap = await createImageBitmap(file);
          const maxEdge = 1280;
          const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
          const w = Math.max(1, Math.round(bitmap.width * scale));
          const h = Math.max(1, Math.round(bitmap.height * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            bitmap.close();
            return file;
          }
          ctx.drawImage(bitmap, 0, 0, w, h);
          bitmap.close();
          const blob = await new Promise<Blob | null>(res => canvas.toBlob(res, 'image/jpeg', 0.82));
          if (!blob || blob.size >= file.size) return file;
          const newName = file.name.replace(/\.(png|webp|bmp|tiff?)$/i, '.jpg');
          return new File([blob], newName, { type: 'image/jpeg' });
        } catch {
          return file;
        }
      })
    );

    if (!isLocalHost() && !getApiBase()) {
      throw new Error('Backend reconnecting — switching to local file processor');
    }

    return new Promise((resolve, reject) => {
      const form = new FormData();
      for (const f of preparedFiles) form.append('files', f);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', resolveApiUrl(`/api/conversations/${convId}/files`));
      const colabKey = getStoredColabKey();
      if (colabKey) {
        xhr.setRequestHeader('X-Colab-Key', colabKey);
      }
      xhr.upload.onprogress = ev => {
        if (ev.lengthComputable && onProgress) {
          onProgress(Math.min(95, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress?.(100);
          try {
            resolve(JSON.parse(xhr.responseText));
          } catch {
            reject(new Error('Invalid upload response'));
          }
        } else {
          try {
            const err = JSON.parse(xhr.responseText);
            reject(new Error(err.detail || `Upload failed (${xhr.status})`));
          } catch {
            reject(new Error(xhr.responseText || `Upload failed (${xhr.status})`));
          }
        }
      };
      xhr.onerror = () => reject(new Error('Network error while uploading files'));
      xhr.send(form);
    });
  },
  getFilePreview: (docId: string) =>
    jsonFetch<{ document: UploadedDocument }>(`/api/files/${docId}`),
  deleteFile: (docId: string) =>
    jsonFetch<{ deleted: boolean; id: string }>(`/api/files/${docId}`, { method: 'DELETE' }),
  generateDocument: (payload: {
    conversation_id?: string;
    message_id?: string;
    format: string;
    filename?: string;
    title?: string;
    subtitle?: string;
    markdown?: string;
    content?: string;
    style?: Record<string, unknown>;
    sections?: Array<Record<string, unknown>>;
    slides?: Array<Record<string, unknown>>;
    sheets?: Array<Record<string, unknown>>;
    skill_id?: string;
    parent_id?: string;
    version?: number;
    user_prompt?: string;
  }) =>
    jsonFetch<{ file: GeneratedFileItem }>('/api/artifacts/generate', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  convertArtifact: (fileId: string, targetFormat: string, replace = false) =>
    jsonFetch<{ file: GeneratedFileItem }>(`/api/artifacts/${fileId}/convert`, {
      method: 'POST',
      body: JSON.stringify({ target_format: targetFormat, replace }),
    }),
  editArtifact: (
    fileId: string,
    payload: {
      title?: string;
      subtitle?: string;
      style?: Record<string, unknown>;
      sections?: Array<Record<string, unknown>>;
      slides?: Array<Record<string, unknown>>;
      sheets?: Array<Record<string, unknown>>;
      markdown?: string;
      content?: string;
      replace?: boolean;
      user_prompt?: string;
    }
  ) =>
    jsonFetch<{ file: GeneratedFileItem }>(`/api/artifacts/${fileId}/edit`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  listSkills: () =>
    jsonFetch<{ skills: Array<{ id: string; name: string; category: string; description: string }> }>('/api/skills'),
  runSandbox: (code: string) =>
    jsonFetch<SandboxResult>('/api/sandbox/run', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  listEvals: () => jsonFetch<{ runs: EvalRunRecord[] }>('/api/evals'),
  runEvals: (model?: string) =>
    jsonFetch<{ run: EvalRunRecord }>('/api/evals/run', {
      method: 'POST',
      body: JSON.stringify({ model: model || null }),
    }),
  pullModel: async (
    name: string,
    onProgress: (info: { status: string; completed: number; total: number }) => void
  ): Promise<void> => {
    const colabKey = getStoredColabKey();
    const res = await fetch(resolveApiUrl('/api/models/pull'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(colabKey ? { 'X-Colab-Key': colabKey } : {}),
      },
      body: JSON.stringify({ name }),
    });
    if (!res.ok || !res.body) {
      throw new Error((await res.text()) || `HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const chunk = buffer.slice(0, idx).replace(/\r/g, '');
        buffer = buffer.slice(idx + 2);
        let eventName = '';
        const dataLines: string[] = [];
        for (const line of chunk.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        }
        if (!dataLines.length) continue;
        const payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
        if (eventName === 'error') throw new Error(String(payload.error || 'Pull failed'));
        if (eventName === 'progress') {
          onProgress({
            status: String(payload.status || ''),
            completed: Number(payload.completed || 0),
            total: Number(payload.total || 0),
          });
        }
      }
    }
  },
};

export interface StreamHandlers {
  onMeta?: (data: {
    conversation_id: string;
    user_message_id: string | null;
    assistant_message_id: string;
    title: string | null;
    model: string;
    effort: string;
    route?: string;
    recalled_memories?: number;
    tools?: Array<{ tool: string; query: string; ok: boolean; count?: number }>;
    skills?: Array<{ id: string; name: string; category: string }>;
    rule_profile?: string;
  }) => void;
  onRefined?: (data: { assistant_message_id: string; content: string }) => void;
  onCompacted?: (data: {
    summary: string;
    summarized_until_rowid: number;
    folded_count: number;
  }) => void;
  onThinking?: (delta: string) => void;
  onToken?: (delta: string) => void;
  onFilesGenerated?: (data: {
    assistant_message_id: string;
    files: GeneratedFileItem[];
    clean_content: string;
  }) => void;
  onDone?: (data: { assistant_message_id: string; metrics: MessageMetrics }) => void;
  onError?: (error: string) => void;
}

async function consumeFromSse(response: Response, handlers: StreamHandlers): Promise<void> {
  if (!response.ok || !response.body) {
    const errText = await response.text().catch(() => `HTTP ${response.status}`);
    handlers.onError?.(extractErrorMessage(errText, `HTTP ${response.status}`));
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let sawTerminal = false;
  let sawContent = false;
  let lastDataAt = Date.now();
  const CLIENT_IDLE_TIMEOUT_MS = 90_000;

  const dispatch = (rawEvent: string) => {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of rawEvent.split('\n')) {
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (!dataLines.length) return;
    let payload: Record<string, unknown>;
    try {
      payload = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
    } catch {
      return;
    }
    lastDataAt = Date.now();
    if (eventName === 'meta') handlers.onMeta?.(payload as never);
    else if (eventName === 'compacted') handlers.onCompacted?.(payload as never);
    else if (eventName === 'thinking') handlers.onThinking?.(String(payload.delta || ''));
    else if (eventName === 'token') {
      sawContent = true;
      handlers.onToken?.(String(payload.delta || ''));
    } else if (eventName === 'files_generated') handlers.onFilesGenerated?.(payload as never);
    else if (eventName === 'refined') {
      sawContent = true;
      handlers.onRefined?.(payload as never);
    } else if (eventName === 'done') {
      sawTerminal = true;
      handlers.onDone?.(payload as never);
    } else if (eventName === 'error') {
      sawTerminal = true;
      handlers.onError?.(String(payload.error || 'Unknown stream error'));
    }
  };

  while (true) {
    const remaining = Math.max(1000, CLIENT_IDLE_TIMEOUT_MS - (Date.now() - lastDataAt));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const readRes = await Promise.race([
      reader.read(),
      new Promise<'TIMEOUT'>(resolve => {
        timer = setTimeout(() => resolve('TIMEOUT'), remaining);
      }),
    ]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    });

    if (readRes === 'TIMEOUT') {
      try {
        await reader.cancel();
      } catch {
        /* ignore */
      }
      sawTerminal = true;
      handlers.onError?.('The model took too long to respond and timed out. Click Try again or switch models.');
      return;
    }

    const { value, done } = readRes;
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) !== -1) {
      const chunk = buffer.slice(0, idx).replace(/\r/g, '');
      buffer = buffer.slice(idx + 2);
      if (chunk.trim()) dispatch(chunk);
    }
  }
  if (buffer.trim()) dispatch(buffer.replace(/\r/g, ''));

  // Never leave UI stuck in "Thinking..." if upstream/Vercel closed the stream silently without done/error
  if (!sawTerminal) {
    if (sawContent) {
      handlers.onDone?.({ assistant_message_id: '', metrics: {} });
    } else {
      handlers.onError?.('Connection closed before the model finished responding. Click Try again.');
    }
  }
}

export async function streamChat(
  body: {
    conversation_id: string;
    message: string;
    model?: string;
    think_mode?: string;
    effort?: string;
    context_ids?: string[];
    document_ids?: string[];
    attachments?: Array<Pick<UploadedFile, 'name' | 'content'>>;
    history?: Array<{ role: 'user' | 'assistant'; content: string }>;
    regenerate?: boolean;
  },
  handlers: StreamHandlers,
  signal: AbortSignal,
  colabKey?: string
): Promise<void> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  const effectiveKey = colabKey || getStoredColabKey();
  if (effectiveKey) headers['X-Colab-Key'] = effectiveKey;
  const response = await fetch(resolveApiUrl('/api/chat/stream'), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });
  await consumeFromSse(response, handlers);
}

export async function streamOpenRouterEdge(
  body: {
    model: string;
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
    images?: Array<{ name?: string; data_url: string }>;
    temperature?: number;
    effort?: string;
    conversation_id?: string;
    user_message_id?: string;
    assistant_message_id?: string;
    title?: string | null;
    has_uploaded_docs?: boolean;
    has_uploaded_images?: boolean;
    latest_artifact?: {
      id?: string;
      filename?: string;
      format?: string;
      version?: number;
      spec?: Record<string, unknown> | null;
    } | null;
  },
  handlers: StreamHandlers,
  signal: AbortSignal
): Promise<void> {
  const idToken = await auth.currentUser?.getIdToken().catch(() => '');
  const response = await fetch('/api/openrouter-chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
    },
    body: JSON.stringify(body),
    signal,
  });
  await consumeFromSse(response, handlers);
}

export async function streamGeminiEdge(
  body: {
    model: string;
    messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
    images?: Array<{ name?: string; data_url: string }>;
    temperature?: number;
    effort?: string;
    conversation_id?: string;
    user_message_id?: string;
    assistant_message_id?: string;
    title?: string | null;
    has_uploaded_docs?: boolean;
    has_uploaded_images?: boolean;
    latest_artifact?: {
      id?: string;
      filename?: string;
      format?: string;
      version?: number;
      spec?: Record<string, unknown> | null;
    } | null;
  },
  handlers: StreamHandlers,
  signal: AbortSignal
): Promise<void> {
  const idToken = await auth.currentUser?.getIdToken().catch(() => '');
  const response = await fetch('/api/gemini-chat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
    },
    body: JSON.stringify(body),
    signal,
  });
  await consumeFromSse(response, handlers);
}
