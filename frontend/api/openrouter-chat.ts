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
        const upstream = await fetch('https://openrouter.ai/api/v1/chat/completions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
            'HTTP-Referer': req.headers.get('origin') || 'https://from-ai.vercel.app',
            'X-Title': 'FROM',
          },
          body: JSON.stringify({
            model: rawModel,
            messages,
            stream: true,
            temperature: typeof body.temperature === 'number' ? body.temperature : 0.6,
          }),
          signal: req.signal,
        });

        if (!upstream.ok || !upstream.body) {
          const errText = await upstream.text().catch(() => `HTTP ${upstream.status}`);
          let friendly = `Model returned HTTP ${upstream.status}`;
          try {
            const parsed = JSON.parse(errText) as { error?: { message?: string } };
            if (parsed.error?.message) friendly = parsed.error.message;
          } catch {
            if (errText) friendly = errText.slice(0, 220);
          }
          send('error', { error: friendly });
          controller.close();
          return;
        }

        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let inThink = false;
        let evalCount = 0;

        const emitContent = (rawDelta: string) => {
          let rest = rawDelta;
          while (rest.length > 0) {
            if (!inThink) {
              const openIdx = rest.indexOf('<think>');
              if (openIdx === -1) {
                send('token', { delta: rest });
                evalCount += Math.max(1, Math.round(rest.length / 4));
                return;
              }
              if (openIdx > 0) {
                const pre = rest.slice(0, openIdx);
                send('token', { delta: pre });
                evalCount += Math.max(1, Math.round(pre.length / 4));
              }
              inThink = true;
              rest = rest.slice(openIdx + 7);
            } else {
              const closeIdx = rest.indexOf('</think>');
              if (closeIdx === -1) {
                send('thinking', { delta: rest });
                return;
              }
              if (closeIdx > 0) {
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
                error?: { message?: string };
              };
              if (chunk.error?.message) {
                send('error', { error: chunk.error.message });
                controller.close();
                return;
              }
              const delta = chunk.choices?.[0]?.delta;
              const reasoning = delta?.reasoning || delta?.reasoning_content || '';
              if (reasoning) send('thinking', { delta: reasoning });
              if (delta?.content) emitContent(delta.content);
              if (chunk.usage?.completion_tokens) {
                evalCount = chunk.usage.completion_tokens;
              }
            } catch {
              /* ignore malformed partial JSON */
            }
          }
        }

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
