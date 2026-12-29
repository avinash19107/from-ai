import { activateSkillsForPrompt, buildSkillsPromptBlock } from '../src/skills/registry';
import { buildDocumentRulesPrompt, extractRuleProfile } from '../src/skills/documentRules';

declare const process: { env: Record<string, string | undefined> };

export const config = {
  runtime: 'edge',
};

interface InputMsg {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface ImageInput {
  name?: string;
  data_url: string;
}

interface RequestBody {
  model?: string;
  messages?: InputMsg[];
  images?: ImageInput[];
  temperature?: number;
  effort?: string;
  conversation_id?: string;
  assistant_message_id?: string;
  user_message_id?: string;
  title?: string | null;
  has_uploaded_docs?: boolean;
  has_uploaded_images?: boolean;
  latest_artifact?: {
    id?: string;
    filename?: string;
    format?: string;
    version?: number;
    spec?: Record<string, unknown>;
  } | null;
}

function sseEvent(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

const FIREBASE_PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'from-ai-1b3fd';
const GOOGLE_JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

interface JwkKey {
  kid: string;
  kty: string;
  alg: string;
  n: string;
  e: string;
}

let cachedJwks: { at: number; keys: JwkKey[] } | null = null;

function b64UrlToBytes(b64url: string): Uint8Array {
  const pad = '='.repeat((4 - (b64url.length % 4)) % 4);
  const b64 = (b64url + pad).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

async function verifyFirebaseIdToken(authHeader: string | null): Promise<boolean> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) return false;
  const token = authHeader.slice(7).trim();
  const parts = token.split('.');
  if (parts.length !== 3) return false;

  try {
    const header = JSON.parse(new TextDecoder().decode(b64UrlToBytes(parts[0]))) as {
      alg?: string;
      kid?: string;
    };
    const payload = JSON.parse(new TextDecoder().decode(b64UrlToBytes(parts[1]))) as {
      aud?: string;
      iss?: string;
      sub?: string;
      exp?: number;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      header.alg !== 'RS256' ||
      !header.kid ||
      payload.aud !== FIREBASE_PROJECT_ID ||
      payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}` ||
      !payload.sub ||
      !payload.exp ||
      payload.exp < nowSec - 30
    ) {
      return false;
    }

    if (!cachedJwks || Date.now() - cachedJwks.at > 60 * 60 * 1000) {
      const res = await fetch(GOOGLE_JWKS_URL);
      if (!res.ok) return false;
      const data = (await res.json()) as { keys?: JwkKey[] };
      cachedJwks = { at: Date.now(), keys: data.keys || [] };
    }

    const jwk = cachedJwks.keys.find(k => k.kid === header.kid);
    if (!jwk) return false;

    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    const signedData = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const sigBytes = b64UrlToBytes(parts[2]);
    return await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      cryptoKey,
      sigBytes.buffer as ArrayBuffer,
      signedData
    );
  } catch {
    return false;
  }
}

const DEFAULT_ALLOWED_MODELS = new Set([
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'gemini-2.0-flash',
]);

function isAllowedGeminiModel(rawModel: string): boolean {
  const configured = (process.env.GEMINI_MODELS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (configured.length > 0) return configured.includes(rawModel);
  return DEFAULT_ALLOWED_MODELS.has(rawModel);
}

function parseDataUrl(dataUrl: string): { mimeType: string; data: string } | null {
  const m = dataUrl.match(/^data:(image\/(?:jpeg|jpg|png|webp));base64,([A-Za-z0-9+/=]+)$/i);
  if (!m) return null;
  const mime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
  return { mimeType: mime, data: m[2] };
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const authed = await verifyFirebaseIdToken(req.headers.get('authorization'));
  if (!authed) {
    return new Response(JSON.stringify({ error: 'Authentication required. Please sign in again.' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return new Response(JSON.stringify({ error: 'Gemini models are not configured on this server.' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  let body: RequestBody;
  try {
    body = (await req.json()) as RequestBody;
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON request body' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const rawModel = String(body.model || 'gemini-2.5-flash').replace(/^gm:/i, '').trim() || 'gemini-2.5-flash';
  if (!isAllowedGeminiModel(rawModel)) {
    return new Response(JSON.stringify({ error: 'Requested Gemini model is not enabled on this server.' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const inputMsgs = (Array.isArray(body.messages) ? body.messages : [])
    .filter(m => m && (m.role === 'system' || m.role === 'user' || m.role === 'assistant'))
    .slice(-40)
    .map(m => ({ role: m.role, content: String(m.content || '').slice(0, 36000) }));

  const totalChars = inputMsgs.reduce((sum, m) => sum + m.content.length, 0);
  if (totalChars > 140000) {
    return new Response(JSON.stringify({ error: 'Prompt exceeds maximum allowed length.' }), {
      status: 413,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const clampedTemp =
    typeof body.temperature === 'number' && Number.isFinite(body.temperature)
      ? Math.min(2, Math.max(0, body.temperature))
      : 0.6;

  const latestUserMsg = [...inputMsgs].reverse().find(m => m.role === 'user')?.content || '';
  const ruleProfile = extractRuleProfile(latestUserMsg, {
    hasUploadedDocs: Boolean(body.has_uploaded_docs),
    hasUploadedImages: Boolean(body.has_uploaded_images),
  });
  const activeSkills = activateSkillsForPrompt(latestUserMsg, {
    hasUploadedDocs: Boolean(body.has_uploaded_docs),
    requestedFormats: ruleProfile.requested_formats,
    latestArtifactFormat: body.latest_artifact?.format,
  });

  const extraSystemFromClient = inputMsgs
    .filter(m => m.role === 'system')
    .map(m => m.content)
    .join('\n\n');

  const sysParts = [
    'You are FROM, a helpful, clear, and concise AI assistant. Format responses cleanly using Markdown and include runnable code examples when helpful.',
    buildDocumentRulesPrompt(ruleProfile),
  ];
  const skillsBlock = buildSkillsPromptBlock(activeSkills);
  if (skillsBlock) sysParts.push(skillsBlock);
  if (extraSystemFromClient) sysParts.push(extraSystemFromClient);
  if (body.latest_artifact?.spec && ruleProfile.is_edit_request) {
    sysParts.push(
      `[Existing Artifact Context for Editing: ${body.latest_artifact.filename || 'document'} (v${body.latest_artifact.version || 1})]\n` +
        JSON.stringify(body.latest_artifact.spec).slice(0, 8000) +
        '\nApply the user edits cleanly while preserving untouched sections.'
    );
  }

  const validImages = (Array.isArray(body.images) ? body.images : [])
    .map(img => {
      if (!img || typeof img.data_url !== 'string' || img.data_url.length > 2_600_000) return null;
      const parsed = parseDataUrl(img.data_url);
      if (!parsed) return null;
      return { name: img.name || 'image', ...parsed };
    })
    .filter((x): x is { name: string; mimeType: string; data: string } => Boolean(x))
    .slice(0, 4);

  const convoMsgs = inputMsgs.filter(m => m.role !== 'system');
  type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } };
  const contents: Array<{ role: 'user' | 'model'; parts: GeminiPart[] }> = [];

  for (const m of convoMsgs) {
    const role: 'user' | 'model' = m.role === 'assistant' ? 'model' : 'user';
    const prev = contents[contents.length - 1];
    if (prev && prev.role === role) {
      prev.parts.push({ text: m.content });
    } else {
      contents.push({ role, parts: [{ text: m.content }] });
    }
  }
  if (contents.length === 0) {
    contents.push({ role: 'user', parts: [{ text: 'Hello' }] });
  }

  // Attach native multimodal inlineData images to the latest user turn
  if (validImages.length > 0) {
    let targetIdx = -1;
    for (let i = contents.length - 1; i >= 0; i--) {
      if (contents[i].role === 'user') {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx !== -1) {
      const names = validImages.map(i => i.name).join(', ');
      contents[targetIdx].parts.push({
        text: `\n[Attached images: ${names}. Read every visible word, question, mark, and table accurately from the images.]`,
      });
      for (const img of validImages) {
        contents[targetIdx].parts.push({
          inlineData: { mimeType: img.mimeType, data: img.data },
        });
      }
    }
  }

  const assistantMsgId = body.assistant_message_id || crypto.randomUUID();
  const startedAt = Date.now();
  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(sseEvent(event, data)));
      };

      send('meta', {
        conversation_id: body.conversation_id || '',
        user_message_id: body.user_message_id || null,
        assistant_message_id: assistantMsgId,
        title: body.title ?? null,
        model: `gm:${rawModel}`,
        effort: body.effort || '',
        tools: [],
        skills: activeSkills.map(s => ({ id: s.id, name: s.name, category: s.category })),
        rule_profile: ruleProfile.profile_type,
      });

      try {
        const effortLower = String(body.effort || '').toLowerCase();
        const thinkingBudget =
          effortLower === 'low'
            ? 0
            : effortLower === 'medium'
              ? 1024
              : effortLower === 'max' || effortLower === 'extra'
                ? 8192
                : 2048;

        const runGeminiPass = async (
          targetModel: string
        ): Promise<{ ok: boolean; emittedAny: boolean; error?: string; evalCount: number }> => {
          const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
            targetModel
          )}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;

          const genConfig: Record<string, unknown> = {
            temperature: clampedTemp,
          };
          if (targetModel.startsWith('gemini-2.5')) {
            genConfig.thinkingConfig = {
              includeThoughts: thinkingBudget > 0,
              ...(targetModel === 'gemini-2.5-pro' && thinkingBudget === 0
                ? {}
                : { thinkingBudget }),
            };
          }

          const upstream = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: sysParts.join('\n\n') }] },
              contents,
              generationConfig: genConfig,
            }),
            signal: req.signal,
          });

          if (!upstream.ok || !upstream.body) {
            const rawErr = await upstream.text().catch(() => `HTTP ${upstream.status}`);
            let msg = `Gemini HTTP ${upstream.status}`;
            try {
              const parsed = JSON.parse(rawErr) as { error?: { message?: string } };
              if (parsed.error?.message) msg = parsed.error.message;
            } catch {
              if (rawErr) msg = rawErr.slice(0, 220);
            }
            return { ok: false, emittedAny: false, error: msg, evalCount: 0 };
          }

          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let emittedAny = false;
          let evalCount = 0;

          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let nl: number;
            while ((nl = buffer.indexOf('\n')) !== -1) {
              const line = buffer.slice(0, nl).trim();
              buffer = buffer.slice(nl + 1);
              if (!line || !line.startsWith('data:')) continue;
              const jsonStr = line.slice(5).trim();
              if (!jsonStr || jsonStr === '[DONE]') continue;
              try {
                const chunk = JSON.parse(jsonStr) as {
                  candidates?: Array<{
                    content?: { parts?: Array<{ text?: string; thought?: boolean }> };
                  }>;
                  usageMetadata?: { candidatesTokenCount?: number };
                  error?: { message?: string };
                };
                if (chunk.error?.message) {
                  return { ok: false, emittedAny, error: chunk.error.message, evalCount };
                }
                const parts = chunk.candidates?.[0]?.content?.parts || [];
                for (const p of parts) {
                  if (!p.text) continue;
                  emittedAny = true;
                  if (p.thought) {
                    send('thinking', { delta: p.text });
                  } else {
                    send('token', { delta: p.text });
                    evalCount += Math.max(1, Math.round(p.text.length / 4));
                  }
                }
                if (chunk.usageMetadata?.candidatesTokenCount) {
                  evalCount = chunk.usageMetadata.candidatesTokenCount;
                }
              } catch {
                /* ignore partial JSON */
              }
            }
          }
          return { ok: true, emittedAny, evalCount };
        };

        // Graceful fallback chain if Gemini 2.5 Pro hits free-tier rate limit before emitting tokens
        const candidates =
          rawModel === 'gemini-2.5-pro'
            ? ['gemini-2.5-pro', 'gemini-2.5-flash']
            : rawModel === 'gemini-2.5-flash'
              ? ['gemini-2.5-flash', 'gemini-2.5-flash-lite']
              : [rawModel];

        let result: { ok: boolean; emittedAny: boolean; error?: string; evalCount: number } = {
          ok: false,
          emittedAny: false,
          error: 'Gemini request failed',
          evalCount: 0,
        };
        for (const cand of candidates) {
          result = await runGeminiPass(cand);
          if (result.ok || result.emittedAny) break;
        }

        if (!result.ok) {
          send('error', { error: result.error || 'Gemini request failed' });
          controller.close();
          return;
        }

        const elapsedSec = Math.max(0.1, Number(((Date.now() - startedAt) / 1000).toFixed(2)));
        send('done', {
          assistant_message_id: assistantMsgId,
          metrics: {
            model: `gm:${rawModel}`,
            effort: body.effort || '',
            elapsed_sec: elapsedSec,
            eval_count: result.evalCount || undefined,
            tokens_per_sec: result.evalCount ? Number((result.evalCount / elapsedSec).toFixed(1)) : undefined,
          },
        });
      } catch (err) {
        if ((err as Error).name !== 'AbortError') {
          send('error', { error: err instanceof Error ? err.message : 'Streaming failed' });
        }
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    },
  });
}
