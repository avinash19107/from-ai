import { useEffect, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Cancel01Icon,
  Copy01Icon,
  Delete02Icon,
  Download01Icon,
  PlusSignIcon,
  Tick02Icon,
} from '@hugeicons/core-free-icons';
import LatticeLoader, { type LatticeStatus } from './reactbits/LatticeLoader';
import HoldButton from './reactbits/HoldButton';
import SpringCheck from './reactbits/SpringCheck';
import { api } from '../api';
import {
  fetchGitHubEndpoint,
  loadCloudSyncConfig,
  probeBackendHealth,
  saveCloudSyncConfig,
  type CloudSyncConfig,
} from '../colabMonitor';
import type { AppSettings, ConnectionTestResult, EvalRunRecord, MemoryItem, SavedModel } from '../types';

export const COLAB_TUNNEL_SNIPPET = `# Run this cell in your Google Colab notebook (after starting Ollama & pulling qwen3.5:9b-q4_K_M)
!curl -fsSL -o /tmp/cloudflared https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64
!chmod +x /tmp/cloudflared

import re, subprocess, time

tunnel = subprocess.Popen(
    [
        "/tmp/cloudflared", "tunnel",
        "--url", "http://127.0.0.1:11434",
        "--http-host-header=localhost:11434",
    ],
    stdout=subprocess.PIPE,
    stderr=subprocess.STDOUT,
    text=True,
)

url = None
for _ in range(90):
    line = tunnel.stdout.readline()
    if not line:
        time.sleep(0.25)
        continue
    m = re.search(r"https://[a-zA-Z0-9-]+\\.trycloudflare\\.com", line)
    if m:
        url = m.group(0)
        break

print("\\n✅ Paste this URL into FROM → Settings:")
print(url or "Tunnel did not print a URL — check Colab cell output.")`;

const SUGGESTED_T4_MODELS: SavedModel[] = [
  { name: 'qwen2.5-coder:7b', tag: 'Coder · T4' },
  { name: 'deepseek-r1:8b', tag: 'Reasoning · T4' },
  { name: 'llama3.1:8b', tag: 'General · T4' },
  { name: 'gemma3:12b-it-q4_K_M', tag: 'Google · T4' },
];

export function parseSavedModels(raw?: string): SavedModel[] {
  if (!raw) {
    return [
      { name: 'qwen3.5:9b-q4_K_M', tag: 'Primary · T4' },
      { name: 'qwen3:8b', tag: 'Tested' },
    ];
  }
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .filter(item => item && typeof item.name === 'string' && item.name.trim())
        .map(item => ({ name: item.name.trim(), tag: String(item.tag || 'Custom').trim() }));
    }
  } catch {
    /* ignore */
  }
  return [{ name: 'qwen3.5:9b-q4_K_M', tag: 'Primary · T4' }];
}

interface SettingsModalProps {
  open: boolean;
  initialTab?: 'connection' | 'memory' | 'lab' | 'models' | 'colab';
  settings: AppSettings;
  liveModels: string[];
  connected: boolean;
  activeConversationId?: string | null;
  activeSummary?: string;
  onClose: () => void;
  onSaved: (next: AppSettings, models?: string[]) => void;
  onClearedAll: () => void;
  onMemoriesChanged?: (items: MemoryItem[]) => void;
  onConversationCompacted?: (summary: string, summarizedUntilRowid: number) => void;
  onCloudConfigSaved?: (cfg: CloudSyncConfig) => void;
}

export function SettingsModal({
  open,
  initialTab = 'connection',
  settings,
  liveModels,
  connected,
  activeConversationId,
  activeSummary,
  onClose,
  onSaved,
  onClearedAll,
  onMemoriesChanged,
  onConversationCompacted,
  onCloudConfigSaved,
}: SettingsModalProps) {
  const [tab, setTab] = useState<'connection' | 'memory' | 'lab' | 'models' | 'colab'>(initialTab);
  const [cloudCfg, setCloudCfg] = useState<CloudSyncConfig>(() => loadCloudSyncConfig());
  const [syncingGithub, setSyncingGithub] = useState(false);
  const [syncMsg, setSyncMsg] = useState('');
  const [memoryEnabled, setMemoryEnabled] = useState(settings.memory_enabled !== 'false');
  const [autoCompactEnabled, setAutoCompactEnabled] = useState(settings.auto_compact_enabled !== 'false');
  const [webSearchEnabled, setWebSearchEnabled] = useState(settings.web_search_enabled === 'true');
  const [selfCritiqueEnabled, setSelfCritiqueEnabled] = useState(settings.self_critique_enabled === 'true');
  const [smartRoutingEnabled, setSmartRoutingEnabled] = useState(settings.smart_routing_enabled === 'true');
  const [fastModel, setFastModel] = useState(settings.fast_model || '');
  const [embedModel, setEmbedModel] = useState(settings.embed_model || 'nomic-embed-text');
  const [evalRuns, setEvalRuns] = useState<EvalRunRecord[]>([]);
  const [evalTargetModel, setEvalTargetModel] = useState(settings.default_model);
  const [evalRunning, setEvalRunning] = useState(false);
  const [evalError, setEvalError] = useState('');
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [newMemoryText, setNewMemoryText] = useState('');
  const [newMemoryCategory, setNewMemoryCategory] = useState('project');
  const [compactingNow, setCompactingNow] = useState(false);
  const [compactFeedback, setCompactFeedback] = useState('');
  const [copiedTunnel, setCopiedTunnel] = useState(false);
  const [checks, setChecks] = useState<Record<string, boolean>>(() => {
    try {
      const saved = localStorage.getItem('from-milestones');
      if (saved) return JSON.parse(saved) as Record<string, boolean>;
    } catch {
      /* ignore */
    }
    return Object.fromEntries(DEFAULT_MILESTONES.map(m => [m.id, m.done]));
  });
  const [url, setUrl] = useState(settings.ollama_url);
  const [model, setModel] = useState(settings.default_model);
  const [savedModels, setSavedModels] = useState<SavedModel[]>(() => parseSavedModels(settings.saved_models));
  const [newModelName, setNewModelName] = useState('');
  const [newModelTag, setNewModelTag] = useState('');
  const [temperature, setTemperature] = useState(settings.temperature);
  const [numCtx, setNumCtx] = useState(settings.num_ctx);
  const [thinkMode, setThinkMode] = useState<AppSettings['think_mode']>(settings.think_mode);

  const [testStatus, setTestStatus] = useState<LatticeStatus | null>(null);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);
  const [pullingModel, setPullingModel] = useState<string | null>(null);
  const [pullStatusText, setPullStatusText] = useState<string>('');
  const [pullError, setPullError] = useState<string>('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTab(initialTab);
    setUrl(settings.ollama_url);
    setModel(settings.default_model);
    setSavedModels(parseSavedModels(settings.saved_models));
    setTemperature(settings.temperature);
    setNumCtx(settings.num_ctx);
    setThinkMode(settings.think_mode);
    setMemoryEnabled(settings.memory_enabled !== 'false');
    setAutoCompactEnabled(settings.auto_compact_enabled !== 'false');
    setWebSearchEnabled(settings.web_search_enabled === 'true');
    setSelfCritiqueEnabled(settings.self_critique_enabled === 'true');
    setSmartRoutingEnabled(settings.smart_routing_enabled === 'true');
    setFastModel(settings.fast_model || '');
    setEmbedModel(settings.embed_model || 'nomic-embed-text');
    setEvalTargetModel(settings.default_model);
    setEvalError('');
    setCloudCfg(loadCloudSyncConfig());
    setSyncMsg('');
    setCompactFeedback('');
    setTestStatus(null);
    setTestResult(null);
    setPullError('');
    api.listMemories().then(res => setMemories(res.memories)).catch(() => {});
    api.listEvals().then(res => setEvalRuns(res.runs)).catch(() => {});
  }, [open, initialTab, settings]);

  if (!open) return null;

  const addModelEntry = (nameRaw: string, tagRaw: string) => {
    const cleanName = nameRaw.trim();
    if (!cleanName) return;
    if (savedModels.some(m => m.name.toLowerCase() === cleanName.toLowerCase())) return;
    setSavedModels(prev => [...prev, { name: cleanName, tag: tagRaw.trim() || 'Custom' }]);
    setNewModelName('');
    setNewModelTag('');
  };

  const removeModelEntry = (name: string) => {
    setSavedModels(prev => prev.filter(m => m.name !== name));
  };

  const handlePullOnColab = async (targetName: string) => {
    if (pullingModel) return;
    setPullingModel(targetName);
    setPullStatusText('Starting download on Colab…');
    setPullError('');
    try {
      await api.pullModel(targetName, info => {
        if (info.total > 0) {
          const pct = Math.min(100, Math.round((info.completed / info.total) * 100));
          setPullStatusText(`${info.status || 'Downloading'} (${pct}%)`);
        } else {
          setPullStatusText(info.status || 'Pulling…');
        }
      });
      setPullStatusText(`Installed ${targetName} on Colab!`);
      const res = await api.testConnection(url);
      if (res.ok) {
        onSaved(settings, res.models.map(m => m.name).filter(Boolean));
      }
    } catch (err) {
      setPullError(err instanceof Error ? err.message : String(err));
    } finally {
      setPullingModel(null);
    }
  };

  const runTest = async () => {
    setTestStatus('working');
    setTestResult(null);
    try {
      const res = await api.testConnection(url);
      setTestResult(res);
      setTestStatus(res.ok ? 'done' : 'error');
      if (res.ok && res.models.length > 0 && !res.models.some(m => m.name === model)) {
        setModel(res.models[0].name);
      }
    } catch (err) {
      setTestResult({
        ok: false,
        ollama_url: url,
        error: err instanceof Error ? err.message : String(err),
        models: [],
      });
      setTestStatus('error');
    }
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const savedCloud = saveCloudSyncConfig(cloudCfg);
      onCloudConfigSaved?.(savedCloud);
      // Ensure default model is present in savedModels
      const finalModels = savedModels.some(m => m.name === model.trim())
        ? savedModels
        : [{ name: model.trim() || 'qwen3.5:9b-q4_K_M', tag: 'Default' }, ...savedModels];
      try {
        const res = await api.updateSettings({
          ollama_url: url,
          default_model: model.trim() || 'qwen3.5:9b-q4_K_M',
          saved_models: finalModels,
          temperature: parseFloat(temperature) || 0.6,
          num_ctx: parseInt(numCtx, 10) || 32768,
          think_mode: thinkMode,
          memory_enabled: memoryEnabled,
          auto_compact_enabled: autoCompactEnabled,
          web_search_enabled: webSearchEnabled,
          self_critique_enabled: selfCritiqueEnabled,
          smart_routing_enabled: smartRoutingEnabled,
          fast_model: fastModel.trim(),
          embed_model: embedModel.trim() || 'nomic-embed-text',
        });
        const fetchedModels = testResult?.ok
          ? testResult.models.map(m => m.name).filter(Boolean)
          : undefined;
        onSaved(res.settings, fetchedModels);
      } catch {
        // Even if backend is offline on Vercel right now, cloud config is saved locally
      }
      onClose();
    } finally {
      setSaving(false);
    }
  };

  const liveSet = new Set(connected ? liveModels : []);

  return (
    <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="modal-card modal-card--wide" role="dialog" aria-modal="true" aria-label="Colab & Model Settings">
        <div className="modal-header">
          <div>
            <h2>Colab &amp; Model Settings</h2>
            <p>Manage your Google Colab bridge, tuning parameters, and Ollama model lineup.</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close settings">
            <HugeiconsIcon icon={Cancel01Icon} size={18} strokeWidth={2} />
          </button>
        </div>

        <div className="modal-tabs">
          <button
            type="button"
            className={`tab-btn${tab === 'connection' ? ' tab-btn--active' : ''}`}
            onClick={() => setTab('connection')}
          >
            Connection &amp; Tuning
          </button>
          <button
            type="button"
            className={`tab-btn${tab === 'memory' ? ' tab-btn--active' : ''}`}
            onClick={() => setTab('memory')}
          >
            Memory ({memories.length})
          </button>
          <button
            type="button"
            className={`tab-btn${tab === 'lab' ? ' tab-btn--active' : ''}`}
            onClick={() => setTab('lab')}
          >
            Lab &amp; Evals
          </button>
          <button
            type="button"
            className={`tab-btn${tab === 'models' ? ' tab-btn--active' : ''}`}
            onClick={() => setTab('models')}
          >
            Models ({savedModels.length})
          </button>
          <button
            type="button"
            className={`tab-btn${tab === 'colab' ? ' tab-btn--active' : ''}`}
            onClick={() => setTab('colab')}
          >
            Colab Setup &amp; Checklist
          </button>
        </div>

        <div className="modal-body">
          {tab === 'connection' ? (
            <>
              <div className="compact-box">
                <div className="compact-box-head">
                  <div>
                    <strong>GitHub + Colab Auto-Sync &amp; Recovery</strong>
                    <p>
                      Automatically pulls the latest Colab tunnel URL from <code>colab_endpoint.json</code> in your
                      GitHub repo and reconnects with zero copy-pasting.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary"
                    disabled={syncingGithub || !cloudCfg.githubRepo.trim()}
                    onClick={async () => {
                      setSyncingGithub(true);
                      setSyncMsg('Checking GitHub colab_endpoint.json…');
                      try {
                        const ep = await fetchGitHubEndpoint(cloudCfg.githubRepo, cloudCfg.githubBranch);
                        if (!ep?.backend_url) {
                          setSyncMsg('No active URL found in colab_endpoint.json yet.');
                        } else {
                          const health = await probeBackendHealth(ep.backend_url);
                          if (health.ok) {
                            const updated = saveCloudSyncConfig({ ...cloudCfg, manualBackendUrl: ep.backend_url });
                            setCloudCfg(updated);
                            onCloudConfigSaved?.(updated);
                            setSyncMsg(`Verified ${ep.backend_url} (${health.latency_ms ?? 0}ms, model ready)`);
                          } else {
                            setSyncMsg(`Found ${ep.backend_url}, but Colab is offline or model loading (${health.error || 'not ready'}).`);
                          }
                        }
                      } finally {
                        setSyncingGithub(false);
                      }
                    }}
                  >
                    {syncingGithub ? 'Syncing…' : 'Sync Now'}
                  </button>
                </div>

                <div className="field-grid">
                  <label className="field-group">
                    <span>GitHub Repository (owner/repo)</span>
                    <input
                      type="text"
                      className="text-input"
                      value={cloudCfg.githubRepo}
                      onChange={e => setCloudCfg(prev => ({ ...prev, githubRepo: e.target.value }))}
                      placeholder="username/from-ai"
                    />
                  </label>
                  <label className="field-group">
                    <span>Branch</span>
                    <input
                      type="text"
                      className="text-input"
                      value={cloudCfg.githubBranch}
                      onChange={e => setCloudCfg(prev => ({ ...prev, githubBranch: e.target.value }))}
                      placeholder="main"
                    />
                  </label>
                </div>

                <label className="field-group">
                  <span>Google Colab Notebook URL (for 1-click / auto recovery when Colab shuts down)</span>
                  <input
                    type="url"
                    className="text-input"
                    value={cloudCfg.colabNotebookUrl}
                    onChange={e => setCloudCfg(prev => ({ ...prev, colabNotebookUrl: e.target.value }))}
                    placeholder="https://colab.research.google.com/github/username/from-ai/blob/main/colab/from_colab_server.ipynb"
                  />
                </label>

                <SpringCheck
                  label="Automatically open Colab notebook tab when runtime shuts down"
                  checked={cloudCfg.autoOpenColab}
                  onChange={val => setCloudCfg(prev => ({ ...prev, autoOpenColab: val }))}
                  color="#f4f4f5"
                  fillColor="#688dff"
                  checkColor="#090a0d"
                  boxSize={18}
                  boxRadius={6}
                  fontSize={12.5}
                  strike="none"
                />
                {syncMsg ? <div className="compact-feedback">{syncMsg}</div> : null}
              </div>

              <label className="field-group">
                <span>Ollama URL (inside Colab: http://127.0.0.1:11434 · or direct tunnel URL)</span>
                <div className="field-row">
                  <input
                    type="url"
                    value={url}
                    onChange={e => setUrl(e.target.value)}
                    placeholder="https://example-words.trycloudflare.com"
                    className="text-input"
                  />
                  <button type="button" className="btn-secondary" onClick={runTest}>
                    Test
                  </button>
                </div>
              </label>

              {testStatus ? (
                <div className={`test-banner test-banner--${testStatus}`}>
                  <LatticeLoader
                    status={testStatus}
                    label="Connecting to Colab"
                    doneLabel={`Connected (${testResult?.latency_ms ?? 0}ms)`}
                    errorLabel="Connection failed"
                    pattern="orbit"
                    grid={3}
                    cellSize={5}
                    gap={2}
                    fontSize={13}
                    glow
                    showTimer={testStatus === 'working'}
                  />
                  {testResult?.ok ? (
                    <div className="test-models">
                      Found {testResult.models.length} model{testResult.models.length === 1 ? '' : 's'}:{' '}
                      {testResult.models.map(m => m.name).join(', ') || 'none pulled yet'}
                    </div>
                  ) : testResult?.error ? (
                    <div className="test-error">{testResult.error}</div>
                  ) : null}
                </div>
              ) : null}

              <div className="field-grid">
                <label className="field-group">
                  <span>Default Model</span>
                  <input
                    type="text"
                    value={model}
                    onChange={e => setModel(e.target.value)}
                    placeholder="qwen3.5:9b-q4_K_M"
                    className="text-input"
                  />
                </label>

                <label className="field-group">
                  <span>Default Thinking Mode</span>
                  <select
                    value={thinkMode}
                    onChange={e => setThinkMode(e.target.value as AppSettings['think_mode'])}
                    className="text-input"
                  >
                    <option value="auto">Auto (driven by Effort slider)</option>
                    <option value="on">Always On (reasoning trace)</option>
                    <option value="off">Always Off (fastest on T4)</option>
                  </select>
                </label>

                <label className="field-group">
                  <span>Temperature ({temperature})</span>
                  <input
                    type="range"
                    min="0"
                    max="1.4"
                    step="0.05"
                    value={temperature}
                    onChange={e => setTemperature(e.target.value)}
                  />
                </label>

                <label className="field-group">
                  <span>Context Window (num_ctx)</span>
                  <select
                    value={numCtx}
                    onChange={e => setNumCtx(e.target.value)}
                    className="text-input"
                  >
                    <option value="8192">8,192 tokens (compact)</option>
                    <option value="16384">16,384 tokens (balanced)</option>
                    <option value="32768">32,768 tokens (recommended · T4)</option>
                    <option value="65536">65,536 tokens (large · needs q8_0 KV)</option>
                    <option value="131072">131,072 tokens (max Qwen 3.5)</option>
                  </select>
                </label>
              </div>

              <div className="danger-zone">
                <div>
                  <strong>Clear Local Chat History</strong>
                  <p>Permanently removes all saved conversations from your local SQLite database.</p>
                </div>
                <HoldButton
                  size="sm"
                  holdTime={1500}
                  doneLabel="Cleared!"
                  backgroundColor="#231c1e"
                  fillColor="#dc3745"
                  textColor="#f4f4f5"
                  radius={11}
                  icon={<HugeiconsIcon icon={Delete02Icon} size={15} strokeWidth={1.9} />}
                  onHold={async () => {
                    await api.clearAllConversations();
                    onClearedAll();
                  }}
                >
                  Hold to clear all
                </HoldButton>
              </div>
            </>
          ) : tab === 'memory' ? (
            <>
              <div className="guide-note">
                <strong>Built-in Memory Engine:</strong> Automatically compacts old messages before a chat fills up,
                and remembers durable facts across brand-new chats in your local SQLite database. You can also type{' '}
                <code>/remember &lt;fact&gt;</code> or <code>/compact</code> in chat anytime.
              </div>

              <div className="checklist-stack">
                <div className="checklist-row">
                  <SpringCheck
                    label="Cross-Chat Memory — remember facts & preferences across new chats"
                    checked={memoryEnabled}
                    onChange={val => setMemoryEnabled(val)}
                    color="#f4f4f5"
                    fillColor="#688dff"
                    checkColor="#090a0d"
                    boxSize={20}
                    boxRadius={6}
                    fontSize={13.5}
                    strike="none"
                  />
                </div>
                <div className="checklist-row">
                  <SpringCheck
                    label="Auto-Compaction — summarize older turns automatically around 72% context"
                    checked={autoCompactEnabled}
                    onChange={val => setAutoCompactEnabled(val)}
                    color="#f4f4f5"
                    fillColor="#688dff"
                    checkColor="#090a0d"
                    boxSize={20}
                    boxRadius={6}
                    fontSize={13.5}
                    strike="none"
                  />
                </div>
              </div>

              {activeConversationId ? (
                <div className="compact-box">
                  <div className="compact-box-head">
                    <div>
                      <strong>Active Chat Context Summary</strong>
                      <p>
                        {activeSummary
                          ? 'Older turns are already compacted into a rolling summary.'
                          : 'Manually compress older messages in the current chat to free up context.'}
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={compactingNow}
                      onClick={async () => {
                        setCompactingNow(true);
                        setCompactFeedback('');
                        try {
                          const res = await api.compactConversation(activeConversationId);
                          if (res.compacted) {
                            onConversationCompacted?.(res.summary, res.summarized_until_rowid);
                            setCompactFeedback(`Compacted ${res.folded_count ?? 0} earlier messages.`);
                          } else {
                            setCompactFeedback(res.reason || 'Nothing to compact yet (need > 4 messages).');
                          }
                        } catch (err) {
                          setCompactFeedback(err instanceof Error ? err.message : String(err));
                        } finally {
                          setCompactingNow(false);
                        }
                      }}
                    >
                      {compactingNow ? 'Compacting…' : 'Compact Now'}
                    </button>
                  </div>
                  {compactFeedback ? <div className="compact-feedback">{compactFeedback}</div> : null}
                  {activeSummary ? <pre className="compact-summary-preview">{activeSummary}</pre> : null}
                </div>
              ) : null}

              <div className="add-model-form">
                <input
                  type="text"
                  className="text-input"
                  placeholder="Add a memory (e.g. Always validate IPs using Python ipaddress)"
                  value={newMemoryText}
                  onChange={e => setNewMemoryText(e.target.value)}
                  onKeyDown={async e => {
                    if (e.key === 'Enter' && newMemoryText.trim()) {
                      e.preventDefault();
                      try {
                        const res = await api.createMemory({
                          content: newMemoryText.trim(),
                          category: newMemoryCategory,
                        });
                        const next = [res.memory, ...memories];
                        setMemories(next);
                        onMemoriesChanged?.(next);
                        setNewMemoryText('');
                      } catch {
                        /* ignore */
                      }
                    }
                  }}
                />
                <select
                  className="text-input add-model-tag"
                  value={newMemoryCategory}
                  onChange={e => setNewMemoryCategory(e.target.value)}
                >
                  <option value="project">Project</option>
                  <option value="technical">Technical</option>
                  <option value="preference">Preference</option>
                  <option value="general">General</option>
                </select>
                <button
                  type="button"
                  className="btn-primary add-model-btn"
                  onClick={async () => {
                    if (!newMemoryText.trim()) return;
                    try {
                      const res = await api.createMemory({
                        content: newMemoryText.trim(),
                        category: newMemoryCategory,
                      });
                      const next = [res.memory, ...memories];
                      setMemories(next);
                      onMemoriesChanged?.(next);
                      setNewMemoryText('');
                    } catch {
                      /* ignore */
                    }
                  }}
                >
                  <HugeiconsIcon icon={PlusSignIcon} size={15} strokeWidth={2.2} />
                  <span>Save</span>
                </button>
              </div>

              <div className="model-list">
                {memories.length === 0 ? (
                  <div className="conv-empty">
                    No memories saved yet — FROM will learn key facts automatically as you chat, or add one above.
                  </div>
                ) : (
                  memories.map(mem => {
                    const isPinned = Boolean(mem.pinned);
                    return (
                      <div key={mem.id} className={`model-row${isPinned ? ' model-row--default' : ''}`}>
                        <div className="model-row-info">
                          <span className="memory-text">{mem.content}</span>
                          <div className="model-row-badges">
                            <span className="model-tag-pill">{mem.category}</span>
                            {isPinned ? <span className="model-default-pill">Pinned</span> : null}
                          </div>
                        </div>
                        <div className="model-row-actions">
                          <button
                            type="button"
                            className="msg-action-btn"
                            onClick={async () => {
                              const res = await api.updateMemory(mem.id, { pinned: !isPinned });
                              const next = memories.map(item => (item.id === mem.id ? res.memory : item));
                              setMemories(next);
                              onMemoriesChanged?.(next);
                            }}
                          >
                            {isPinned ? 'Unpin' : 'Pin'}
                          </button>
                          <button
                            type="button"
                            className="msg-action-btn"
                            aria-label="Delete memory"
                            onClick={async () => {
                              await api.deleteMemory(mem.id);
                              const next = memories.filter(item => item.id !== mem.id);
                              setMemories(next);
                              onMemoriesChanged?.(next);
                            }}
                          >
                            <HugeiconsIcon icon={Delete02Icon} size={13} strokeWidth={2} />
                          </button>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>

              {memories.length > 0 ? (
                <div className="danger-zone">
                  <div>
                    <strong>Clear Saved Memories</strong>
                    <p>Removes all persistent cross-chat memories.</p>
                  </div>
                  <HoldButton
                    size="sm"
                    holdTime={1400}
                    doneLabel="Cleared!"
                    backgroundColor="#231c1e"
                    fillColor="#dc3745"
                    textColor="#f4f4f5"
                    radius={11}
                    icon={<HugeiconsIcon icon={Delete02Icon} size={15} strokeWidth={1.9} />}
                    onHold={async () => {
                      await api.clearAllMemories();
                      setMemories([]);
                      onMemoriesChanged?.([]);
                    }}
                  >
                    Hold to clear
                  </HoldButton>
                </div>
              ) : null}
            </>
          ) : tab === 'lab' ? (
            <>
              <div className="guide-note">
                <strong>AI Engineering Techniques:</strong> Enable 2-pass self-critique, live web search, smart
                fast/deep routing, semantic vector RAG (<code>nomic-embed-text</code>), and run automated cybersecurity
                benchmarks against any Ollama model.
              </div>

              <div className="checklist-stack">
                <div className="checklist-row">
                  <SpringCheck
                    label="2-Pass Self-Critique — audit & harden generated code before replying (or use /verify)"
                    checked={selfCritiqueEnabled}
                    onChange={val => setSelfCritiqueEnabled(val)}
                    color="#f4f4f5"
                    fillColor="#688dff"
                    checkColor="#090a0d"
                    boxSize={20}
                    boxRadius={6}
                    fontSize={13}
                    strike="none"
                  />
                </div>
                <div className="checklist-row">
                  <SpringCheck
                    label="Live Web Search — auto-search DuckDuckGo for latest info (or use /web, /cve, /ip, /calc)"
                    checked={webSearchEnabled}
                    onChange={val => setWebSearchEnabled(val)}
                    color="#f4f4f5"
                    fillColor="#688dff"
                    checkColor="#090a0d"
                    boxSize={20}
                    boxRadius={6}
                    fontSize={13}
                    strike="none"
                  />
                </div>
                <div className="checklist-row">
                  <SpringCheck
                    label="Smart Model Routing — skip slow thinking on casual prompts, enable deep reasoning on code"
                    checked={smartRoutingEnabled}
                    onChange={val => setSmartRoutingEnabled(val)}
                    color="#f4f4f5"
                    fillColor="#688dff"
                    checkColor="#090a0d"
                    boxSize={20}
                    boxRadius={6}
                    fontSize={13}
                    strike="none"
                  />
                </div>
              </div>

              <div className="field-grid">
                <label className="field-group">
                  <span>Fast Route Model (optional)</span>
                  <input
                    type="text"
                    className="text-input"
                    value={fastModel}
                    onChange={e => setFastModel(e.target.value)}
                    placeholder="Leave empty or e.g. qwen3:8b"
                  />
                </label>
                <label className="field-group">
                  <span>Vector RAG Embedding Model</span>
                  <div className="field-row">
                    <input
                      type="text"
                      className="text-input"
                      value={embedModel}
                      onChange={e => setEmbedModel(e.target.value)}
                      placeholder="nomic-embed-text"
                    />
                    <button
                      type="button"
                      className="btn-secondary"
                      disabled={Boolean(pullingModel)}
                      onClick={() => handlePullOnColab(embedModel.trim() || 'nomic-embed-text')}
                    >
                      Pull
                    </button>
                  </div>
                </label>
              </div>

              <div className="compact-box">
                <div className="compact-box-head">
                  <div>
                    <strong>Cybersecurity Eval Harness (4 Golden Tests)</strong>
                    <p>
                      Tests Valid SSH Logs, Invalid IP Rejection (<code>NOT_AN_IP</code> / <code>999.999.999.999</code>
                      ), Strict JSON Schema, and SQL Injection Defense in the local Python sandbox.
                    </p>
                  </div>
                </div>
                <div className="field-row">
                  <select
                    className="text-input"
                    value={evalTargetModel}
                    onChange={e => setEvalTargetModel(e.target.value)}
                  >
                    {Array.from(new Set([model, ...savedModels.map(m => m.name), ...liveModels].filter(Boolean))).map(
                      mName => (
                        <option key={mName} value={mName}>
                          {mName}
                        </option>
                      )
                    )}
                  </select>
                  <button
                    type="button"
                    className="btn-primary"
                    disabled={evalRunning}
                    onClick={async () => {
                      setEvalRunning(true);
                      setEvalError('');
                      try {
                        const res = await api.runEvals(evalTargetModel);
                        setEvalRuns(prev => [res.run, ...prev]);
                      } catch (err) {
                        setEvalError(err instanceof Error ? err.message : 'Eval failed');
                      } finally {
                        setEvalRunning(false);
                      }
                    }}
                  >
                    {evalRunning ? 'Running…' : 'Run Eval'}
                  </button>
                </div>

                {evalRunning ? (
                  <LatticeLoader
                    status="working"
                    label={`Benchmarking ${evalTargetModel}`}
                    pattern="orbit"
                    grid={3}
                    cellSize={5}
                    gap={2}
                    fontSize={13}
                    showTimer
                  />
                ) : null}
                {evalError ? <div className="test-error">{evalError}</div> : null}

                {evalRuns.length > 0 ? (
                  <div className="eval-runs-list">
                    {evalRuns.slice(0, 5).map(run => (
                      <div key={run.id} className="eval-run-card">
                        <div className="eval-run-head">
                          <strong>{run.model}</strong>
                          <span className={`eval-score-pill${run.score_pct === 100 ? ' eval-score-pill--perfect' : ''}`}>
                            {run.passed}/{run.total} ({run.score_pct}%) · {run.elapsed_sec}s
                          </span>
                        </div>
                        <div className="eval-cases">
                          {run.results.map(tc => (
                            <div key={tc.id} className="eval-case-row">
                              <span className={tc.passed ? 'eval-pass' : 'eval-fail'}>
                                {tc.passed ? 'PASS' : 'FAIL'}
                              </span>
                              <span className="eval-case-name">{tc.name}</span>
                              {tc.tokens_per_sec ? (
                                <span className="eval-case-tps">{tc.tokens_per_sec} tok/s</span>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>

              <div className="guide-note">
                <strong>QLoRA Fine-Tuning Ready:</strong> Upload <code>colab/from_qlora_finetune.ipynb</code> to
                Google Colab (free T4 GPU) to fine-tune your own custom <code>from-cybersec</code> model with Unsloth
                4-bit QLoRA and register it straight into Ollama!
              </div>
            </>
          ) : tab === 'models' ? (
            <>
              <div className="guide-note">
                Add any Ollama model tag now or later — every saved model appears in the chat{' '}
                <strong>Model Picker</strong>. When Google Colab is connected, click <strong>Pull</strong> to download
                a model directly onto your T4 GPU.
              </div>

              <div className="add-model-form">
                <input
                  type="text"
                  className="text-input"
                  placeholder="Ollama model tag (e.g. qwen2.5-coder:7b, deepseek-r1:8b)"
                  value={newModelName}
                  onChange={e => setNewModelName(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addModelEntry(newModelName, newModelTag);
                    }
                  }}
                />
                <input
                  type="text"
                  className="text-input add-model-tag"
                  placeholder="Label (optional)"
                  value={newModelTag}
                  onChange={e => setNewModelTag(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addModelEntry(newModelName, newModelTag);
                    }
                  }}
                />
                <button
                  type="button"
                  className="btn-primary add-model-btn"
                  onClick={() => addModelEntry(newModelName, newModelTag)}
                >
                  <HugeiconsIcon icon={PlusSignIcon} size={15} strokeWidth={2.2} />
                  <span>Add</span>
                </button>
              </div>

              <div className="quick-models">
                <span className="quick-models-label">Quick-add T4-friendly models:</span>
                <div className="quick-models-chips">
                  {SUGGESTED_T4_MODELS.map(sug => {
                    const exists = savedModels.some(m => m.name.toLowerCase() === sug.name.toLowerCase());
                    return (
                      <button
                        key={sug.name}
                        type="button"
                        disabled={exists}
                        className="chip-btn"
                        onClick={() => addModelEntry(sug.name, sug.tag)}
                      >
                        <HugeiconsIcon icon={exists ? Tick02Icon : PlusSignIcon} size={13} strokeWidth={2} />
                        <span>{sug.name}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {pullingModel || pullStatusText || pullError ? (
                <div className={`test-banner ${pullError ? 'test-banner--error' : pullingModel ? '' : 'test-banner--done'}`}>
                  <LatticeLoader
                    status={pullError ? 'error' : pullingModel ? 'working' : 'done'}
                    label={pullStatusText || `Pulling ${pullingModel}`}
                    doneLabel={pullStatusText || 'Model ready on Colab'}
                    errorLabel="Pull failed"
                    pattern="orbit"
                    grid={3}
                    cellSize={5}
                    gap={2}
                    fontSize={13}
                    showTimer={Boolean(pullingModel)}
                  />
                  {pullError ? <div className="test-error">{pullError}</div> : null}
                </div>
              ) : null}

              <div className="model-list">
                {savedModels.map(entry => {
                  const isDefault = model === entry.name;
                  const isLive = liveSet.has(entry.name);
                  return (
                    <div key={entry.name} className={`model-row${isDefault ? ' model-row--default' : ''}`}>
                      <div className="model-row-info">
                        <strong>{entry.name}</strong>
                        <div className="model-row-badges">
                          <span className="model-tag-pill">{entry.tag}</span>
                          {isLive ? <span className="model-live-pill">Live on Colab</span> : null}
                          {isDefault ? <span className="model-default-pill">Default</span> : null}
                        </div>
                      </div>
                      <div className="model-row-actions">
                        {!isDefault ? (
                          <button type="button" className="msg-action-btn" onClick={() => setModel(entry.name)}>
                            Set Default
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="msg-action-btn"
                          disabled={Boolean(pullingModel)}
                          title="Download this model on your connected Colab Ollama instance"
                          onClick={() => handlePullOnColab(entry.name)}
                        >
                          <HugeiconsIcon icon={Download01Icon} size={13} strokeWidth={2} />
                          <span>Pull</span>
                        </button>
                        {savedModels.length > 1 ? (
                          <button
                            type="button"
                            className="msg-action-btn"
                            aria-label={`Remove ${entry.name}`}
                            onClick={() => removeModelEntry(entry.name)}
                          >
                            <HugeiconsIcon icon={Delete02Icon} size={13} strokeWidth={2} />
                          </button>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          ) : (
            <>
              <div className="guide-note">
                <strong>Colab Tunnel Cell:</strong> Includes <code>--http-host-header=localhost:11434</code> so Ollama
                accepts tunneled requests cleanly. You can also upload <code>colab/from_colab_server.ipynb</code>.
              </div>
              <div className="md-code-block">
                <div className="md-code-header">
                  <span className="md-code-lang">python — Google Colab Cell</span>
                  <button
                    type="button"
                    className="md-code-copy"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(COLAB_TUNNEL_SNIPPET);
                        setCopiedTunnel(true);
                        setTimeout(() => setCopiedTunnel(false), 1800);
                      } catch {
                        /* ignore */
                      }
                    }}
                  >
                    <HugeiconsIcon icon={copiedTunnel ? Tick02Icon : Copy01Icon} size={13} strokeWidth={2} />
                    <span>{copiedTunnel ? 'Copied!' : 'Copy Cell'}</span>
                  </button>
                </div>
                <pre className="md-code-pre">
                  <code>{COLAB_TUNNEL_SNIPPET}</code>
                </pre>
              </div>
              <div className="checklist-stack">
                {DEFAULT_MILESTONES.map(item => (
                  <div key={item.id} className="checklist-row">
                    <SpringCheck
                      label={item.label}
                      checked={Boolean(checks[item.id])}
                      onChange={val => {
                        setChecks(prev => {
                          const updated = { ...prev, [item.id]: val };
                          try {
                            localStorage.setItem('from-milestones', JSON.stringify(updated));
                          } catch {
                            /* ignore */
                          }
                          return updated;
                        });
                      }}
                      color="#f4f4f5"
                      fillColor="#688dff"
                      checkColor="#090a0d"
                      boxSize={22}
                      boxRadius={7}
                      fontSize={14}
                      strike="left"
                    />
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn-primary" disabled={saving} onClick={handleSave}>
            {saving ? 'Saving…' : 'Save & Apply'}
          </button>
        </div>
      </div>
    </div>
  );
}

interface ColabGuideModalProps {
  open: boolean;
  onClose: () => void;
  onOpenSettings: () => void;
}

const DEFAULT_MILESTONES = [
  { id: 'env', label: 'Google Colab Tesla T4 GPU & zstd environment ready', done: true },
  { id: 'ollama', label: 'Ollama installed & serving qwen3.5:9b-q4_K_M', done: true },
  { id: 'api', label: 'Python HTTP API communication verified', done: true },
  { id: 'ssh-gen', label: 'Cybersecurity SSH log analyzer generated', done: true },
  { id: 'ip-fix', label: 'Fix invalid IP validation using Python ipaddress module', done: false },
  { id: 'tunnel', label: 'Launch Cloudflare Tunnel & paste URL in Settings', done: false },
  { id: 'ui', label: 'Custom ChatGPT-style interface running locally', done: true },
];

export function ColabGuideModal({ open, onClose, onOpenSettings }: ColabGuideModalProps) {
  const [tab, setTab] = useState<'tunnel' | 'checklist'>('tunnel');
  const [copied, setCopied] = useState(false);
  const [checks, setChecks] = useState<Record<string, boolean>>(() => {
    try {
      const saved = localStorage.getItem('from-milestones');
      if (saved) return JSON.parse(saved) as Record<string, boolean>;
    } catch {
      /* ignore */
    }
    return Object.fromEntries(DEFAULT_MILESTONES.map(m => [m.id, m.done]));
  });

  if (!open) return null;

  const toggleCheck = (id: string, next: boolean) => {
    setChecks(prev => {
      const updated = { ...prev, [id]: next };
      try {
        localStorage.setItem('from-milestones', JSON.stringify(updated));
      } catch {
        /* ignore */
      }
      return updated;
    });
  };

  const copySnippet = async () => {
    try {
      await navigator.clipboard.writeText(COLAB_TUNNEL_SNIPPET);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore */
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="modal-card modal-card--wide" role="dialog" aria-modal="true" aria-label="Colab Setup & Milestones">
        <div className="modal-header">
          <div>
            <h2>Colab Bridge &amp; Project Tracker</h2>
            <p>Expose Ollama from Google Colab in 15 seconds — no account or API key required.</p>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close guide">
            <HugeiconsIcon icon={Cancel01Icon} size={18} strokeWidth={2} />
          </button>
        </div>

        <div className="modal-tabs">
          <button
            type="button"
            className={`tab-btn${tab === 'tunnel' ? ' tab-btn--active' : ''}`}
            onClick={() => setTab('tunnel')}
          >
            Colab Tunnel Cell
          </button>
          <button
            type="button"
            className={`tab-btn${tab === 'checklist' ? ' tab-btn--active' : ''}`}
            onClick={() => setTab('checklist')}
          >
            Project Milestones
          </button>
        </div>

        <div className="modal-body">
          {tab === 'tunnel' ? (
            <>
              <div className="guide-note">
                <strong>Important flag included:</strong> <code>--http-host-header=localhost:11434</code> prevents
                Ollama from returning <code>403 Forbidden</code> over Cloudflare Tunnel. You can also upload the
                included <code>colab/from_colab_server.ipynb</code> notebook directly to Google Colab.
              </div>
              <div className="md-code-block">
                <div className="md-code-header">
                  <span className="md-code-lang">python — Google Colab Cell</span>
                  <button type="button" className="md-code-copy" onClick={copySnippet}>
                    <HugeiconsIcon icon={copied ? Tick02Icon : Copy01Icon} size={13} strokeWidth={2} />
                    <span>{copied ? 'Copied!' : 'Copy Cell'}</span>
                  </button>
                </div>
                <pre className="md-code-pre">
                  <code>{COLAB_TUNNEL_SNIPPET}</code>
                </pre>
              </div>
            </>
          ) : (
            <div className="checklist-stack">
              {DEFAULT_MILESTONES.map(item => (
                <div key={item.id} className="checklist-row">
                  <SpringCheck
                    label={item.label}
                    checked={Boolean(checks[item.id])}
                    onChange={val => toggleCheck(item.id, val)}
                    color="#f4f4f5"
                    fillColor="#688dff"
                    checkColor="#090a0d"
                    boxSize={22}
                    boxRadius={7}
                    fontSize={14}
                    strike="left"
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="modal-footer">
          <button type="button" className="btn-ghost" onClick={onClose}>
            Close
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={() => {
              onClose();
              onOpenSettings();
            }}
          >
            Paste Tunnel URL in Settings
          </button>
        </div>
      </div>
    </div>
  );
}
