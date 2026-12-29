declare const process: { env: Record<string, string | undefined> };

export const config = {
  runtime: 'edge',
};

interface ChatMsg {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

interface RequestBody {
  model?: string;
  messages?: ChatMsg[];
  temperature?: number;
  effort?: string;
  conversation_id?: string;
  assistant_message_id?: string;
  user_message_id?: string;
  title?: string | null;
}

function sseEvent(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export default async function handler(req: Request): Promise<Response> {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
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
  const inputMsgs = Array.isArray(body.messages) ? body.messages : [];
  const systemPrompt =
    'You are FROM, a helpful, clear, and concise AI assistant. Format responses cleanly using Markdown and include runnable code examples when helpful.';
  const messages: ChatMsg[] =
    inputMsgs.length > 0 && inputMsgs[0].role === 'system'
      ? inputMsgs
      : [{ role: 'system', content: systemPrompt }, ...inputMsgs];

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

        const callUpstream = async (targetModel: string) =>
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
            }),
            signal: req.signal,
          });

        const runStreamPass = async (
          targetModel: string
        ): Promise<{ ok: boolean; emittedAny: boolean; error?: string; evalCount: number }> => {
          const upstream = await callUpstream(targetModel);
          if (!upstream.ok || !upstream.body) {
            const errText = await upstream.text().catch(() => `HTTP ${upstream.status}`);
            return { ok: false, emittedAny: false, error: extractError(errText, upstream.status), evalCount: 0 };
          }

          const reader = upstream.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          let inThink = false;
          let evalCount = 0;
          let emittedAny = false;

          const emitContent = (rawDelta: string) => {
            let rest = rawDelta;
            while (rest.length > 0) {
              if (!inThink) {
                const openIdx = rest.indexOf('<think>');
                if (openIdx === -1) {
                  emittedAny = true;
                  send('token', { delta: rest });
                  evalCount += Math.max(1, Math.round(rest.length / 4));
                  return;
                }
                if (openIdx > 0) {
                  const pre = rest.slice(0, openIdx);
                  emittedAny = true;
                  send('token', { delta: pre });
                  evalCount += Math.max(1, Math.round(pre.length / 4));
                }
                inThink = true;
                rest = rest.slice(openIdx + 7);
              } else {
                const closeIdx = rest.indexOf('</think>');
                if (closeIdx === -1) {
                  emittedAny = true;
                  send('thinking', { delta: rest });
                  return;
                }
                if (closeIdx > 0) {
                  emittedAny = true;
                  send('thinking', { delta: rest.slice(0, closeIdx) });
                }
                inThink = false;
                rest = rest.slice(closeIdx + 8);
              }
            }
          };

          while (true) {
            const { value, done } = await reader.read();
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
                  return { ok: false, emittedAny, error: errMsg, evalCount };
                }
                const delta = chunk.choices?.[0]?.delta;
                const reasoning = delta?.reasoning || delta?.reasoning_content || '';
                if (reasoning) {
                  emittedAny = true;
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
          }
          return { ok: true, emittedAny, evalCount };
        };

        // Build retry cascade for free models so congested upstream providers never break chat
        const isFreeTier = rawModel === 'openrouter/free' || rawModel.endsWith(':free');
        const fallbackChain = isFreeTier
          ? Array.from(
              new Set([
                rawModel,
                'openrouter/free',
                'nvidia/nemotron-3.5-lightning:free',
                'google/gemma-4-26b-a4b-it:free',
                'liquid/lfm-3-1.7b:free',
              ])
            )
          : [rawModel];

        let result: { ok: boolean; emittedAny: boolean; error?: string; evalCount: number } = {
          ok: false,
          emittedAny: false,
          error: 'Provider returned error',
          evalCount: 0,
        };
        for (const candidate of fallbackChain) {
          result = await runStreamPass(candidate);
          if (result.ok || result.emittedAny) break;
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
