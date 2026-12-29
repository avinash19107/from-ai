import { activateSkillsForPrompt, buildSkillsPromptBlock } from '../src/skills/registry';
import { buildDocumentRulesPrompt, extractRuleProfile } from '../src/skills/documentRules';

declare const process: { env: Record<string, string | undefined> };

export const config = {
  runtime: 'edge',
};

interface ChatMsg {
  role: 'system' | 'user' | 'assistant';
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
}

interface ImageInput {
  name?: string;
  data_url: string;
}

interface RequestBody {
  model?: string;
  messages?: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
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

function isAllowedModel(rawModel: string): boolean {
  const configured = (process.env.OPENROUTER_MODELS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  if (configured.length > 0) {
    return configured.includes(rawModel);
  }
  return rawModel === 'openrouter/free' || rawModel.endsWith(':free');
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

  const apiKey = (process.env.OPENROUTER_API_KEY || '').trim();
  if (!apiKey) {
    return new Response(JSON.stringify({ error: 'Cloud models are not configured on this server.' }), {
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

  const rawModel = String(body.model || 'openrouter/free').replace(/^or:/i, '').trim() || 'openrouter/free';
  if (!isAllowedModel(rawModel)) {
    return new Response(JSON.stringify({ error: 'Requested model is not enabled on this server.' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' },
    });
  }

  const inputMsgs = (Array.isArray(body.messages) ? body.messages : [])
    .filter(m => m && (m.role === 'system' || m.role === 'user' || m.role === 'assistant'))
    .slice(-40)
    .map(m => ({ role: m.role, content: String(m.content || '').slice(0, 24000) }));
  const totalChars = inputMsgs.reduce((sum, m) => sum + m.content.length, 0);
  if (totalChars > 80000) {
    return new Response(JSON.stringify({ error: 'Prompt exceeds maximum allowed length.' }), {
      status: 413,
      headers: { 'Content-Type': 'application/json' },
    });
  }
  const clampedTemp =
    typeof body.temperature === 'number' && Number.isFinite(body.temperature)
      ? Math.min(2, Math.max(0, body.temperature))
      : 0.6;
  body.temperature = clampedTemp;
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

  const baseSystemPrompt =
    'You are FROM, a helpful, clear, and concise AI assistant. Format responses cleanly using Markdown and include runnable code examples when helpful.';
  const sysParts = [baseSystemPrompt, buildDocumentRulesPrompt(ruleProfile)];
  const skillsBlock = buildSkillsPromptBlock(activeSkills);
  if (skillsBlock) sysParts.push(skillsBlock);
  if (body.latest_artifact?.spec && ruleProfile.is_edit_request) {
    sysParts.push(
      `[Existing Artifact Context for Editing: ${body.latest_artifact.filename || 'document'} (v${body.latest_artifact.version || 1})]\n` +
        JSON.stringify(body.latest_artifact.spec).slice(0, 6000) +
        '\nApply the user edits cleanly while preserving untouched sections.'
    );
  }
  const validImages = (Array.isArray(body.images) ? body.images : [])
    .filter(
      img =>
        img &&
        typeof img.data_url === 'string' &&
        /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i.test(img.data_url) &&
        img.data_url.length <= 2_600_000
    )
    .slice(0, 4);

  const combinedSystemPrompt = sysParts.join('\n\n');

  const baseMessages: ChatMsg[] =
    inputMsgs.length > 0 && inputMsgs[0].role === 'system'
      ? [{ role: 'system', content: `${inputMsgs[0].content}\n\n${combinedSystemPrompt}` }, ...inputMsgs.slice(1)]
      : [{ role: 'system', content: combinedSystemPrompt }, ...inputMsgs];

  // Attach uploaded image pixels to the latest user message in standard OpenAI/OpenRouter multimodal format
  const messages: ChatMsg[] = baseMessages.map(m => ({ ...m }));
  if (validImages.length > 0) {
    let targetIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx !== -1) {
      const origText = typeof messages[targetIdx].content === 'string' ? (messages[targetIdx].content as string) : '';
      const imageNames = validImages.map((img, i) => img.name || `Image ${i + 1}`).join(', ');
      messages[targetIdx] = {
        role: 'user',
        content: [
          {
            type: 'text',
            text: `${origText}\n\n[Attached images provided directly for visual reading: ${imageNames}. Read every visible word, question, mark, and table accurately from the images.]`,
          },
          ...validImages.map(img => ({
            type: 'image_url' as const,
            image_url: { url: img.data_url },
          })),
        ],
      };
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
        model: `or:${rawModel}`,
        effort: body.effort || '',
        tools: [],
        skills: activeSkills.map(s => ({ id: s.id, name: s.name, category: s.category })),
        rule_profile: ruleProfile.profile_type,
      });

      try {
        const extractError = (rawText: string, status: number): string => {
          try {
            const parsed = JSON.parse(rawText) as {
              error?: { message?: string; metadata?: { raw?: string; provider_name?: string } };
            };
            const msg = parsed.error?.message || `HTTP ${status}`;
            const detail = parsed.error?.metadata?.raw;
            if (detail && detail !== msg) return `${msg}: ${detail.slice(0, 180)}`;
            return msg;
          } catch {
            return rawText ? rawText.slice(0, 220) : `Model returned HTTP ${status}`;
          }
        };

        const effortLower = String(body.effort || '').toLowerCase();
        const reasoningEffort =
          effortLower === 'low' ? 'low' : effortLower === 'medium' ? 'medium' : 'high';
        const reasoningMaxTokens =
          effortLower === 'low' ? 512 : effortLower === 'medium' ? 1536 : 3072;

        const FIRST_TOKEN_TIMEOUT_MS = 28_000;
        const CHUNK_STALL_TIMEOUT_MS = 45_000;
        const MAX_REASONING_CHARS = 18_000;

        const readWithTimeout = async (
          reader: ReadableStreamDefaultReader<Uint8Array>,
          ms: number
        ): Promise<ReadableStreamReadResult<Uint8Array> | 'TIMEOUT'> => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            return await Promise.race([
              reader.read(),
              new Promise<'TIMEOUT'>(resolve => {
                timer = setTimeout(() => resolve('TIMEOUT'), ms);
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        };

        const callUpstream = async (targetModel: string, signal: AbortSignal) =>
          fetch('https://openrouter.ai/api/v1/chat/completions', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiKey}`,
              'Content-Type': 'application/json',
              'HTTP-Referer': req.headers.get('origin') || 'https://from-ai.vercel.app',
              'X-Title': 'FROM',
            },
            body: JSON.stringify({
              model: targetModel,
              messages,
              stream: true,
              temperature: typeof body.temperature === 'number' ? body.temperature : 0.6,
              max_tokens: 8192,
              reasoning: {
                effort: reasoningEffort,
                max_tokens: reasoningMaxTokens,
              },
            }),
            signal,
          });

        const runStreamPass = async (
          targetModel: string
        ): Promise<{ ok: boolean; emittedAny: boolean; emittedContent: boolean; error?: string; evalCount: number }> => {
          const passAbort = new AbortController();
          const onClientAbort = () => passAbort.abort();
          req.signal.addEventListener('abort', onClientAbort, { once: true });

          const connectTimer = setTimeout(() => passAbort.abort(), FIRST_TOKEN_TIMEOUT_MS);
          let upstream: Response;
          try {
            upstream = await callUpstream(targetModel, passAbort.signal);
          } catch (err) {
            clearTimeout(connectTimer);
            req.signal.removeEventListener('abort', onClientAbort);
            if (req.signal.aborted) {
              return { ok: false, emittedAny: false, emittedContent: false, error: 'Request cancelled', evalCount: 0 };
            }
            const timedOut = (err as Error)?.name === 'AbortError';
            return {
              ok: false,
              emittedAny: false,
              emittedContent: false,
              error: timedOut
                ? `${targetModel} timed out waiting to respond`
                : err instanceof Error
                  ? err.message
                  : 'Upstream request failed',
              evalCount: 0,
            };
          }
          clearTimeout(connectTimer);

          if (!upstream.ok || !upstream.body) {
            req.signal.removeEventListener('abort', onClientAbort);
            const errText = await upstream.text().catch(() => `HTTP ${upstream.status}`);
            return {
              ok: false,
              emittedAny: false,
              emittedContent: false,
              error: extractError(errText, upstream.status),
              evalCount: 0,
            };
          }

          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let inThink = false;
          let evalCount = 0;
          let emittedAny = false;
          let emittedContent = false;
          let reasoningChars = 0;
          const passStartedAt = Date.now();
          let lastRealTokenAt = passStartedAt;

          const emitContent = (rawDelta: string) => {
            let rest = rawDelta;
            while (rest.length > 0) {
              if (!inThink) {
                const openIdx = rest.indexOf('<think>');
                if (openIdx === -1) {
                  emittedAny = true;
                  emittedContent = true;
                  lastRealTokenAt = Date.now();
                  send('token', { delta: rest });
                  evalCount += Math.max(1, Math.round(rest.length / 4));
                  return;
                }
                if (openIdx > 0) {
                  const pre = rest.slice(0, openIdx);
                  emittedAny = true;
                  emittedContent = true;
                  lastRealTokenAt = Date.now();
                  send('token', { delta: pre });
                  evalCount += Math.max(1, Math.round(pre.length / 4));
                }
                inThink = true;
                rest = rest.slice(openIdx + 7);
              } else {
                const closeIdx = rest.indexOf('</think>');
                if (closeIdx === -1) {
                  emittedAny = true;
                  lastRealTokenAt = Date.now();
                  reasoningChars += rest.length;
                  send('thinking', { delta: rest });
                  return;
                }
                if (closeIdx > 0) {
                  emittedAny = true;
                  lastRealTokenAt = Date.now();
                  reasoningChars += closeIdx;
                  send('thinking', { delta: rest.slice(0, closeIdx) });
                }
                inThink = false;
                rest = rest.slice(closeIdx + 8);
              }
            }
          };

          try {
            while (true) {
              const deadlineMs = emittedAny ? CHUNK_STALL_TIMEOUT_MS : FIRST_TOKEN_TIMEOUT_MS;
              const elapsedSinceReal = Date.now() - lastRealTokenAt;
              const remainingMs = Math.max(1000, deadlineMs - elapsedSinceReal);
              const readRes = await readWithTimeout(reader, remainingMs);
              if (readRes === 'TIMEOUT') {
                passAbort.abort();
                try {
                  await reader.cancel();
                } catch {
                  /* ignore */
                }
                return {
                  ok: false,
                  emittedAny,
                  emittedContent,
                  error: emittedAny
                    ? 'Model stopped responding mid-stream. Please try again.'
                    : `${targetModel} took too long to start responding`,
                  evalCount,
                };
              }
              const { value, done } = readRes;
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              let nl: number;
              while ((nl = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, nl).trim();
                buffer = buffer.slice(nl + 1);
                if (!line || line.startsWith(':') || !line.startsWith('data:')) continue;
                const payloadStr = line.slice(5).trim();
                if (payloadStr === '[DONE]') continue;
                try {
                  const chunk = JSON.parse(payloadStr) as {
                    choices?: Array<{
                      delta?: { content?: string; reasoning?: string; reasoning_content?: string };
                    }>;
                    usage?: { completion_tokens?: number; prompt_tokens?: number };
                    error?: { message?: string; metadata?: { raw?: string } };
                  };
                  if (chunk.error?.message) {
                    try {
                      await reader.cancel();
                    } catch {
                      /* ignore */
                    }
                    const detail = chunk.error.metadata?.raw;
                    const errMsg =
                      detail && detail !== chunk.error.message
                        ? `${chunk.error.message}: ${detail.slice(0, 180)}`
                        : chunk.error.message;
                    return { ok: false, emittedAny, emittedContent, error: errMsg, evalCount };
                  }
                  const delta = chunk.choices?.[0]?.delta;
                  const reasoning = delta?.reasoning || delta?.reasoning_content || '';
                  if (reasoning) {
                    emittedAny = true;
                    lastRealTokenAt = Date.now();
                    reasoningChars += reasoning.length;
                    send('thinking', { delta: reasoning });
                  }
                  if (delta?.content) emitContent(delta.content);
                  if (chunk.usage?.completion_tokens) {
                    evalCount = chunk.usage.completion_tokens;
                  }
                } catch {
                  /* ignore partial JSON */
                }
              }

              // Guard against infinite reasoning loops or endless ': OPENROUTER PROCESSING' keepalives
              const now = Date.now();
              if (!emittedAny && now - passStartedAt >= FIRST_TOKEN_TIMEOUT_MS) {
                passAbort.abort();
                try {
                  await reader.cancel();
                } catch {
                  /* ignore */
                }
                return {
                  ok: false,
                  emittedAny: false,
                  emittedContent: false,
                  error: `${targetModel} queued too long without responding`,
                  evalCount,
                };
              }
              if (!emittedContent && reasoningChars >= MAX_REASONING_CHARS) {
                passAbort.abort();
                try {
                  await reader.cancel();
                } catch {
                  /* ignore */
                }
                return {
                  ok: false,
                  emittedAny,
                  emittedContent: false,
                  error: 'Model got stuck in an extended thinking loop. Try switching effort to Medium/Low or click Try again.',
                  evalCount,
                };
              }
            }
          } finally {
            req.signal.removeEventListener('abort', onClientAbort);
          }

          if (!emittedContent && !emittedAny) {
            return {
              ok: false,
              emittedAny: false,
              emittedContent: false,
              error: `${targetModel} returned an empty stream`,
              evalCount,
            };
          }
          return { ok: true, emittedAny, emittedContent, evalCount };
        };

        // Build retry cascade for free models; when images are attached, prioritize Vision-capable free models!
        const isFreeTier = rawModel === 'openrouter/free' || rawModel.endsWith(':free');
        const visionFallbacks = [
          'google/gemma-4-31b-it:free',
          'nvidia/nemotron-3.5-super-vl:free',
          'google/gemma-4-26b-a4b-it:free',
          'openrouter/free',
        ];
        const textFallbacks = [
          'openrouter/free',
          'nvidia/nemotron-3.5-lightning:free',
          'google/gemma-4-26b-a4b-it:free',
          'liquid/lfm-3-1.7b:free',
        ];
        const fallbackChain = validImages.length > 0
          ? Array.from(new Set([rawModel, ...visionFallbacks]))
          : isFreeTier
            ? Array.from(new Set([rawModel, ...textFallbacks]))
            : [rawModel];

        let result: { ok: boolean; emittedAny: boolean; emittedContent: boolean; error?: string; evalCount: number } = {
          ok: false,
          emittedAny: false,
          emittedContent: false,
          error: 'Provider returned error',
          evalCount: 0,
        };
        for (const candidate of fallbackChain) {
          result = await runStreamPass(candidate);
          if (result.ok || result.emittedContent) break;
        }

        if (!result.ok) {
          send('error', { error: result.error || 'Provider returned error' });
          controller.close();
          return;
        }

        const evalCount = result.evalCount;
        const elapsedSec = Math.max(0.1, Number(((Date.now() - startedAt) / 1000).toFixed(2)));
        send('done', {
          assistant_message_id: assistantMsgId,
          metrics: {
            model: `or:${rawModel}`,
            effort: body.effort || '',
            elapsed_sec: elapsedSec,
            eval_count: evalCount || undefined,
            tokens_per_sec: evalCount ? Number((evalCount / elapsedSec).toFixed(1)) : undefined,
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
