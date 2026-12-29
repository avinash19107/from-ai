declare const process: { env: Record<string, string | undefined> };

export const config = {
  runtime: 'edge',
};

export interface GeminiModelOption {
  id: string;
  raw_id: string;
  name: string;
  tag: string;
}

const DEFAULT_GEMINI_MODELS: Array<{ raw_id: string; name: string }> = [
  { raw_id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
  { raw_id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
  { raw_id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite' },
];

const FRIENDLY_NAMES: Record<string, string> = {
  'gemini-2.5-pro': 'Gemini 2.5 Pro',
  'gemini-2.5-flash': 'Gemini 2.5 Flash',
  'gemini-2.5-flash-lite': 'Gemini 2.5 Flash Lite',
  'gemini-2.0-flash': 'Gemini 2.0 Flash',
};

function formatGeminiName(rawId: string): string {
  if (FRIENDLY_NAMES[rawId]) return FRIENDLY_NAMES[rawId];
  return rawId
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, ch => ch.toUpperCase())
    .slice(0, 28);
}

export default async function handler(): Promise<Response> {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return new Response(JSON.stringify({ enabled: false, models: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  const customList = (process.env.GEMINI_MODELS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const models: GeminiModelOption[] =
    customList.length > 0
      ? customList.map(rawId => ({
          id: `gm:${rawId}`,
          raw_id: rawId,
          name: formatGeminiName(rawId),
          tag: 'Gemini',
        }))
      : DEFAULT_GEMINI_MODELS.map(m => ({
          id: `gm:${m.raw_id}`,
          raw_id: m.raw_id,
          name: m.name,
          tag: 'Gemini',
        }));

  return new Response(JSON.stringify({ enabled: true, models }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=60, s-maxage=300',
    },
  });
}
