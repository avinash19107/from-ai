import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Attachment01Icon,
  Cancel01Icon,
  Copy01Icon,
  Delete02Icon,
  Download01Icon,
  Edit02Icon,
  Menu01Icon,
  PlusSignIcon,
  RefreshIcon,
  Search01Icon,
  Tick02Icon,
} from '@hugeicons/core-free-icons';

import ContextMeter, { type ContextItem } from './components/reactbits/ContextMeter';
import SignalOrb from './components/reactbits/SignalOrb';
import LatticeLoader from './components/reactbits/LatticeLoader';
import HoldButton from './components/reactbits/HoldButton';
import PromptBar, {
  type PromptBarCommand,
  type PromptBarModel,
  type PromptBarSendDetail,
  type PromptBarSource,
} from './components/reactbits/PromptBar';
import PeekRating from './components/reactbits/PeekRating';
import ThoughtLine from './components/reactbits/ThoughtLine';

import { api, streamChat, streamGeminiEdge, streamOpenRouterEdge, type OpenRouterModelOption } from './api';
import type { ActivePreviewTarget } from './components/artifacts/ArtifactPanel';
import {
  extractAllArtifactSpecs,
  generateClientValidatedArtifact,
  stripAllArtifactBlocks,
  type ArtifactSpec,
} from './skills/artifactGenerator';
import { extractRuleProfile, type ArtifactFormat } from './skills/documentRules';
import { fetchArtifactBytes, loadArtifactBlob, saveArtifactBlob, triggerAuthenticatedDownload } from './skills/artifactStore';
import {
  blobToVisionDataUrl,
  cacheLocalDocText,
  extractFilesLocallyInBrowser,
  extractTextFromStoredBlob,
  getCachedLocalDocText,
} from './skills/clientFileExtractor';
import type { User as FirebaseUser } from 'firebase/auth';
import {
  createUserConversation,
  deleteUserConversation,
  loadUserConversation,
  renameUserConversation,
  saveUserConversation,
  signInWithGoogle,
  signOutGoogle,
  subscribeAuth,
  subscribeUserConversations,
} from './firebase';
import {
  fetchGitHubEndpoint,
  getApiBase,
  getCachedApiBase,
  isLocalHost,
  loadCloudSyncConfig,
  probeBackendHealth,
  setApiBase,
  type CloudSyncConfig,
  type RecoveryPhase,
} from './colabMonitor';
import type {
  ActiveSkillBadge,
  AppSettings,
  ChatMessage,
  ConversationDetail,
  ConversationSummary,
  GeneratedFileItem,
  MemoryItem,
  UploadedDocument,
} from './types';

const MarkdownView = lazy(() => import('./components/MarkdownView'));
const SettingsModal = lazy(() =>
  import('./components/Modals').then(m => ({ default: m.SettingsModal }))
);
const ArtifactPanel = lazy(() => import('./components/artifacts/ArtifactPanel'));

function AuthImage({
  file,
  onClick,
}: {
  file: GeneratedFileItem;
  onClick: () => void;
}) {
  const [src, setSrc] = useState<string>('');
  useEffect(() => {
    let cancelled = false;
    let url = '';
    fetchArtifactBytes({
      id: file.id,
      downloadUrl: file.preview_url || `${file.download_url}?inline=1`,
      storage: file.storage,
    })
      .then(b => {
        if (cancelled) return;
        url = URL.createObjectURL(b);
        setSrc(url);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [file.id, file.download_url, file.preview_url, file.storage]);

  if (!src) {
    return (
      <div className="generated-image-loading" onClick={onClick}>
        Loading preview…
      </div>
    );
  }
  return (
    <button type="button" className="generated-image-link" onClick={onClick} title="Open image preview">
      <img src={src} alt={file.filename} loading="lazy" />
    </button>
  );
}

function isEmbeddingModel(name: string): boolean {
  return /(embed|bge-|e5-|minilm|rerank)/i.test(name);
}

const CONV_CACHE_KEY = 'from-cached-conversations';
const COLAB_KEY_STORAGE = 'from-colab-access-key';

function loadSavedColabKey(): string {
  try {
    return sessionStorage.getItem(COLAB_KEY_STORAGE) || '';
  } catch {
    return '';
  }
}

function loadCachedConversations(): ConversationSummary[] {
  try {
    const raw = sessionStorage.getItem(CONV_CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed as ConversationSummary[];
    }
  } catch {
    /* ignore */
  }
  return [];
}

function toSummary(conv: ConversationDetail): ConversationSummary {
  return {
    id: conv.id,
    title: conv.title,
    model: conv.model,
    preset_id: conv.preset_id,
    system_prompt: conv.system_prompt,
    created_at: conv.created_at,
    updated_at: conv.updated_at,
    message_count: conv.messages.length,
  };
}

function isOpenRouterModel(modelKey: string): boolean {
  return modelKey.toLowerCase().startsWith('or:');
}

function isGeminiModel(modelKey: string): boolean {
  return modelKey.toLowerCase().startsWith('gm:');
}

function isCloudModel(modelKey: string): boolean {
  return isOpenRouterModel(modelKey) || isGeminiModel(modelKey);
}

const DEFAULT_SETTINGS: AppSettings = {
  ollama_url: 'http://127.0.0.1:11434',
  default_model: 'qwen3.5:9b-q4_K_M',
  temperature: '0.6',
  top_p: '0.9',
  num_ctx: '32768',
  think_mode: 'auto',
};

const PROMPT_COMMANDS: PromptBarCommand[] = [
  { key: 'image', name: '/image', description: 'Generate an image from a text prompt' },
  { key: 'web', name: '/web', description: 'Live DuckDuckGo web search for current info' },
  { key: 'cve', name: '/cve', description: 'Lookup real CVE details & CVSS score on NVD NIST' },
  { key: 'ip', name: '/ip', description: 'Validate IPv4/IPv6/CIDR via Python ipaddress' },
  { key: 'calc', name: '/calc', description: 'Exact Python math evaluation' },
  { key: 'verify', name: '/verify', description: '2-pass security & code critique loop' },
  { key: 'json', name: '/json', description: 'Force grammar-constrained strict JSON output' },
  { key: 'remember', name: '/remember', description: 'Save a persistent fact across all future chats' },
  { key: 'compact', name: '/compact', description: 'Summarize earlier turns now to free context space' },
  { key: 'fix-ip', name: '/fix-ip', description: 'Enforce ipaddress.ip_address() validation + tests' },
  { key: 'audit', name: '/audit', description: 'Security & edge-case audit on pasted or attached code' },
];

const EFFORT_LEVELS = ['Low', 'Medium', 'High', 'Extra', 'Max'];

const UNIVERSAL_ACCEPT =
  '.pdf,.docx,.doc,.pptx,.ppt,.xlsx,.xls,.txt,.md,.csv,.json,.xml,.html,.htm,.log,.yaml,.yml,.ini,.conf,.py,.c,.cpp,.cc,.cxx,.h,.hpp,.java,.js,.jsx,.ts,.tsx,.css,.sql,.sh,.ps1,.bat,.png,.jpg,.jpeg,.webp';

const EXPORT_FORMATS: Array<{ key: string; label: string }> = [
  { key: 'pdf', label: 'PDF (.pdf)' },
  { key: 'docx', label: 'Word (.docx)' },
  { key: 'pptx', label: 'PowerPoint (.pptx)' },
  { key: 'xlsx', label: 'Excel (.xlsx)' },
  { key: 'md', label: 'Markdown (.md)' },
  { key: 'txt', label: 'Text (.txt)' },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatShortModelName(raw: string, openRouterList?: OpenRouterModelOption[]): string {
  if (openRouterList?.length) {
    const found = openRouterList.find(m => m.id === raw);
    if (found) return found.name;
  }
  const cleanRaw = raw.replace(/^(?:or|gm):/i, '');
  const slug = cleanRaw.includes('/') ? cleanRaw.split('/').pop() || cleanRaw : cleanRaw;
  const base = slug.split(':')[0].trim();
  const known: Record<string, string> = {
    'gemini-3.5-pro': 'Gemini 3.5 Pro',
    'gemini-3.5-flash': 'Gemini 3.5 Flash',
    'gemini-3.5-flash-lite': 'Gemini 3.5 Flash Lite',
    'gemini-2.5-pro': 'Gemini 2.5 Pro',
    'gemini-2.5-flash': 'Gemini 2.5 Flash',
    'gemini-2.5-flash-lite': 'Gemini 2.5 Flash Lite',
    'gemini-2.0-flash': 'Gemini 2.0 Flash',
    'qwen3.5': 'Qwen 3.5',
    qwen3: 'Qwen 3',
    'qwen2.5': 'Qwen 2.5',
    'qwen2.5-coder': 'Qwen 2.5 Coder',
    'deepseek-r1': 'DeepSeek R1',
    'llama3.1': 'Llama 3.1',
    'llama3.2': 'Llama 3.2',
    llama3: 'Llama 3',
    gemma3: 'Gemma 3',
    gemma2: 'Gemma 2',
    phi4: 'Phi 4',
    mistral: 'Mistral',
    free: 'Auto Free',
  };
  const lower = base.toLowerCase();
  if (known[lower]) return known[lower];
  return base
    .replace(/([a-zA-Z])(\d)/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, ch => ch.toUpperCase());
}

function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.max(1, Math.ceil(text.length / 3.8));
}

function splitThinkingSteps(raw: string): string[] {
  const cleaned = raw.trim();
  if (!cleaned) return [];
  // Filter out internal prompt/meta chatter and condense into concise 1-line Claude-style steps
  const sentences = cleaned
    .replace(/\r/g, '')
    .split(/\n+|(?<=[.!?])\s+/)
    .map(s => s.replace(/^[-*•\d.)]+\s*/, '').replace(/\s+/g, ' ').trim())
    .filter(s => s.length >= 12)
    .filter(
      s =>
        !/\b(system prompt|initial instructions|from-doc|formatting rules|markdown|keep it concise|add an emoji)\b/i.test(
          s
        )
    );

  const source = sentences.length > 0 ? sentences : [cleaned.replace(/\s+/g, ' ')];
  const compact: string[] = [];
  for (const s of source) {
    const trimmed = s.length > 88 ? `${s.slice(0, 85).replace(/[,;:\s]+$/, '')}…` : s;
    if (compact[compact.length - 1] !== trimmed) {
      compact.push(trimmed);
    }
    if (compact.length >= 4) break;
  }
  return compact;
}

function expandSlashCommand(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('/fix-ip')) {
    const rest = trimmed.slice(7).trim();
    return (
      'Refactor the code to validate every IP address strictly using Python\'s `ipaddress.ip_address()` module ' +
      '(rejecting strings like `NOT_AN_IP` and `999.999.999.999`) and include unit tests.' +
      (rest ? `\n\n${rest}` : '')
    );
  }
  if (trimmed.startsWith('/audit')) {
    const rest = trimmed.slice(6).trim();
    return (
      'Perform a thorough cybersecurity and bug audit on the code below. Identify validation gaps, edge cases, ' +
      'and provide a hardened fix with failing/passing tests.' +
      (rest ? `\n\n${rest}` : '')
    );
  }
  if (trimmed.startsWith('/analyze-log')) {
    const rest = trimmed.slice(12).trim();
    return (
      'Analyze the SSH authentication log below: validate IP addresses, count failed attempts per valid IP, ' +
      'flag brute-force suspects, and format an `ssh_alerts.txt` summary.' +
      (rest ? `\n\n${rest}` : '')
    );
  }
  if (trimmed.startsWith('/tests')) {
    const rest = trimmed.slice(6).trim();
    return (
      'Write thorough Python unit tests covering normal cases, boundary thresholds, invalid IPs, and malformed log lines.' +
      (rest ? `\n\n${rest}` : '')
    );
  }
  if (trimmed.startsWith('/summarize')) {
    const rest = trimmed.slice(10).trim();
    return 'Provide a concise structured summary of our conversation so far, including key code fixes and next steps.' + (rest ? `\n\n${rest}` : '');
  }
  return trimmed;
}

export default function App() {
  const [user, setUser] = useState<FirebaseUser | null>(null);
  const [authReady, setAuthReady] = useState<boolean>(false);
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [authError, setAuthError] = useState<string>('');

  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [conversations, setConversations] = useState<ConversationSummary[]>(() => loadCachedConversations());
  const [activeConv, setActiveConv] = useState<ConversationDetail | null>(null);
  const [availableModels, setAvailableModels] = useState<string[]>([DEFAULT_SETTINGS.default_model]);
  const [openRouterModels, setOpenRouterModels] = useState<OpenRouterModelOption[]>([]);
  const [openRouterViaEdge, setOpenRouterViaEdge] = useState<boolean>(false);
  const [colabKey, setColabKey] = useState<string>(() => loadSavedColabKey());
  const colabUnlocked = Boolean(colabKey);
  const [unlockModalOpen, setUnlockModalOpen] = useState<boolean>(false);
  const [unlockInput, setUnlockInput] = useState<string>('');
  const [unlockError, setUnlockError] = useState<string>('');
  const [unlockBusy, setUnlockBusy] = useState<boolean>(false);
  const [pendingLockedModel, setPendingLockedModel] = useState<string | null>(null);
  const [selectedModel, setSelectedModel] = useState<string>(DEFAULT_SETTINGS.default_model);
  const [effort, setEffort] = useState<string>('High');

  const [connected, setConnected] = useState<boolean>(false);
  const [recoveryPhase, setRecoveryPhase] = useState<RecoveryPhase>('checking');
  const [recoveryNote, setRecoveryNote] = useState<string>('Connecting…');
  const [cloudConfig, setCloudConfig] = useState<CloudSyncConfig>(() => loadCloudSyncConfig());
  const [latencyMs, setLatencyMs] = useState<number | null>(null);
  const [, setConnectionError] = useState<string>('');
  const connectedRef = useRef<boolean>(false);
  const bootstrappedRef = useRef<boolean>(false);
  const openedColabForOutageRef = useRef<boolean>(false);
  const retryAttemptsRef = useRef<number>(0);

  // Hidden owner shortcut (Ctrl+Shift+,) to open Settings modal without exposing any UI button
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key === ',') {
        e.preventDefault();
        setSettingsOpen(prev => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(true);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [settingsOpen, setSettingsOpen] = useState<boolean>(false);
  const [settingsTab, setSettingsTab] = useState<'connection' | 'memory' | 'lab' | 'models' | 'colab'>('connection');
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [editingTitleId, setEditingTitleId] = useState<string | null>(null);
  const [editingTitleValue, setEditingTitleValue] = useState<string>('');

  const [uploadingState, setUploadingState] = useState<{ count: number; progress: number; names: string[] } | null>(null);
  const [draggingFiles, setDraggingFiles] = useState<boolean>(false);
  const [previewDoc, setPreviewDoc] = useState<UploadedDocument | null>(null);
  const [activePreview, setActivePreview] = useState<ActivePreviewTarget | null>(null);
  const [exportMenuMsgId, setExportMenuMsgId] = useState<string | null>(null);
  const [exportingMsgId, setExportingMsgId] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [isDictating, setIsDictating] = useState<boolean>(false);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef<number>(0);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const pinnedToBottomRef = useRef<boolean>(true);
  const convCacheRef = useRef<Map<string, ConversationDetail>>(new Map());
  const prefetchingIdsRef = useRef<Set<string>>(new Set());
  const selectReqIdRef = useRef<number>(0);
  const lastConvIdRef = useRef<string | null>(null);
  const [switchingConvId, setSwitchingConvId] = useState<string | null>(null);

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast(curr => (curr === msg ? null : curr));
    }, 2600);
  }, []);

  const refreshModels = useCallback(async () => {
    try {
      const res = await api.listModels();
      setConnected(res.connected);
      setLatencyMs(res.latency_ms ?? null);
      setConnectionError(res.error || '');
      if (res.models.length > 0) {
        setAvailableModels(res.models);
      }
    } catch (err) {
      setConnected(false);
      setConnectionError(err instanceof Error ? err.message : 'Unable to reach backend');
    }
  }, []);

  // Firebase Google Auth state subscription
  useEffect(() => {
    const unsub = subscribeAuth(
      u => {
        setUser(u);
        setAuthReady(true);
        if (!u) {
          convCacheRef.current.clear();
          setConversations([]);
          setActiveConv(null);
        }
      },
      msg => setAuthError(msg)
    );
    return unsub;
  }, []);

  // Real-time private Firestore conversations sync (<5ms from IndexedDB offline cache, live across laptop & phone!)
  useEffect(() => {
    if (!user) return;
    const uid = user.uid;
    const unsub = subscribeUserConversations(uid, items => {
      setConversations(items);
      try {
        sessionStorage.setItem(CONV_CACHE_KEY, JSON.stringify(items.slice(0, 40)));
      } catch {
        /* ignore */
      }
      if (items.length > 0) {
        setActiveConv(curr => {
          if (curr) return curr;
          const first = items[0];
          loadUserConversation(uid, first.id, first)
            .then(detail => {
              if (detail) {
                convCacheRef.current.set(first.id, detail);
                setActiveConv(latest => latest || detail);
              }
            })
            .catch(() => {});
          return curr;
        });
      }
    });
    return unsub;
  }, [user]);

  const handleGoogleSignIn = async () => {
    setAuthBusy(true);
    setAuthError('');
    try {
      await signInWithGoogle();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Sign-in cancelled or failed');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSignOut = async () => {
    if (busy) return;
    try {
      await signOutGoogle();
    } catch {
      /* ignore */
    }
  };

  // Preload MarkdownView chunk silently during idle & load 24/7 Gemini + OpenRouter cloud models
  useEffect(() => {
    const id = window.setTimeout(() => {
      import('./components/MarkdownView').catch(() => {});
    }, 350);
    Promise.all([
      api.listGeminiEdgeModels().catch(() => ({ enabled: false, models: [] as OpenRouterModelOption[] })),
      api.listOpenRouterEdgeModels().catch(() => ({ enabled: false, models: [] as OpenRouterModelOption[] })),
    ]).then(([gmRes, orRes]) => {
      const merged: OpenRouterModelOption[] = [];
      if (gmRes.enabled && gmRes.models.length > 0) merged.push(...gmRes.models);
      if (orRes.enabled && orRes.models.length > 0) merged.push(...orRes.models);
      if (merged.length > 0) {
        setOpenRouterViaEdge(true);
        setOpenRouterModels(merged);
      }
    });
    return () => window.clearTimeout(id);
  }, []);

  // Default unlocked users to a 24/7 Cloud model (Gemini / OpenRouter) so visitors can chat immediately with zero lock screen
  const cloudOnlyMode = !connected && openRouterViaEdge && openRouterModels.length > 0;
  useEffect(() => {
    if (openRouterModels.length > 0 && !colabUnlocked && !isCloudModel(selectedModel)) {
      setSelectedModel(openRouterModels[0].id);
    }
  }, [colabUnlocked, openRouterModels, selectedModel]);

  const handleModelSelect = useCallback(
    (key: string): boolean => {
      if (isCloudModel(key)) {
        setSelectedModel(key);
        return true;
      }
      if (colabUnlocked) {
        setSelectedModel(key);
        return true;
      }
      setPendingLockedModel(key);
      setUnlockInput('');
      setUnlockError('');
      setUnlockModalOpen(true);
      return false;
    },
    [colabUnlocked]
  );

  const handleUnlockSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = unlockInput.trim();
    if (!trimmed) {
      setUnlockError('Enter access key');
      return;
    }
    setUnlockBusy(true);
    setUnlockError('');
    try {
      if (!connected && !isLocalHost() && !getApiBase()) {
        setUnlockError('This model is currently offline. Use an Open model or try again shortly.');
        return;
      }
      await api.unlockColabModels(trimmed);
      try {
        sessionStorage.setItem(COLAB_KEY_STORAGE, trimmed);
      } catch {
        /* ignore */
      }
      setColabKey(trimmed);
      setUnlockModalOpen(false);
      setUnlockInput('');
      if (pendingLockedModel) {
        setSelectedModel(pendingLockedModel);
        setPendingLockedModel(null);
      }
      api.listMemories().then(memRes => setMemories(memRes.memories)).catch(() => {});
      showToast('Models unlocked');
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/too many/i.test(msg)) {
        setUnlockError('Too many attempts. Please wait a minute.');
      } else if (!connected && /failed to fetch|network|offline/i.test(msg)) {
        setUnlockError('This model is currently offline. Use an Open model or try again shortly.');
      } else {
        setUnlockError('Incorrect access key');
      }
    } finally {
      setUnlockBusy(false);
    }
  };

  const bootstrapFromBackend = useCallback(async () => {
    try {
      // Conversations live in fast per-user Firebase Firestore; backend syncs settings (& memories once unlocked)
      const settingsRes = await api.getSettings();
      setSettings(settingsRes.settings);
      if (loadSavedColabKey()) {
        api.listMemories().then(memRes => setMemories(memRes.memories)).catch(() => {});
      }
    } catch (err) {
      console.error('Bootstrap failed:', err);
    }
  }, []);

  const verifyAndSyncEndpoint = useCallback(
    async (cfg: CloudSyncConfig, isRetry = false): Promise<boolean> => {
      const localMode = isLocalHost() && !cfg.manualBackendUrl;
      const alreadyConnected = connectedRef.current;

      // Silent fast-path health check when already connected (no UI flicker!)
      if (isRetry && alreadyConnected) {
        const currentBase = getApiBase();
        const fastReport = await probeBackendHealth(currentBase, 6000);
        if (fastReport.ok) {
          setLatencyMs(fastReport.latency_ms ?? null);
          setConnectionError('');
          if (fastReport.models.length > 0) setAvailableModels(fastReport.models);
          return true;
        }
        // Fast check failed — fall through to full GitHub sync & recovery
        connectedRef.current = false;
        setConnected(false);
      }

      if (isRetry) {
        setRecoveryPhase('reconnecting');
        setRecoveryNote('Reconnecting…');
      } else {
        setRecoveryPhase('checking');
        setRecoveryNote('Connecting…');
      }

      const cachedBase = !localMode && !isRetry ? getCachedApiBase() : '';
      const ghPromise = cfg.githubRepo
        ? fetchGitHubEndpoint(cfg.githubRepo, cfg.githubBranch)
        : Promise.resolve(null);

      // Fast parallel startup: probe cached endpoint immediately while GitHub fetches in parallel!
      if (cachedBase && !cfg.manualBackendUrl) {
        const cachedReport = await probeBackendHealth(cachedBase, 4500);
        if (cachedReport.ok) {
          const wasOffline = !connectedRef.current;
          setApiBase(cachedBase);
          connectedRef.current = true;
          setConnected(true);
          setRecoveryPhase('connected');
          setLatencyMs(cachedReport.latency_ms ?? null);
          setConnectionError('');
          setRecoveryNote('Online');
          if (cachedReport.models.length > 0) setAvailableModels(cachedReport.models);
          retryAttemptsRef.current = 0;
          openedColabForOutageRef.current = false;
          if (!bootstrappedRef.current || wasOffline) {
            bootstrappedRef.current = true;
            await bootstrapFromBackend();
          }
          return true;
        }
      }

      const candidates: string[] = [];
      if (localMode) candidates.push('');
      if (cfg.manualBackendUrl) candidates.push(cfg.manualBackendUrl);

      const ep = await ghPromise;
      if (ep?.backend_url && !candidates.includes(ep.backend_url)) {
        candidates.unshift(ep.backend_url);
      }
      if (!localMode && !candidates.length) {
        connectedRef.current = false;
        setConnected(false);
        setRecoveryPhase('offline');
        setRecoveryNote('Temporarily unavailable');
        return false;
      }

      for (const base of candidates) {
        const report = await probeBackendHealth(base, 7000);
        if (report.backend === 'ok' && report.ollama_connected && !report.model_ready) {
          setApiBase(base);
          connectedRef.current = false;
          setConnected(false);
          setRecoveryPhase('verifying_model');
          setRecoveryNote('Preparing model…');
          return false;
        }
        if (report.ok) {
          const wasOffline = !connectedRef.current;
          setApiBase(base);
          connectedRef.current = true;
          setConnected(true);
          setRecoveryPhase('connected');
          setLatencyMs(report.latency_ms ?? null);
          setConnectionError('');
          setRecoveryNote('Online');
          if (report.models.length > 0) setAvailableModels(report.models);
          retryAttemptsRef.current = 0;
          openedColabForOutageRef.current = false;
          if (!bootstrappedRef.current || wasOffline) {
            bootstrappedRef.current = true;
            await bootstrapFromBackend();
          }
          if (wasOffline && isRetry) {
            showToast('Reconnected');
          }
          return true;
        }
        if (report.backend === 'ok') {
          // Local backend reachable even if Ollama is offline -> still load local chats once!
          setApiBase(base);
          if (!bootstrappedRef.current) {
            bootstrappedRef.current = true;
            await bootstrapFromBackend();
          }
          setConnectionError(report.error || 'Service unavailable');
        }
      }

      // Connection failed
      retryAttemptsRef.current += 1;
      connectedRef.current = false;
      setConnected(false);
      if (retryAttemptsRef.current < 3) {
        setRecoveryPhase('reconnecting');
        setRecoveryNote('Reconnecting…');
      } else {
        setRecoveryPhase('offline');
        setRecoveryNote('Temporarily unavailable');
        if (
          isLocalHost() &&
          cfg.autoOpenColab &&
          cfg.colabNotebookUrl &&
          !openedColabForOutageRef.current &&
          isRetry
        ) {
          openedColabForOutageRef.current = true;
          window.open(cfg.colabNotebookUrl, '_blank', 'noopener,noreferrer');
        }
      }
      return false;
    },
    [bootstrapFromBackend, showToast]
  );

  // Automatic startup check + background monitoring & exponential backoff recovery loop
  useEffect(() => {
    let cancelled = false;
    let timerId: number | null = null;

    const tick = async (isRetry: boolean) => {
      if (cancelled) return;
      if (document.hidden && isRetry) {
        timerId = window.setTimeout(() => tick(true), 15000);
        return;
      }
      const ok = await verifyAndSyncEndpoint(cloudConfig, isRetry);
      if (cancelled) return;
      const delayMs = ok
        ? 20000
        : Math.min(20000, 5000 * Math.max(1, retryAttemptsRef.current));
      timerId = window.setTimeout(() => tick(true), delayMs);
    };

    tick(false);
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [cloudConfig, verifyAndSyncEndpoint]);

  // Keep in-memory conversation cache fresh so switching back to any chat is instant (0ms)
  useEffect(() => {
    if (activeConv && !busy) {
      convCacheRef.current.set(activeConv.id, activeConv);
    }
  }, [activeConv, busy]);

  // Snap instantly on conversation switch; smooth-scroll only while streaming new tokens
  useEffect(() => {
    const convId = activeConv?.id ?? null;
    const switched = convId !== lastConvIdRef.current;
    lastConvIdRef.current = convId;
    if (switched) {
      const el = scrollAreaRef.current;
      if (el) {
        el.scrollTop = el.scrollHeight;
      }
      return;
    }
    if (pinnedToBottomRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: busy ? 'auto' : 'smooth', block: 'end' });
    }
  }, [activeConv?.id, activeConv?.messages, busy]);

  const handleScroll = () => {
    const el = scrollAreaRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    pinnedToBottomRef.current = distance < 120;
  };

  const prefetchConversation = useCallback(
    (id: string) => {
      if (!user || convCacheRef.current.has(id) || prefetchingIdsRef.current.has(id)) return;
      prefetchingIdsRef.current.add(id);
      const summary = conversations.find(c => c.id === id);
      loadUserConversation(user.uid, id, summary)
        .then(detail => {
          if (detail) convCacheRef.current.set(id, detail);
        })
        .catch(() => {})
        .finally(() => {
          prefetchingIdsRef.current.delete(id);
        });
    },
    [conversations, user]
  );

  const selectConversation = async (id: string) => {
    if (busy || activeConv?.id === id || !user) return;
    const reqId = ++selectReqIdRef.current;
    pinnedToBottomRef.current = true;

    const cached = convCacheRef.current.get(id);
    if (cached) {
      setActiveConv(cached);
      if (isCloudModel(cached.model) || colabUnlocked) {
        setSelectedModel(cached.model || settings.default_model);
      }
      setSwitchingConvId(null);
      return;
    }

    setSwitchingConvId(id);
    try {
      const summary = conversations.find(c => c.id === id);
      const detail = await loadUserConversation(user.uid, id, summary);
      if (detail) {
        convCacheRef.current.set(id, detail);
        if (selectReqIdRef.current === reqId) {
          setActiveConv(detail);
          if (isCloudModel(detail.model) || colabUnlocked) {
            setSelectedModel(detail.model || settings.default_model);
          }
        }
      }
    } finally {
      if (selectReqIdRef.current === reqId) {
        setSwitchingConvId(null);
      }
    }
  };

  const createNewChat = async (presetId = 'general') => {
    if (busy || !user) return null;
    const nowIso = new Date().toISOString();
    const modelId =
      colabUnlocked || isCloudModel(selectedModel)
        ? selectedModel || settings.default_model
        : openRouterModels[0]?.id || settings.default_model;
    const newConv: ConversationDetail = {
      id: crypto.randomUUID ? crypto.randomUUID() : `chat-${Date.now()}`,
      title: 'New Chat',
      model: modelId,
      preset_id: presetId,
      system_prompt:
        'You are FROM, a helpful, clear, and concise AI assistant. Format responses cleanly using Markdown and include runnable code examples when helpful.',
      summary: '',
      summarized_until_rowid: 0,
      created_at: nowIso,
      updated_at: nowIso,
      messages: [],
      documents: [],
    };
    convCacheRef.current.set(newConv.id, newConv);
    setActiveConv(newConv);
    setConversations(prev => [toSummary(newConv), ...prev.filter(c => c.id !== newConv.id)]);
    createUserConversation(user.uid, newConv).catch(err => console.error('Firestore create failed:', err));
    return newConv;
  };

  const handleDeleteActive = async () => {
    if (!activeConv || busy || !user) return;
    const deletedId = activeConv.id;
    convCacheRef.current.delete(deletedId);
    const remaining = conversations.filter(c => c.id !== deletedId);
    setConversations(remaining);
    setActiveConv(null);
    deleteUserConversation(user.uid, deletedId).catch(() => {});
    if (remaining.length > 0) {
      const next = await loadUserConversation(user.uid, remaining[0].id, remaining[0]);
      if (next) {
        convCacheRef.current.set(next.id, next);
        setActiveConv(next);
      }
    }
    showToast('Conversation deleted');
  };

  const handleRenameSubmit = async (id: string) => {
    const next = editingTitleValue.trim();
    setEditingTitleId(null);
    if (!next || !user) return;
    setConversations(prev => prev.map(c => (c.id === id ? { ...c, title: next } : c)));
    if (activeConv?.id === id) {
      setActiveConv(prev => (prev ? { ...prev, title: next } : prev));
    }
    const cached = convCacheRef.current.get(id);
    if (cached) convCacheRef.current.set(id, { ...cached, title: next });
    renameUserConversation(user.uid, id, next).catch(() => {});
  };

  const uploadFilesToConversation = useCallback(
    async (files: File[]) => {
      if (!files.length) return;
      let conv = activeConv;
      if (!conv) {
        conv = await createNewChat('general');
        if (!conv) return;
      }
      setUploadingState({ count: files.length, progress: 8, names: files.map(f => f.name) });
      try {
        let res: { documents: UploadedDocument[]; errors: Array<{ filename: string; error: string }> } | null = null;

        // If private GPU models are unlocked, try syncing the live endpoint first so uploads never hit Vercel 404
        if (colabUnlocked) {
          if (!isLocalHost() && !getApiBase()) {
            await verifyAndSyncEndpoint(cloudConfig, false).catch(() => false);
          }
          if (isLocalHost() || getApiBase()) {
            try {
              res = await api.uploadFiles(conv.id, files, pct => {
                setUploadingState(prev => (prev ? { ...prev, progress: pct } : prev));
              });
              // Cache original File blobs & full extracted text locally so visual preview & all models see 100% of tables/questions
              res.documents.forEach((doc, idx) => {
                const origFile = files[idx];
                if (origFile) saveArtifactBlob(doc.id, origFile).catch(() => {});
                const fullTxt = doc.full_text || doc.preview_text || '';
                if (fullTxt) cacheLocalDocText(doc.id, fullTxt);
              });
            } catch {
              res = null;
            }
          }
        }

        // Seamless 24/7 browser-side extraction (works with OpenRouter models AND when Colab is reconnecting!)
        if (!res) {
          res = await extractFilesLocallyInBrowser(conv.id, files, pct => {
            setUploadingState(prev => (prev ? { ...prev, progress: pct } : prev));
          });
        }

        if (res.documents.length > 0) {
          setActiveConv(prev =>
            prev
              ? { ...prev, documents: [...(prev.documents || []), ...res!.documents] }
              : prev
          );
          const warnCount = res.documents.reduce((sum, d) => sum + (d.warnings?.length || 0), 0);
          showToast(
            `Uploaded ${res.documents.length} file${res.documents.length === 1 ? '' : 's'}` +
              (warnCount ? ' (click chip to preview)' : '')
          );
        }
        if (res.errors?.length) {
          showToast(`Upload error: ${res.errors[0].filename} — ${res.errors[0].error}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'File upload failed';
        showToast(/NOT_FOUND|bom1::|404/i.test(msg) ? 'File server reconnecting — please try again in a moment' : msg);
      } finally {
        setUploadingState(null);
      }
    },
    [activeConv, cloudConfig, colabUnlocked, showToast, verifyAndSyncEndpoint]
  );

  const handleAttachFiles = () => {
    fileInputRef.current?.click();
    return [];
  };

  const onFileInputChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    e.target.value = '';
    if (!files.length) return;
    await uploadFilesToConversation(files);
  };

  const handleRemoveDocument = async (docId: string) => {
    try {
      await api.deleteFile(docId);
      setActiveConv(prev =>
        prev ? { ...prev, documents: (prev.documents || []).filter(d => d.id !== docId) } : prev
      );
      if (previewDoc?.id === docId) setPreviewDoc(null);
      showToast('File removed');
    } catch {
      showToast('Could not remove file');
    }
  };

  const openGeneratedArtifactPreview = useCallback((item: GeneratedFileItem) => {
    setActivePreview({
      kind: 'generated',
      id: item.id,
      filename: item.filename,
      format: item.format,
      sizeBytes: item.size_bytes,
      downloadUrl: item.preview_url || item.download_url,
      storage: item.storage || (item.download_url.startsWith('local://') ? 'local' : 'server'),
      version: item.version || 1,
      skillId: item.skill_id,
      validation: item.validation,
      generated: item,
    });
  }, []);

  const handleOpenPreview = async (doc: UploadedDocument) => {
    const ext = (doc.extension || '').replace(/^\./, '').toLowerCase();
    const previewable = ['pdf', 'docx', 'pptx', 'xlsx', 'xls', 'csv', 'txt', 'md', 'html', 'htm', 'json', 'svg', 'png', 'jpg', 'jpeg', 'webp'];
    if (previewable.includes(ext)) {
      setActivePreview({
        kind: 'uploaded',
        id: doc.id,
        filename: doc.filename,
        format: ext,
        sizeBytes: doc.size_bytes,
        downloadUrl: doc.raw_url || `/api/files/${doc.id}/raw`,
        storage: 'server',
        uploaded: doc,
      });
      return;
    }
    setPreviewDoc(doc);
    try {
      const full = await api.getFilePreview(doc.id);
      setPreviewDoc(full.document);
    } catch {
      /* keep summary preview */
    }
  };

  const handleDownloadGenerated = useCallback(
    async (gf: GeneratedFileItem) => {
      try {
        await triggerAuthenticatedDownload({
          id: gf.id,
          filename: gf.filename,
          downloadUrl: gf.download_url,
          storage: gf.storage || (gf.download_url.startsWith('local://') ? 'local' : 'server'),
        });
        showToast(`Downloaded ${gf.filename}`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Download failed');
      }
    },
    [showToast]
  );

  const handleConvertArtifact = useCallback(
    async (item: GeneratedFileItem, targetFmt: string) => {
      try {
        let converted: GeneratedFileItem;
        if (item.storage !== 'local' && !item.download_url.startsWith('local://') && connected && colabUnlocked) {
          const res = await api.convertArtifact(item.id, targetFmt, false);
          converted = res.file;
        } else {
          const baseSpec = (item.spec || {
            title: item.filename.replace(/\.[^.]+$/, ''),
            subtitle: 'Converted by FROM',
            markdown: `Converted from ${item.filename}`,
          }) as unknown as ArtifactSpec;
          converted = await generateClientValidatedArtifact({
            rawSpec: { ...baseSpec, format: targetFmt as ArtifactFormat },
            skillId: 'file-converter',
            version: (item.version || 1) + 1,
            parentId: item.id,
          });
        }
        setActiveConv(prev => {
          if (!prev) return prev;
          const nextConv: ConversationDetail = {
            ...prev,
            updated_at: new Date().toISOString(),
            messages: prev.messages.map(m =>
              m.generated_files?.some(g => g.id === item.id)
                ? { ...m, generated_files: [...(m.generated_files || []), converted] }
                : m
            ),
          };
          convCacheRef.current.set(nextConv.id, nextConv);
          if (user) saveUserConversation(user.uid, nextConv).catch(() => {});
          return nextConv;
        });
        openGeneratedArtifactPreview(converted);
        showToast(`Converted to ${converted.filename} (original preserved)`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Conversion failed');
      }
    },
    [colabUnlocked, connected, openGeneratedArtifactPreview, showToast, user]
  );

  const handleExportMessageAsDoc = async (msg: ChatMessage, fmt: string) => {
    setExportMenuMsgId(null);
    setExportingMsgId(msg.id);
    try {
      let fileRecord: GeneratedFileItem;
      if (connected && colabUnlocked) {
        const res = await api.generateDocument({
          conversation_id: activeConv?.id,
          message_id: msg.id.startsWith('temp-') ? undefined : msg.id,
          format: fmt,
          title: activeConv?.title || 'FROM Document',
          filename: (activeConv?.title || 'from_document').replace(/[^a-z0-9-_]+/gi, '_').toLowerCase(),
          markdown: msg.content,
        });
        fileRecord = res.file;
      } else {
        fileRecord = await generateClientValidatedArtifact({
          rawSpec: {
            format: fmt as ArtifactFormat,
            title: activeConv?.title || 'FROM Document',
            filename: (activeConv?.title || 'from_document').replace(/[^a-z0-9-_]+/gi, '_').toLowerCase(),
            markdown: msg.content,
          },
        });
      }
      setActiveConv(prev => {
        if (!prev) return prev;
        const updated: ConversationDetail = {
          ...prev,
          messages: prev.messages.map(m =>
            m.id === msg.id
              ? { ...m, generated_files: [...(m.generated_files || []), fileRecord] }
              : m
          ),
        };
        convCacheRef.current.set(updated.id, updated);
        if (user) saveUserConversation(user.uid, updated).catch(() => {});
        return updated;
      });
      openGeneratedArtifactPreview(fileRecord);
      await handleDownloadGenerated(fileRecord);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Export failed');
    } finally {
      setExportingMsgId(null);
    }
  };

  const handleDictate = () =>
    new Promise<string>(resolve => {
      const w = window as unknown as {
        SpeechRecognition?: new () => {
          lang: string;
          interimResults: boolean;
          maxAlternatives: number;
          onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
          onerror: (() => void) | null;
          onend: (() => void) | null;
          start: () => void;
        };
        webkitSpeechRecognition?: new () => {
          lang: string;
          interimResults: boolean;
          maxAlternatives: number;
          onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
          onerror: (() => void) | null;
          onend: (() => void) | null;
          start: () => void;
        };
      };
      const SpeechRec = w.SpeechRecognition || w.webkitSpeechRecognition;
      if (!SpeechRec) {
        showToast('Voice dictation requires Chrome or Edge');
        resolve('');
        return;
      }
      setIsDictating(true);
      const rec = new SpeechRec();
      rec.lang = 'en-US';
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      let transcript = '';
      rec.onresult = ev => {
        transcript = ev.results?.[0]?.[0]?.transcript || '';
      };
      rec.onerror = () => {
        setIsDictating(false);
        resolve('');
      };
      rec.onend = () => {
        setIsDictating(false);
        resolve(transcript);
      };
      try {
        rec.start();
      } catch {
        setIsDictating(false);
        resolve('');
      }
    });

  const runStream = async ({
    rawText,
    modelOverride,
    effortOverride,
    regenerate = false,
  }: {
    rawText: string;
    modelOverride?: string;
    effortOverride?: string;
    regenerate?: boolean;
  }) => {
    if (busy) return;
    let conv = activeConv;
    if (!conv) {
      conv = await createNewChat('general');
      if (!conv) return;
    }

    const activeModel = modelOverride || selectedModel || settings.default_model;
    const activeEffort = effortOverride || effort;
    const expandedMessage = regenerate ? '' : expandSlashCommand(rawText);

    // Block Colab GPU models & /image unless unlocked with access key (Gemini & OpenRouter models have NO lock)
    const wantsColab = !isCloudModel(activeModel) || expandedMessage.trim().toLowerCase().startsWith('/image');
    if (wantsColab && !colabUnlocked) {
      setPendingLockedModel(activeModel);
      setUnlockInput('');
      setUnlockError('');
      setUnlockModalOpen(true);
      return;
    }

    // Grab currently staged (unsent) files so they move INTO this user message bubble just like ChatGPT!
    const stagedDocs = regenerate
      ? []
      : (conv.documents || []).filter(d => !d.message_id);
    const stagedDocIds = stagedDocs.map(d => d.id);

    const tempUserId = `temp-user-${Date.now()}`;
    const tempAsstId = `temp-asst-${Date.now()}`;
    const nowIso = new Date().toISOString();

    const displayUserContent = regenerate
      ? ''
      : expandedMessage || (stagedDocs.length > 0 ? 'Analyze the attached file(s).' : '');

    setActiveConv(prev => {
      if (!prev) return prev;
      let baseMessages = prev.messages;
      if (regenerate && baseMessages.length > 0 && baseMessages[baseMessages.length - 1].role === 'assistant') {
        baseMessages = baseMessages.slice(0, -1);
      }
      // Mark staged docs as belonging to this sent user message so they clear from the composer immediately!
      const updatedDocs = (prev.documents || []).map(d =>
        stagedDocIds.includes(d.id) ? { ...d, message_id: tempUserId } : d
      );
      const appended: ChatMessage[] = regenerate
        ? [
            {
              id: tempAsstId,
              conversation_id: prev.id,
              role: 'assistant',
              content: '',
              thinking: '',
              metrics: { model: activeModel, effort: activeEffort },
              rating: 0,
              created_at: nowIso,
              streaming: true,
              thinkingDone: false,
            },
          ]
        : [
            {
              id: tempUserId,
              conversation_id: prev.id,
              role: 'user',
              content: displayUserContent,
              thinking: '',
              metrics: {},
              rating: 0,
              created_at: nowIso,
              documents: stagedDocs,
            },
            {
              id: tempAsstId,
              conversation_id: prev.id,
              role: 'assistant',
              content: '',
              thinking: '',
              metrics: { model: activeModel, effort: activeEffort },
              rating: 0,
              created_at: nowIso,
              streaming: true,
              thinkingDone: false,
            },
          ];
      return { ...prev, model: activeModel, documents: updatedDocs, messages: [...baseMessages, ...appended] };
    });

    pinnedToBottomRef.current = true;
    setBusy(true);
    const controller = new AbortController();
    abortRef.current = controller;

    let realAsstId = tempAsstId;
    // Coalesce high-frequency SSE chunks to at most 1 React commit per animation frame (~60fps)
    let pendingThinking = '';
    let pendingContent = '';
    let flushRafId = 0;

    const flushStreamBuffers = () => {
      if (flushRafId) {
        cancelAnimationFrame(flushRafId);
        flushRafId = 0;
      }
      if (!pendingThinking && !pendingContent) return;
      const addThink = pendingThinking;
      const addContent = pendingContent;
      pendingThinking = '';
      pendingContent = '';
      setActiveConv(prev => {
        if (!prev) return prev;
        return {
          ...prev,
          messages: prev.messages.map(m =>
            m.id === realAsstId
              ? {
                  ...m,
                  thinking: addThink ? m.thinking + addThink : m.thinking,
                  content: addContent ? m.content + addContent : m.content,
                  thinkingDone: addContent ? true : m.thinkingDone,
                }
              : m
          ),
        };
      });
    };

    const scheduleStreamFlush = () => {
      if (!flushRafId) {
        flushRafId = requestAnimationFrame(flushStreamBuffers);
      }
    };

    const useEdgeProxy = isCloudModel(activeModel) && openRouterViaEdge;
    const useGeminiEdge = isGeminiModel(activeModel);
    let streamedFullText = '';

    // Find latest artifact in this conversation so edits preserve untouched sections & version cleanly
    const priorArtifacts = (conv.messages || []).flatMap(m => m.generated_files || []);
    const latestArtifact = priorArtifacts.length > 0 ? priorArtifacts[priorArtifacts.length - 1] : null;
    const activeRuleProfile = extractRuleProfile(expandedMessage, {
      hasUploadedDocs: Boolean(conv.documents?.length),
      hasUploadedImages: Boolean(conv.documents?.some(d => d.file_kind === 'image')),
    });

    const streamHandlers = {
      onMeta: (meta: {
        conversation_id: string;
        user_message_id: string | null;
        assistant_message_id: string;
        title: string | null;
        model: string;
        effort: string;
        tools?: Array<{ tool: string; query: string; ok: boolean; count?: number }>;
        skills?: ActiveSkillBadge[];
        rule_profile?: string;
      }) => {
        realAsstId = meta.assistant_message_id;
        setActiveConv(prev => {
          if (!prev) return prev;
          const nextDocs = (prev.documents || []).map(d =>
            d.message_id === tempUserId && meta.user_message_id
              ? { ...d, message_id: meta.user_message_id }
              : d
          );
          return {
            ...prev,
            title: meta.title || prev.title,
            documents: nextDocs,
            messages: prev.messages.map(m => {
              if (m.id === tempUserId && meta.user_message_id) return { ...m, id: meta.user_message_id };
              if (m.id === tempAsstId) {
                return {
                  ...m,
                  id: meta.assistant_message_id,
                  tools_used: meta.tools || [],
                  skills_used: meta.skills || [],
                  rule_profile: meta.rule_profile || '',
                };
              }
              return m;
            }),
          };
        });
      },
      onCompacted: (info: { summary: string; summarized_until_rowid: number; folded_count: number }) => {
        setActiveConv(prev =>
          prev
            ? { ...prev, summary: info.summary, summarized_until_rowid: info.summarized_until_rowid }
            : prev
        );
        showToast(`Compacted ${info.folded_count} earlier turns into memory`);
      },
      onThinking: (delta: string) => {
        pendingThinking += delta;
        scheduleStreamFlush();
      },
      onToken: (delta: string) => {
        streamedFullText += delta;
        pendingContent += delta;
        scheduleStreamFlush();
      },
      onFilesGenerated: (data: {
        assistant_message_id: string;
        files: GeneratedFileItem[];
        clean_content: string;
      }) => {
        flushStreamBuffers();
        setActiveConv(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            messages: prev.messages.map(m =>
              m.id === realAsstId
                ? {
                    ...m,
                    content: data.clean_content || m.content,
                    generated_files: [...(m.generated_files || []), ...data.files],
                  }
                : m
            ),
          };
        });
        if (data.files.length > 0) {
          openGeneratedArtifactPreview(data.files[0]);
          showToast(`Generated ${data.files.map(f => f.filename).join(', ')}`);
        }
      },
      onRefined: (data: { assistant_message_id: string; content: string }) => {
        flushStreamBuffers();
        setActiveConv(prev =>
          prev
            ? {
                ...prev,
                messages: prev.messages.map(m =>
                  m.id === realAsstId ? { ...m, content: data.content } : m
                ),
              }
            : prev
        );
        showToast('2-pass self-critique verified & hardened code');
      },
      onDone: (data: { assistant_message_id: string; metrics: ChatMessage['metrics'] }) => {
        flushStreamBuffers();
        if (!useEdgeProxy) setConnected(true);
        const finalizeConv = (extraFiles?: GeneratedFileItem[], cleanedContent?: string) => {
          setActiveConv(prev => {
            if (!prev) return prev;
            const autoTitle =
              prev.title === 'New Chat' && displayUserContent
                ? displayUserContent.trim().replace(/\s+/g, ' ').slice(0, 52)
                : prev.title;
            const nextConv: ConversationDetail = {
              ...prev,
              title: autoTitle,
              updated_at: new Date().toISOString(),
              messages: prev.messages.map(m =>
                m.id === realAsstId
                  ? {
                      ...m,
                      content: cleanedContent || m.content,
                      generated_files: extraFiles?.length
                        ? [...(m.generated_files || []), ...extraFiles]
                        : m.generated_files,
                      streaming: false,
                      thinkingDone: true,
                      metrics: data.metrics || m.metrics,
                    }
                  : m
              ),
            };
            convCacheRef.current.set(nextConv.id, nextConv);
            if (user) {
              saveUserConversation(user.uid, nextConv).catch(err =>
                console.error('Firestore save failed:', err)
              );
            }
            return nextConv;
          });
        };

        // Unified Model-Independent Artifact Pipeline for OpenRouter Cloud Models (GLM 5.3, Nemotron 3 Ultra, etc.)
        if (useEdgeProxy && streamedFullText) {
          const fallbackTitle =
            conv.title !== 'New Chat'
              ? conv.title
              : displayUserContent.trim().replace(/\s+/g, ' ').slice(0, 48) || 'Document';
          const extracted = extractAllArtifactSpecs(
            streamedFullText,
            expandedMessage,
            fallbackTitle,
            activeRuleProfile
          );
          if (extracted.length > 0) {
            Promise.all(
              extracted.map(async ({ spec, skillId }) => {
                const isEditSameFmt = Boolean(
                  latestArtifact && activeRuleProfile.is_edit_request && latestArtifact.format === spec.format
                );
                const nextVersion = isEditSameFmt ? (latestArtifact?.version || 1) + 1 : 1;
                const parentId =
                  isEditSameFmt && activeRuleProfile.preserve_original_on_edit ? latestArtifact?.id || '' : '';

                // Use backend materializer if online & unlocked; otherwise generate real binary locally in browser!
                if (connected && colabUnlocked) {
                  try {
                    const res = await api.generateDocument({
                      conversation_id: conv.id,
                      message_id: realAsstId,
                      format: spec.format,
                      filename: spec.filename,
                      title: spec.title,
                      subtitle: spec.subtitle,
                      markdown: spec.markdown,
                      content: spec.content,
                      style: spec.style as Record<string, unknown> | undefined,
                      sections: spec.sections as Array<Record<string, unknown>> | undefined,
                      slides: spec.slides as Array<Record<string, unknown>> | undefined,
                      sheets: spec.sheets as Array<Record<string, unknown>> | undefined,
                      skill_id: skillId,
                      parent_id: parentId,
                      version: nextVersion,
                      user_prompt: expandedMessage,
                    });
                    return res.file;
                  } catch {
                    /* fall back seamlessly to client binary generator */
                  }
                }
                return generateClientValidatedArtifact({
                  rawSpec: spec,
                  skillId,
                  userPrompt: expandedMessage,
                  version: nextVersion,
                  parentId,
                });
              })
            )
              .then(files => {
                const cleaned = stripAllArtifactBlocks(streamedFullText);
                finalizeConv(files, cleaned || streamedFullText);
                if (files.length > 0) {
                  openGeneratedArtifactPreview(files[0]);
                  showToast(`Generated ${files.map(f => f.filename).join(', ')}`);
                }
              })
              .catch(err => {
                console.error('Artifact generation error:', err);
                finalizeConv();
              });
            return;
          }
        }

        finalizeConv();
      },
      onError: (errMsg: string) => {
        flushStreamBuffers();
        setActiveConv(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            messages: prev.messages.map(m =>
              m.id === realAsstId ? { ...m, streaming: false, thinkingDone: true, error: errMsg } : m
            ),
          };
        });
      },
    };

    try {
      if (useEdgeProxy) {
        const priorMsgs = (conv.messages || [])
          .filter(m => !m.streaming && m.content)
          .slice(0, regenerate && conv.messages.at(-1)?.role === 'assistant' ? -1 : undefined)
          .map(m => ({ role: m.role as 'user' | 'assistant', content: m.content }));

        // Gather ALL conversation docs (top-level + attached inside earlier user messages, deduplicated by id)
        const docById = new Map<string, UploadedDocument>();
        for (const d of conv.documents || []) docById.set(d.id, d);
        for (const m of conv.messages || []) {
          for (const d of m.documents || []) {
            if (!docById.has(d.id)) docById.set(d.id, d);
          }
        }
        const allConvDocs = Array.from(docById.values());

        const docContextParts = (
          await Promise.all(
            allConvDocs
              .filter(d => d.file_kind !== 'image' && !/\.(png|jpe?g|webp)$/i.test(d.filename))
              .map(async d => {
                let body = getCachedLocalDocText(d.id) || d.full_text || d.preview_text || '';
                if (body.length <= 1850) {
                  // 1. Try local IndexedDB raw blob re-extraction first (works 24/7 even without Colab!)
                  try {
                    const localBlob = await loadArtifactBlob(d.id);
                    if (localBlob && localBlob.size > 0) {
                      const reExtracted = await extractTextFromStoredBlob(localBlob, d.filename);
                      if (reExtracted.length > body.length) {
                        body = reExtracted;
                        cacheLocalDocText(d.id, body);
                      }
                    }
                  } catch {
                    /* ignore */
                  }
                  // 2. Fallback to Colab backend full chunks if unlocked & online
                  if (body.length <= 1850 && connected && colabUnlocked && !d.raw_url?.startsWith('local://')) {
                    try {
                      const fullRes = await api.getFilePreview(d.id);
                      const chunks = fullRes.document.chunks || [];
                      if (chunks.length > 0) {
                        body = chunks.map(c => `[${c.location}]\n${c.content}`).join('\n\n');
                        cacheLocalDocText(d.id, body);
                      }
                    } catch {
                      /* keep existing body */
                    }
                  }
                }
                return body ? `[Attached file: ${d.filename} (${d.summary_label})]\n${body.slice(0, 32000)}` : '';
              })
          )
        ).filter(Boolean);

        // Extract actual image pixels (base64 JPEG data URLs) for up to 4 uploaded images so OpenRouter Vision models read them directly!
        const imageDocs = allConvDocs
          .filter(d => d.file_kind === 'image' || /\.(png|jpe?g|webp)$/i.test(d.filename))
          .slice(-4);
        const visionImages = (
          await Promise.all(
            imageDocs.map(async d => {
              try {
                const blob = await fetchArtifactBytes({
                  id: d.id,
                  downloadUrl: d.raw_url || `/api/files/${d.id}/raw`,
                  storage: d.raw_url?.startsWith('local://') ? 'local' : 'server',
                });
                const dataUrl = await blobToVisionDataUrl(blob, d.id);
                return dataUrl ? { name: d.filename, data_url: dataUrl } : null;
              } catch {
                return null;
              }
            })
          )
        ).filter((x): x is { name: string; data_url: string } => Boolean(x));

        const baseMsgs = regenerate
          ? priorMsgs
          : [...priorMsgs, { role: 'user' as const, content: displayUserContent }];

        // Always attach full extracted file context on EVERY turn (including Regenerate!)
        const edgeMessages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }> =
          docContextParts.length > 0
            ? [
                {
                  role: 'system',
                  content:
                    '[Uploaded Conversation Documents — Full Extracted Text Including All Tables & Questions]\n\n' +
                    docContextParts.join('\n\n'),
                },
                ...baseMsgs,
              ]
            : baseMsgs;
        const edgeTitle =
          conv.title === 'New Chat' && displayUserContent
            ? displayUserContent.trim().replace(/\s+/g, ' ').slice(0, 48)
            : null;
        const edgePayload = {
          model: activeModel,
          messages: edgeMessages,
          images: visionImages.length > 0 ? visionImages : undefined,
          temperature: parseFloat(settings.temperature) || 0.6,
          effort: activeEffort,
          conversation_id: conv.id,
          user_message_id: tempUserId,
          assistant_message_id: tempAsstId,
          title: edgeTitle,
          has_uploaded_docs: allConvDocs.length > 0,
          has_uploaded_images: visionImages.length > 0 || imageDocs.length > 0,
          latest_artifact: latestArtifact
            ? {
                id: latestArtifact.id,
                filename: latestArtifact.filename,
                format: latestArtifact.format,
                version: latestArtifact.version || 1,
                spec: latestArtifact.spec || null,
              }
            : null,
        };
        if (useGeminiEdge) {
          await streamGeminiEdge(edgePayload, streamHandlers, controller.signal);
        } else {
          await streamOpenRouterEdge(edgePayload, streamHandlers, controller.signal);
        }
      } else {
        const priorForColab = (conv.messages || [])
          .filter(m => !m.streaming && m.content)
          .slice(0, regenerate && conv.messages.at(-1)?.role === 'assistant' ? -1 : undefined)
          .slice(-20)
          .map(m => ({ role: m.role as 'user' | 'assistant', content: m.content }));
        // Include ALL locally-extracted conversation docs across follow-up turns too (never drop context after turn 1!)
        const allLocalDocs = Array.from(
          new Map(
            [...(conv.documents || []), ...(conv.messages || []).flatMap(m => m.documents || [])]
              .filter(d => d.raw_url?.startsWith('local://') && d.file_kind !== 'image')
              .map(d => [d.id, d])
          ).values()
        );
        const localStagedAttachments = allLocalDocs
          .map(d => ({
            name: d.filename,
            content: (getCachedLocalDocText(d.id) || d.full_text || d.preview_text || '').slice(0, 24000),
          }))
          .filter(a => a.content.length > 0);
        const serverStagedDocIds = stagedDocs
          .filter(d => !d.raw_url?.startsWith('local://'))
          .map(d => d.id);
        await streamChat(
          {
            conversation_id: conv.id,
            message: expandedMessage,
            model: activeModel,
            effort: activeEffort,
            context_ids: [],
            document_ids: serverStagedDocIds,
            attachments: localStagedAttachments,
            history: priorForColab,
            regenerate,
          },
          streamHandlers,
          controller.signal,
          colabKey
        );
      }
    } catch (err) {
      flushStreamBuffers();
      if ((err as Error).name !== 'AbortError') {
        setActiveConv(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            messages: prev.messages.map(m =>
              m.id === realAsstId
                ? {
                    ...m,
                    streaming: false,
                    thinkingDone: true,
                    error: err instanceof Error ? err.message : String(err),
                  }
                : m
            ),
          };
        });
      } else {
        setActiveConv(prev => {
          if (!prev) return prev;
          return {
            ...prev,
            messages: prev.messages.map(m =>
              m.id === realAsstId ? { ...m, streaming: false, thinkingDone: true } : m
            ),
          };
        });
      }
    } finally {
      flushStreamBuffers();
      // Safety net: guarantee no message is ever left stuck in streaming/thinking state after stream ends
      setActiveConv(prev => {
        if (!prev) return prev;
        const target = prev.messages.find(m => m.id === realAsstId);
        if (!target || !target.streaming) return prev;
        return {
          ...prev,
          messages: prev.messages.map(m =>
            m.id === realAsstId
              ? {
                  ...m,
                  streaming: false,
                  thinkingDone: true,
                  error:
                    m.error ||
                    (!m.content ? 'Response ended unexpectedly. Click Try again.' : undefined),
                }
              : m
          ),
        };
      });
      setBusy(false);
      abortRef.current = null;
      if (connected && !useEdgeProxy) {
        setTimeout(() => {
          api.listMemories().then(res => setMemories(res.memories)).catch(() => {});
        }, 3500);
      }
    }
  };

  const handlePromptSend = async (text: string, detail: PromptBarSendDetail) => {
    const trimmed = text.trim();
    if (trimmed.startsWith('/remember')) {
      if (!colabUnlocked) {
        setPendingLockedModel(selectedModel);
        setUnlockInput('');
        setUnlockError('');
        setUnlockModalOpen(true);
        return;
      }
      const fact = trimmed.slice(9).trim();
      if (!fact) {
        showToast('Usage: /remember <fact to remember>');
        return;
      }
      try {
        const res = await api.createMemory({ content: fact, category: 'general' });
        setMemories(prev => [res.memory, ...prev]);
        showToast('Saved to cross-chat memory');
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Already remembered');
      }
      return;
    }

    if (trimmed === '/compact') {
      if (!colabUnlocked) {
        setPendingLockedModel(selectedModel);
        setUnlockInput('');
        setUnlockError('');
        setUnlockModalOpen(true);
        return;
      }
      if (!activeConv) {
        showToast('No active conversation to compact');
        return;
      }
      showToast('Compacting earlier context…');
      try {
        const res = await api.compactConversation(activeConv.id);
        if (res.compacted) {
          setActiveConv(prev =>
            prev ? { ...prev, summary: res.summary, summarized_until_rowid: res.summarized_until_rowid } : prev
          );
          showToast(`Compacted ${res.folded_count ?? 0} earlier messages`);
        } else {
          showToast(res.reason || 'Not enough messages to compact yet');
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Compaction failed');
      }
      return;
    }

    const pickedModel = detail.model?.key || selectedModel;
    if (pickedModel && pickedModel !== selectedModel) setSelectedModel(pickedModel);
    if (detail.effort && detail.effort !== effort) setEffort(detail.effort);
    runStream({
      rawText: text,
      modelOverride: pickedModel,
      effortOverride: detail.effort,
    });
  };

  const handleRateMessage = async (msgId: string, rating: number) => {
    if (msgId.startsWith('temp-')) return;
    setActiveConv(prev => {
      if (!prev) return prev;
      const updated: ConversationDetail = {
        ...prev,
        messages: prev.messages.map(m => (m.id === msgId ? { ...m, rating } : m)),
      };
      convCacheRef.current.set(updated.id, updated);
      if (user) saveUserConversation(user.uid, updated).catch(() => {});
      return updated;
    });
    if (connected && colabUnlocked) {
      api.rateMessage(msgId, rating).catch(() => {});
    }
  };

  // Compute live ContextMeter items & limit
  const contextLimit = useMemo(() => {
    const base = parseInt(settings.num_ctx, 10) || 32768;
    if (effort === 'Max' || effort === 'Extra') return Math.max(base, 32768);
    return base;
  }, [settings.num_ctx, effort]);

  const contextItems = useMemo<ContextItem[]>(() => {
    const sysPrompt = activeConv?.system_prompt || '';
    const instructionsTokens = estimateTokens(sysPrompt);
    const msgs = activeConv?.messages || [];
    const summarizedUntil = activeConv?.summarized_until_rowid || 0;
    const summaryTokens = estimateTokens(activeConv?.summary || '');

    // Count only unsummarized messages (compacted turns live in summaryTokens instead!)
    let convoTokens = 0;
    for (const m of msgs) {
      if (summarizedUntil > 0 && m.rowid != null && m.rowid <= summarizedUntil) continue;
      convoTokens += estimateTokens(m.content);
    }

    // Approximate recalled memories budget (up to 8 active memories)
    const memoryTokens =
      settings.memory_enabled === 'false'
        ? 0
        : memories.slice(0, 8).reduce((sum, item) => sum + estimateTokens(item.content), 0);

    // Approximate uploaded documents context budget (capped at 42% of num_ctx)
    const rawDocTokens = (activeConv?.documents || []).reduce((sum, d) => sum + (d.total_tokens || 0), 0);
    const docTokens = Math.min(rawDocTokens, Math.round(contextLimit * 0.42));

    // Only include live reasoning tokens while the current turn is still generating
    const latest = msgs[msgs.length - 1];
    const activeReasoningTokens = latest?.streaming ? estimateTokens(latest.thinking) : 0;

    const items: ContextItem[] = [
      { label: 'Conversation', tokens: convoTokens, color: '#688dff' },
    ];
    if (docTokens > 0) {
      items.push({ label: 'Files', tokens: docTokens, color: '#38bdf8' });
    }
    if (summaryTokens > 0) {
      items.push({ label: 'Compacted summary', tokens: summaryTokens, color: '#3ec8ab' });
    }
    if (memoryTokens > 0) {
      items.push({ label: 'Memory', tokens: memoryTokens, color: '#c68fff' });
    }
    if (activeReasoningTokens > 0) {
      items.push({ label: 'Live thinking', tokens: activeReasoningTokens, color: '#f472b6' });
    }
    items.push({ label: 'Instructions', tokens: instructionsTokens, color: '#ffb254' });
    return items;
  }, [activeConv, memories, settings.memory_enabled, contextLimit]);

  const promptBarModels = useMemo<PromptBarModel[]>(() => {
    const byName = new Map<string, PromptBarModel>();
    // Unlocked 24/7 Cloud models (Gemini & OpenRouter) first
    for (const orModel of openRouterModels) {
      if (!byName.has(orModel.id)) {
        byName.set(orModel.id, {
          key: orModel.id,
          name: orModel.name,
          tag: orModel.tag || 'Open',
        });
      }
    }
    // Private Colab GPU models (locked with access key until unlocked)
    for (const liveName of availableModels) {
      if (!liveName || isEmbeddingModel(liveName)) continue;
      if (!byName.has(liveName)) {
        byName.set(liveName, {
          key: liveName,
          name: formatShortModelName(liveName, openRouterModels),
          tag: colabUnlocked ? (connected ? 'Live' : 'Unlocked') : '🔒 Locked',
        });
      }
    }
    if (selectedModel && !isEmbeddingModel(selectedModel) && !byName.has(selectedModel)) {
      byName.set(selectedModel, {
        key: selectedModel,
        name: formatShortModelName(selectedModel, openRouterModels),
        tag: isGeminiModel(selectedModel)
          ? 'Gemini'
          : isOpenRouterModel(selectedModel)
            ? 'Open'
            : colabUnlocked
              ? 'Live'
              : '🔒 Locked',
      });
    }
    return Array.from(byName.values());
  }, [availableModels, colabUnlocked, connected, openRouterModels, selectedModel]);

  const promptBarSources = useMemo<PromptBarSource[]>(
    () => [
      {
        key: 'upload-files',
        name: 'Upload files',
        icon: Attachment01Icon,
        attach: true,
      },
    ],
    []
  );

  const filteredConversations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return conversations;
    return conversations.filter(c => c.title.toLowerCase().includes(q));
  }, [conversations, searchQuery]);

  const pendingDocs = useMemo(
    () => (activeConv?.documents || []).filter(d => !d.message_id),
    [activeConv?.documents]
  );

  if (!authReady) {
    return <div className="auth-gate" />;
  }

  if (!user) {
    return (
      <div className="auth-gate">
        <div className="auth-card">
          <h1 className="auth-brand">FROM</h1>
          <p className="auth-sub">Sign in with Google to sync your private chats across devices.</p>
          <button
            type="button"
            className="auth-google-btn"
            disabled={authBusy}
            onClick={handleGoogleSignIn}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="#4285F4"
                d="M23.49 12.27c0-.79-.07-1.55-.2-2.27H12v4.3h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.08 3.56-5.15 3.56-8.65z"
              />
              <path
                fill="#34A853"
                d="M12 24c3.24 0 5.95-1.07 7.93-2.91l-3.87-3c-1.07.72-2.44 1.15-4.06 1.15-3.12 0-5.77-2.11-6.72-4.95H1.28v3.1A12 12 0 0 0 12 24z"
              />
              <path
                fill="#FBBC05"
                d="M5.28 14.29A7.2 7.2 0 0 1 4.9 12c0-.79.14-1.56.38-2.29v-3.1H1.28A12 12 0 0 0 0 12c0 1.94.46 3.77 1.28 5.39l4-3.1z"
              />
              <path
                fill="#EA4335"
                d="M12 4.76c1.76 0 3.34.61 4.58 1.8l3.44-3.44C17.95 1.19 15.24 0 12 0A12 12 0 0 0 1.28 6.61l4 3.1c.95-2.84 3.6-4.95 6.72-4.95z"
              />
            </svg>
            <span>{authBusy ? 'Signing in…' : 'Continue with Google'}</span>
          </button>
          {authError ? <p className="auth-error">{authError}</p> : null}
        </div>
      </div>
    );
  }

  return (
    <div className={`studio-shell${activePreview ? ' studio-shell--artifact-open' : ''}`}>
      {/* Universal file picker */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={UNIVERSAL_ACCEPT}
        style={{ display: 'none' }}
        onChange={onFileInputChange}
      />

      {/* Left Sidebar */}
      <aside className={`sidebar${sidebarOpen ? '' : ' sidebar--collapsed'}`}>
        <div className="sidebar-top">
          <div className="brand-row">
            <div className="brand">
              <div className="brand-text">
                <strong>FROM</strong>
              </div>
            </div>
            <button
              type="button"
              className="icon-btn icon-btn--ghost"
              onClick={() => setSidebarOpen(false)}
              aria-label="Collapse sidebar"
            >
              <HugeiconsIcon icon={Menu01Icon} size={18} strokeWidth={2} />
            </button>
          </div>

          <button
            type="button"
            className="new-chat-btn"
            onClick={() => createNewChat('general')}
          >
            <HugeiconsIcon icon={PlusSignIcon} size={16} strokeWidth={2.2} />
            <span>New Chat</span>
          </button>

          <div className="search-wrap">
            <HugeiconsIcon icon={Search01Icon} size={15} strokeWidth={1.9} />
            <input
              type="text"
              placeholder="Search chats…"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
            />
          </div>
        </div>

        <div className="conv-list">
          {filteredConversations.length === 0 ? (
            <div className="conv-empty">No conversations yet</div>
          ) : (
            filteredConversations.map(conv => {
              const isSelected = (switchingConvId || activeConv?.id) === conv.id;
              const isEditing = editingTitleId === conv.id;
              return (
                <div
                  key={conv.id}
                  className={`conv-item${isSelected ? ' conv-item--active' : ''}`}
                  onMouseEnter={() => prefetchConversation(conv.id)}
                  onFocus={() => prefetchConversation(conv.id)}
                  onClick={() => !isEditing && selectConversation(conv.id)}
                >
                  {isEditing ? (
                    <input
                      autoFocus
                      className="conv-rename-input"
                      value={editingTitleValue}
                      onChange={e => setEditingTitleValue(e.target.value)}
                      onBlur={() => handleRenameSubmit(conv.id)}
                      onKeyDown={e => {
                        if (e.key === 'Enter') handleRenameSubmit(conv.id);
                        if (e.key === 'Escape') setEditingTitleId(null);
                      }}
                      onClick={e => e.stopPropagation()}
                    />
                  ) : (
                    <>
                      <span className="conv-title" title={conv.title}>
                        {conv.title}
                      </span>
                      <button
                        type="button"
                        className="conv-edit-btn"
                        aria-label="Rename conversation"
                        onClick={e => {
                          e.stopPropagation();
                          setEditingTitleId(conv.id);
                          setEditingTitleValue(conv.title);
                        }}
                      >
                        <HugeiconsIcon icon={Edit02Icon} size={13} strokeWidth={2} />
                      </button>
                    </>
                  )}
                </div>
              );
            })
          )}
        </div>

        <div className="sidebar-footer">
          {activeConv ? (
            <div className="sidebar-delete-wrap">
              <HoldButton
                size="sm"
                holdTime={1200}
                doneLabel="Deleted"
                backgroundColor="#1c1c21"
                fillColor="#dc3745"
                textColor="#d4d4d8"
                radius={11}
                disabled={busy}
                className="sidebar-hold-delete"
                icon={<HugeiconsIcon icon={Delete02Icon} size={14} strokeWidth={2} />}
                onHold={handleDeleteActive}
              >
                Hold to delete chat
              </HoldButton>
            </div>
          ) : null}

          <div className="user-account-card">
            {user.photoURL ? (
              <img src={user.photoURL} alt="" className="user-avatar" referrerPolicy="no-referrer" />
            ) : (
              <span className="user-avatar user-avatar--fallback">
                {(user.displayName || user.email || 'U')[0].toUpperCase()}
              </span>
            )}
            <div className="user-account-meta">
              <strong>{user.displayName || 'Account'}</strong>
              <span>{user.email || ''}</span>
            </div>
            <button
              type="button"
              className="user-signout-btn"
              onClick={handleSignOut}
              title="Sign out"
            >
              Sign out
            </button>
          </div>

          <div className="colab-status-stack">
            <div className="colab-status-card" style={{ cursor: 'default' }}>
              <span
                className={`status-dot${
                  recoveryPhase === 'connected' || cloudOnlyMode
                    ? ' status-dot--ok'
                    : recoveryPhase === 'reconnecting' || recoveryPhase === 'checking' || recoveryPhase === 'verifying_model'
                      ? ' status-dot--pulse'
                      : ' status-dot--off'
                }`}
              />
              <div className="status-meta">
                <strong>
                  {recoveryPhase === 'connected' || cloudOnlyMode
                    ? 'Online'
                    : recoveryPhase === 'verifying_model'
                      ? 'Warming up…'
                      : recoveryPhase === 'reconnecting' || recoveryPhase === 'checking'
                        ? 'Connecting…'
                        : 'Offline'}
                </strong>
                <span>
                  {recoveryPhase === 'connected'
                    ? `${formatShortModelName(selectedModel, openRouterModels)}${!isCloudModel(selectedModel) && latencyMs != null ? ` · ${latencyMs}ms` : ''}`
                    : cloudOnlyMode
                      ? formatShortModelName(selectedModel, openRouterModels)
                      : recoveryNote}
                </span>
              </div>
            </div>
          </div>
        </div>
      </aside>

      {/* Main Workspace with Drag-and-Drop Universal File Upload */}
      <main
        className="workspace"
        onDragEnter={e => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            dragDepthRef.current += 1;
            setDraggingFiles(true);
          }
        }}
        onDragOver={e => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }
        }}
        onDragLeave={e => {
          if (e.dataTransfer?.types?.includes('Files')) {
            e.preventDefault();
            dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
            if (dragDepthRef.current === 0) setDraggingFiles(false);
          }
        }}
        onDrop={async e => {
          e.preventDefault();
          dragDepthRef.current = 0;
          setDraggingFiles(false);
          const dropped = Array.from(e.dataTransfer?.files || []);
          if (dropped.length) await uploadFilesToConversation(dropped);
        }}
      >
        {draggingFiles ? (
          <div className="drop-overlay">
            <div className="drop-overlay-card">
              <HugeiconsIcon icon={Attachment01Icon} size={30} strokeWidth={1.8} />
              <strong>Drop files to upload</strong>
              <span>PDF, Word, PowerPoint, Excel, CSV, JSON, Code, Text &amp; Images</span>
            </div>
          </div>
        ) : null}
        {/* Top Bar */}
        <header className="topbar">
          <div className="topbar-left">
            {!sidebarOpen ? (
              <button
                type="button"
                className="icon-btn"
                onClick={() => setSidebarOpen(true)}
                aria-label="Open sidebar"
              >
                <HugeiconsIcon icon={Menu01Icon} size={18} strokeWidth={2} />
              </button>
            ) : null}
          </div>

          <div className="topbar-right">
            {/* Floating ContextMeter in top-right */}
            <div className="context-meter-anchor">
              <div className="context-meter-float">
                <ContextMeter
                  title="Context Window"
                  limit={contextLimit}
                  segments={48}
                  defaultOpen={false}
                  showRemaining
                  surfaceColor="#111114"
                  color="#f4f4f5"
                  width={280}
                  radius={12}
                  items={contextItems}
                />
              </div>
            </div>
          </div>
        </header>

        {/* Scrollable Chat Thread */}
        <section className="chat-scroll" ref={scrollAreaRef} onScroll={handleScroll}>
          {!activeConv || activeConv.messages.length === 0 ? null : (
            <div className="message-stream">
              {(() => {
                const otherExchanges = conversations
                  .filter(c => c.id !== activeConv.id)
                  .reduce((sum, c) => sum + Math.floor((c.message_count || 0) / 2), 0);
                let assistantTurn = 0;

                return activeConv.messages.map((msg, idx) => {
                  const isLast = idx === activeConv.messages.length - 1;
                  const isUser = msg.role === 'user';
                  if (!isUser) assistantTurn += 1;
                  const globalTurn = otherExchanges + assistantTurn;
                  const hasFileOutput = Boolean(msg.generated_files && msg.generated_files.length > 0);
                  const showRating = Boolean(
                    msg.content &&
                      !msg.error &&
                      ((msg.rating || 0) > 0 || (globalTurn >= 10 && globalTurn % 10 === 0))
                  );
                  const thinkingSteps = splitThinkingSteps(msg.thinking);
                  const isThinkingNow = Boolean(msg.streaming && !msg.thinkingDone && msg.thinking.length > 0);
                  const isWaitingFirstToken = Boolean(msg.streaming && !msg.content && !msg.thinking);

                  return (
                  <article key={msg.id} className={`msg-row msg-row--${msg.role}`}>
                    {isUser ? (
                      <div className="user-turn-stack">
                        {msg.documents && msg.documents.length > 0 ? (
                          <div className="user-msg-files">
                            {msg.documents.map(doc => (
                              <button
                                key={doc.id}
                                type="button"
                                className="user-msg-file-card"
                                title="Click to preview extracted content"
                                onClick={() => handleOpenPreview(doc)}
                              >
                                <span className="file-ext-badge">
                                  {doc.extension.replace(/^\./, '').toUpperCase() || 'FILE'}
                                </span>
                                <div className="user-msg-file-meta">
                                  <strong>{doc.filename}</strong>
                                  <span>
                                    {doc.summary_label} · {formatBytes(doc.size_bytes)}
                                  </span>
                                </div>
                              </button>
                            ))}
                          </div>
                        ) : null}
                        {msg.content ? (
                          <div className="user-bubble">
                            {/[`*_#[\]>|]/.test(msg.content) ? (
                              <Suspense fallback={<div className="md-body">{msg.content}</div>}>
                                <MarkdownView content={msg.content} />
                              </Suspense>
                            ) : (
                              <div className="md-body" style={{ whiteSpace: 'pre-wrap' }}>
                                {msg.content}
                              </div>
                            )}
                          </div>
                        ) : null}
                      </div>
                    ) : (
                      <div className="assistant-turn">
                        <div className="assistant-avatar">
                          {msg.streaming ? (
                            <SignalOrb
                              state={msg.content ? 'speaking' : 'thinking'}
                              size={28}
                              color="#2852f5"
                              highlight="#7ec9ff"
                              paused={false}
                              followPointer={false}
                            />
                          ) : (
                            <span className="orb-static" aria-hidden="true" />
                          )}
                        </div>

                        <div className="assistant-body">
                          {/* Compact transparent Claude-style Thinking loader */}
                          {isWaitingFirstToken ? (
                            <div className="loader-slot">
                              <LatticeLoader
                                status="working"
                                label="Thinking"
                                doneLabel="Thought for"
                                errorLabel="Failed after"
                                pattern="orbit"
                                grid={3}
                                shape="round"
                                color="#a1a1aa"
                                glow={false}
                                cellSize={4}
                                gap={1.5}
                                fontSize={13}
                                showTimer
                              />
                            </div>
                          ) : null}

                          {/* Transparent Claude-style ThoughtLine for reasoning trace */}
                          {msg.thinking ? (
                            <div className="thought-slot">
                              <ThoughtLine
                                label="Thinking…"
                                doneLabel="Thought for"
                                glyph="sparkle"
                                color="#a1a1aa"
                                glyphColor="#a1a1aa"
                                fontSize={13}
                                working={isThinkingNow}
                                elapsed={!msg.streaming ? msg.metrics?.elapsed_sec : undefined}
                                steps={thinkingSteps}
                                collapsible
                                collapseOnSettle
                                showTimer
                              />
                            </div>
                          ) : null}

                          {/* Subtle Skill & Tool Execution Badges */}
                          {(msg.tools_used && msg.tools_used.length > 0) ||
                          (msg.skills_used && msg.skills_used.length > 0) ? (
                            <div className="tool-trace-row">
                              {(msg.skills_used || []).map(sk => (
                                <span key={sk.id} className="tool-trace-pill tool-trace-pill--skill">
                                  {sk.name}
                                </span>
                              ))}
                              {(msg.tools_used || []).map((t, i) => (
                                <span key={`${t.tool}-${i}`} className="tool-trace-pill">
                                  {t.tool.replace('_', ' ')}
                                  {t.count != null ? ` (${t.count})` : ''}
                                </span>
                              ))}
                            </div>
                          ) : null}

                          {/* Streamed Markdown Response */}
                          {msg.content ? (
                            <Suspense fallback={<div className="md-body">{msg.content}</div>}>
                              <MarkdownView content={msg.content} />
                            </Suspense>
                          ) : null}

                          {/* Generated Inline Images & Interactive Previewable Artifact Cards */}
                          {msg.generated_files && msg.generated_files.length > 0 ? (
                            <div className="generated-files-list">
                              {msg.generated_files.map(gf => {
                                const isImg = ['png', 'jpg', 'jpeg', 'webp'].includes(gf.format.toLowerCase());
                                const isActiveArt = activePreview?.id === gf.id;
                                if (isImg) {
                                  return (
                                    <div key={gf.id} className="generated-image-card">
                                      <AuthImage file={gf} onClick={() => openGeneratedArtifactPreview(gf)} />
                                      <div className="generated-image-bar">
                                        <span>
                                          {gf.filename} · {formatBytes(gf.size_bytes)}
                                        </span>
                                        <div className="artifact-card-btns">
                                          <button
                                            type="button"
                                            className="generated-file-dl"
                                            onClick={() => openGeneratedArtifactPreview(gf)}
                                          >
                                            <span>Preview</span>
                                          </button>
                                          <button
                                            type="button"
                                            className="generated-file-dl"
                                            onClick={() => handleDownloadGenerated(gf)}
                                          >
                                            <HugeiconsIcon icon={Download01Icon} size={14} strokeWidth={2} />
                                            <span>Download</span>
                                          </button>
                                        </div>
                                      </div>
                                    </div>
                                  );
                                }
                                return (
                                  <div
                                    key={gf.id}
                                    className={`generated-file-card${isActiveArt ? ' generated-file-card--active' : ''}`}
                                  >
                                    <button
                                      type="button"
                                      className="generated-file-main"
                                      onClick={() => openGeneratedArtifactPreview(gf)}
                                      title="Click to preview artifact"
                                    >
                                      <span className="file-ext-badge">{gf.format.toUpperCase()}</span>
                                      <div className="generated-file-info">
                                        <strong>
                                          {gf.filename}
                                          {gf.version && gf.version > 1 ? ` · v${gf.version}` : ''}
                                        </strong>
                                        <span>
                                          {formatBytes(gf.size_bytes)}
                                          {gf.validation?.valid ? ' · Verified' : ''}
                                          {' · Click to preview'}
                                        </span>
                                      </div>
                                    </button>
                                    <div className="artifact-card-btns">
                                      <button
                                        type="button"
                                        className="generated-file-preview-btn"
                                        onClick={() => openGeneratedArtifactPreview(gf)}
                                      >
                                        Preview
                                      </button>
                                      <button
                                        type="button"
                                        className="generated-file-dl"
                                        onClick={() => handleDownloadGenerated(gf)}
                                      >
                                        <HugeiconsIcon icon={Download01Icon} size={15} strokeWidth={2} />
                                        <span>Download</span>
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          ) : null}

                          {/* Error Banner */}
                          {msg.error ? (
                            <div className="error-card">
                              <LatticeLoader
                                status="error"
                                errorLabel="Request failed"
                                pattern="orbit"
                                grid={3}
                                fontSize={13}
                                cellSize={5}
                                showTimer={false}
                              />
                              <p>
                                {/colab|cloudflare|tunnel|127\.0\.0\.1|ollama|lhr\.life|trycloudflare/i.test(msg.error)
                                  ? 'Unable to reach FROM right now. Please try again in a moment.'
                                  : msg.error}
                              </p>
                              <button
                                type="button"
                                className="btn-secondary"
                                disabled={busy}
                                onClick={() => runStream({ rawText: '', regenerate: true })}
                              >
                                Try again
                              </button>
                            </div>
                          ) : null}

                          {/* Action Bar + Metrics + React Bits PeekRating */}
                          {!msg.streaming && (msg.content || msg.error) ? (
                            <div className="assistant-footer">
                              <div className="assistant-actions">
                                {msg.content ? (
                                  <button
                                    type="button"
                                    className="msg-action-btn"
                                    onClick={async () => {
                                      await navigator.clipboard.writeText(msg.content);
                                      setCopiedMsgId(msg.id);
                                      setTimeout(() => setCopiedMsgId(null), 1500);
                                    }}
                                  >
                                    <HugeiconsIcon
                                      icon={copiedMsgId === msg.id ? Tick02Icon : Copy01Icon}
                                      size={14}
                                      strokeWidth={2}
                                    />
                                    <span>{copiedMsgId === msg.id ? 'Copied' : 'Copy'}</span>
                                  </button>
                                ) : null}

                                {isLast ? (
                                  <button
                                    type="button"
                                    className="msg-action-btn"
                                    disabled={busy}
                                    onClick={() => runStream({ rawText: '', regenerate: true })}
                                  >
                                    <HugeiconsIcon icon={RefreshIcon} size={14} strokeWidth={2} />
                                    <span>Regenerate</span>
                                  </button>
                                ) : null}

                                {msg.content && hasFileOutput ? (
                                  <div className="export-dropdown-wrap">
                                    <button
                                      type="button"
                                      className="msg-action-btn msg-action-btn--download"
                                      disabled={exportingMsgId === msg.id}
                                      onClick={() =>
                                        setExportMenuMsgId(curr => (curr === msg.id ? null : msg.id))
                                      }
                                    >
                                      <HugeiconsIcon icon={Download01Icon} size={14} strokeWidth={2} />
                                      <span>{exportingMsgId === msg.id ? 'Creating…' : 'Download ▾'}</span>
                                    </button>
                                    {exportMenuMsgId === msg.id ? (
                                      <div className="export-dropdown-menu">
                                        {EXPORT_FORMATS.map(f => (
                                          <button
                                            key={f.key}
                                            type="button"
                                            className="export-dropdown-item"
                                            onClick={() => handleExportMessageAsDoc(msg, f.key)}
                                          >
                                            {f.label}
                                          </button>
                                        ))}
                                      </div>
                                    ) : null}
                                  </div>
                                ) : null}

                                {msg.metrics?.elapsed_sec ? (
                                  <span className="metrics-pill">
                                    {msg.metrics.tokens_per_sec ? `${msg.metrics.tokens_per_sec} tok/s · ` : ''}
                                    {msg.metrics.eval_count ? `${msg.metrics.eval_count} tok · ` : ''}
                                    {msg.metrics.elapsed_sec}s
                                  </span>
                                ) : null}
                              </div>

                              {showRating ? (
                                <div className="rating-slot" title="Rate this FROM response">
                                  <PeekRating
                                    value={msg.rating || 0}
                                    count={5}
                                    shape="star"
                                    labels={['Buggy', 'Needs fix', 'Good', 'Solid', 'Ship it']}
                                    activeColor="#ffb627"
                                    idleColor="#3f3f46"
                                    tipColor="#1d1e24"
                                    tipTextColor="#f4f4f5"
                                    size={17}
                                    lift={5}
                                    magnify={1.18}
                                    showTip
                                    allowClear
                                    onChange={val => handleRateMessage(msg.id, val)}
                                  />
                                </div>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      </div>
                    )}
                  </article>
                );
              });
              })()}
              <div ref={messagesEndRef} />
            </div>
          )}
        </section>

        {/* Bottom Composer Dock: Staged Pending Files + PromptBar */}
        <footer className="composer-dock">
          <div className="composer-inner">
            {uploadingState || pendingDocs.length > 0 ? (
              <div className="uploaded-tray">
                {uploadingState ? (
                  <div className="upload-progress-bar">
                    <div className="upload-progress-meta">
                      <span>
                        {uploadingState.progress < 95
                          ? `Uploading ${uploadingState.count} file${uploadingState.count === 1 ? '' : 's'}…`
                          : 'Extracting document content…'}
                      </span>
                      <span>{uploadingState.progress}%</span>
                    </div>
                    <div className="upload-progress-track">
                      <div
                        className="upload-progress-fill"
                        style={{ width: `${uploadingState.progress}%` }}
                      />
                    </div>
                  </div>
                ) : null}

                {pendingDocs.length > 0 ? (
                  <div className="uploaded-chips">
                    {pendingDocs.map(doc => (
                      <div key={doc.id} className="uploaded-chip">
                        <button
                          type="button"
                          className="uploaded-chip-main"
                          title="Preview extracted content"
                          onClick={() => handleOpenPreview(doc)}
                        >
                          <span className="file-ext-badge">
                            {doc.extension.replace(/^\./, '').toUpperCase() || 'FILE'}
                          </span>
                          <span className="uploaded-chip-name">{doc.filename}</span>
                          <span className="uploaded-chip-meta">
                            {doc.summary_label} · {formatBytes(doc.size_bytes)}
                          </span>
                        </button>
                        <button
                          type="button"
                          className="uploaded-chip-remove"
                          aria-label={`Remove ${doc.filename}`}
                          onClick={() => handleRemoveDocument(doc.id)}
                        >
                          <HugeiconsIcon icon={Cancel01Icon} size={12} strokeWidth={2.2} />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            <PromptBar
              placeholder="Message FROM…"
              sources={promptBarSources}
              commands={PROMPT_COMMANDS}
              models={promptBarModels}
              defaultModel={selectedModel}
              onModelSelect={handleModelSelect}
              efforts={EFFORT_LEVELS}
              defaultEffort={effort}
              onEffortChange={next => setEffort(next)}
              busy={busy}
              hasExternalAttachments={pendingDocs.length > 0}
              onSend={handlePromptSend}
              onStop={() => abortRef.current?.abort()}
              onAttach={handleAttachFiles}
              onDictate={handleDictate}
              background="#111114"
              color="#fafafa"
              menuBackground="#141418"
              sparkColor="#8b5cf6"
              sparkBoost={1}
              width={760}
              radius={22}
              maxRows={6}
            />
          </div>
        </footer>
      </main>

      {/* Side-by-Side Universal Document & Artifact Preview Panel */}
      {activePreview ? (
        <Suspense fallback={<aside className="artifact-panel"><div className="viewer-state">Opening preview…</div></aside>}>
          <ArtifactPanel
            target={activePreview}
            busy={busy}
            onClose={() => setActivePreview(null)}
            onConvert={handleConvertArtifact}
            onRequestEdit={(item, instruction) => {
              runStream({
                rawText: `Edit the existing ${item.format.toUpperCase()} artifact "${item.filename}" (preserve original version and untouched sections): ${instruction}`,
              });
            }}
          />
        </Suspense>
      ) : null}

      {/* Lazy-loaded Settings Modal (only fetched when owner opens with Ctrl+Shift+,) */}
      {settingsOpen ? (
        <Suspense fallback={null}>
          <SettingsModal
            open={settingsOpen}
            initialTab={settingsTab}
            settings={settings}
            liveModels={availableModels}
            connected={connected}
            activeConversationId={activeConv?.id ?? null}
            activeSummary={activeConv?.summary || ''}
            onClose={() => {
              setSettingsOpen(false);
              setSettingsTab('connection');
            }}
            onSaved={(next, models) => {
              setSettings(next);
              setSelectedModel(next.default_model);
              if (models && models.length) setAvailableModels(models);
              refreshModels();
              showToast('Settings saved');
            }}
            onClearedAll={() => {
              convCacheRef.current.clear();
              setConversations([]);
              setActiveConv(null);
              showToast('All chat history cleared');
            }}
            onMemoriesChanged={items => setMemories(items)}
            onConversationCompacted={(summary, untilRowid) => {
              setActiveConv(prev =>
                prev ? { ...prev, summary, summarized_until_rowid: untilRowid } : prev
              );
            }}
            onCloudConfigSaved={nextCloud => {
              retryAttemptsRef.current = 0;
              openedColabForOutageRef.current = false;
              setCloudConfig(nextCloud);
            }}
          />
        </Suspense>
      ) : null}

      {/* Document Preview Modal */}
      {previewDoc ? (
        <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && setPreviewDoc(null)}>
          <div className="modal-card modal-card--wide" role="dialog" aria-modal="true" aria-label="File Preview">
            <div className="modal-header">
              <div>
                <h2>{previewDoc.filename}</h2>
                <p>
                  {previewDoc.summary_label} · {formatBytes(previewDoc.size_bytes)} · ~
                  {previewDoc.total_tokens.toLocaleString()} tokens
                </p>
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setPreviewDoc(null)}
                aria-label="Close preview"
              >
                <HugeiconsIcon icon={Cancel01Icon} size={18} strokeWidth={2} />
              </button>
            </div>
            <div className="modal-body">
              {previewDoc.warnings?.length ? (
                <div className="guide-note">{previewDoc.warnings.join(' ')}</div>
              ) : null}
              {previewDoc.chunks && previewDoc.chunks.length > 0 ? (
                <div className="preview-chunks">
                  {previewDoc.chunks.slice(0, 20).map(ch => (
                    <div key={ch.chunk_index} className="preview-chunk">
                      <div className="preview-chunk-loc">{ch.location}</div>
                      <pre className="preview-chunk-body">{ch.content}</pre>
                    </div>
                  ))}
                  {previewDoc.chunks.length > 20 ? (
                    <div className="conv-empty">
                      Showing first 20 of {previewDoc.chunks.length} extracted sections (all searchable by FROM).
                    </div>
                  ) : null}
                </div>
              ) : (
                <pre className="preview-chunk-body">{previewDoc.preview_text || 'No text preview available.'}</pre>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {/* Passkey Unlock Modal for Locked Private Models */}
      {unlockModalOpen ? (
        <div
          className="modal-backdrop"
          onMouseDown={e => e.target === e.currentTarget && setUnlockModalOpen(false)}
        >
          <div className="modal-card" style={{ maxWidth: 380 }} role="dialog" aria-modal="true" aria-label="Unlock Model">
            <div className="modal-header">
              <div>
                <h2>Unlock Model</h2>
                <p>
                  Enter access key to use{' '}
                  <strong>{pendingLockedModel ? formatShortModelName(pendingLockedModel, openRouterModels) : 'this model'}</strong>
                </p>
              </div>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setUnlockModalOpen(false)}
                aria-label="Close"
              >
                <HugeiconsIcon icon={Cancel01Icon} size={18} strokeWidth={2} />
              </button>
            </div>
            <form className="modal-body" onSubmit={handleUnlockSubmit}>
              <input
                type="password"
                inputMode="numeric"
                autoFocus
                placeholder="Enter access key…"
                value={unlockInput}
                onChange={e => {
                  setUnlockInput(e.target.value);
                  setUnlockError('');
                }}
                style={{
                  width: '100%',
                  padding: '11px 14px',
                  borderRadius: 12,
                  border: '1px solid rgba(255,255,255,0.14)',
                  background: '#0b0b0e',
                  color: '#fafafa',
                  fontSize: 15,
                  outline: 'none',
                  boxSizing: 'border-box',
                }}
              />
              {unlockError ? (
                <p style={{ color: '#f87171', fontSize: 13, margin: '8px 0 0' }}>{unlockError}</p>
              ) : null}
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 16 }}>
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => setUnlockModalOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn-primary"
                  disabled={unlockBusy || !unlockInput.trim()}
                >
                  {unlockBusy ? 'Verifying…' : 'Unlock'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : null}

      {toast ? <div className="toast">{toast}</div> : null}
    </div>
  );
}
