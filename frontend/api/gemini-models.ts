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

interface RawGeminiModel {
  name?: string;
  displayName?: string;
  supportedGenerationMethods?: string[];
}

const FALLBACK_GEMINI_MODELS: Array<{ raw_id: string; name: string }> = [
  { raw_id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
  { raw_id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
];

function formatGeminiName(rawId: string, displayName?: string): string {
  if (displayName && displayName.length >= 4 && displayName.length <= 28 && /^gemini\b/i.test(displayName)) {
    return displayName.replace(/\s+Preview$/i, '').trim();
  }
  return rawId
    .replace(/-preview$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, ch => ch.toUpperCase())
    .slice(0, 28);
}

let cachedLive: { at: number; models: GeminiModelOption[] } | null = null;

async function fetchLiveGeminiModels(apiKey: string): Promise<GeminiModelOption[]> {
  if (cachedLive && Date.now() - cachedLive.at < 10 * 60 * 1000) {
    return cachedLive.models;
  }
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?pageSize=100&key=${encodeURIComponent(apiKey)}`,
      { headers: { Accept: 'application/json' } }
    );
    if (res.ok) {
      const json = (await res.json()) as { models?: RawGeminiModel[] };
      const available = new Map<string, RawGeminiModel>();
      for (const m of json.models || []) {
        if (!(m.supportedGenerationMethods || []).includes('generateContent')) continue;
        const rawId = String(m.name || '').replace(/^models\//, '');
        if (rawId.startsWith('gemini-')) available.set(rawId, m);
      }

      const pickFirst = (candidates: string[]): GeminiModelOption | null => {
        for (const id of candidates) {
          const hit = available.get(id);
          if (hit) {
            return {
              id: `gm:${id}`,
              raw_id: id,
              name: formatGeminiName(id, hit.displayName),
              tag: 'Gemini',
            };
          }
        }
        return null;
      };

      const picked: GeminiModelOption[] = [];
      const bestFlash = pickFirst(['gemini-3.5-flash', 'gemini-3-flash', 'gemini-2.5-flash']);
      const bestPro = pickFirst(['gemini-3.5-pro', 'gemini-3.5-pro-preview', 'gemini-3-pro', 'gemini-2.5-pro']);
      if (bestFlash) picked.push(bestFlash);
      if (bestPro) picked.push(bestPro);

      if (picked.length > 0) {
        cachedLive = { at: Date.now(), models: picked };
        return picked;
      }
    }
  } catch {
    /* fallback below */
  }
  return FALLBACK_GEMINI_MODELS.map(m => ({
    id: `gm:${m.raw_id}`,
    raw_id: m.raw_id,
    name: m.name,
    tag: 'Gemini',
  }));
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
      : await fetchLiveGeminiModels(apiKey);

  return new Response(JSON.stringify({ enabled: true, models }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=60, s-maxage=300',
    },
  });
}
