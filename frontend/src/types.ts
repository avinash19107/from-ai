export interface SavedModel {
  name: string;
  tag: string;
}

export interface MemoryItem {
  id: string;
  content: string;
  category: 'preference' | 'project' | 'technical' | 'general' | string;
  source_conversation_id?: string;
  pinned: number | boolean;
  created_at: string;
  updated_at: string;
}

export interface AppSettings {
  ollama_url: string;
  default_model: string;
  saved_models?: string;
  temperature: string;
  top_p: string;
  num_ctx: string;
  think_mode: 'auto' | 'on' | 'off';
  memory_enabled?: string;
  auto_compact_enabled?: string;
  compact_threshold?: string;
  web_search_enabled?: string;
  self_critique_enabled?: string;
  smart_routing_enabled?: string;
  fast_model?: string;
  embed_model?: string;
}

export interface EvalCaseResult {
  id: string;
  name: string;
  passed: boolean;
  detail: string;
  elapsed_sec: number;
  tokens_per_sec?: number | null;
}

export interface EvalRunRecord {
  id: string;
  model: string;
  passed: number;
  total: number;
  score_pct: number;
  elapsed_sec: number;
  results: EvalCaseResult[];
  created_at: string;
}

export interface SandboxResult {
  ok: boolean;
  returncode?: number;
  stdout: string;
  stderr: string;
  elapsed_ms: number;
}

export interface Preset {
  id: string;
  name: string;
  badge: string;
  description: string;
  system_prompt: string;
}

export interface MessageMetrics {
  model?: string;
  effort?: string;
  elapsed_sec?: number;
  eval_count?: number;
  prompt_eval_count?: number;
  tokens_per_sec?: number;
}

export interface UploadedDocument {
  id: string;
  conversation_id: string;
  message_id?: string;
  filename: string;
  extension: string;
  mime_type: string;
  size_bytes: number;
  file_kind: string;
  summary_label: string;
  metadata: Record<string, unknown>;
  preview_text: string;
  full_text?: string;
  ocr_used: boolean;
  warnings: string[];
  total_tokens: number;
  created_at: string;
  raw_url?: string;
  chunks?: Array<{
    chunk_index: number;
    location: string;
    content: string;
    tokens: number;
  }>;
}

export interface ArtifactValidationReport {
  valid: boolean;
  errors: string[];
  warnings: string[];
  repairs: string[];
  metadata?: Record<string, unknown>;
}

export interface ActiveSkillBadge {
  id: string;
  name: string;
  category: string;
}

export interface GeneratedFileItem {
  id: string;
  filename: string;
  format: string;
  size_bytes: number;
  download_url: string;
  preview_url?: string;
  version?: number;
  parent_id?: string;
  skill_id?: string;
  rule_profile?: string;
  validation?: ArtifactValidationReport;
  spec?: Record<string, unknown> | null;
  storage?: 'server' | 'local';
}

export interface ChatMessage {
  id: string;
  rowid?: number;
  conversation_id: string;
  role: 'user' | 'assistant';
  content: string;
  thinking: string;
  metrics: MessageMetrics;
  rating: number;
  created_at: string;
  documents?: UploadedDocument[];
  generated_files?: GeneratedFileItem[];
  tools_used?: Array<{ tool: string; query: string; ok: boolean; count?: number }>;
  skills_used?: ActiveSkillBadge[];
  rule_profile?: string;
  streaming?: boolean;
  thinkingDone?: boolean;
  error?: string;
}

export interface ConversationSummary {
  id: string;
  title: string;
  model: string;
  preset_id: string;
  system_prompt: string;
  summary?: string;
  summarized_until_rowid?: number;
  created_at: string;
  updated_at: string;
  message_count?: number;
}

export interface ConversationDetail extends ConversationSummary {
  messages: ChatMessage[];
  documents?: UploadedDocument[];
  pending_documents?: UploadedDocument[];
}

export interface UploadedFile {
  name: string;
  content: string;
  size: number;
}

export interface ConnectionTestResult {
  ok: boolean;
  ollama_url: string;
  latency_ms?: number;
  error?: string;
  models: Array<{
    name: string;
    size?: number;
    parameter_size?: string;
    quantization_level?: string;
  }>;
}
