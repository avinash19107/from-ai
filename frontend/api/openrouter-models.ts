declare const process: { env: Record<string, string | undefined> };

export const config = {
  runtime: 'edge',
};

interface OpenRouterRawModel {
  id?: string;
  name?: string;
}

export interface OpenRouterModelOption {
  id: string;
  raw_id: string;
  name: string;
  tag: string;
}

const FALLBACK_FREE_MODELS: Array<{ raw_id: string; name: string; tag: string }> = [
  { raw_id: 'openrouter/free', name: 'Auto Free', tag: 'Open' },
  { raw_id: 'google/gemma-4-31b-it:free', name: 'Gemma 4 31B', tag: 'Open' },
  { raw_id: 'nvidia/nemotron-3-ultra-550b-a55b:free', name: 'Nemotron 3 Ultra', tag: 'Open' },
  { raw_id: 'z-ai/glm-5.3:free', name: 'GLM 5.3', tag: 'Open' },
  { raw_id: 'google/gemma-4-26b-a4b-it:free', name: 'Gemma 4 26B', tag: 'Open' },
];

const FRIENDLY_NAMES: Record<string, string> = {
  'openrouter/free': 'Auto Free',
  'z-ai/glm-5.3:free': 'GLM 5.3',
  'nvidia/nemotron-3-ultra-550b-a55b:free': 'Nemotron 3 Ultra',
  'google/gemma-4-31b-it:free': 'Gemma 4 31B',
  'google/gemma-4-26b-a4b-it:free': 'Gemma 4 26B',
  'prime-intellect/intellect-4:free': 'INTELLECT-4',
  'nvidia/nemotron-3.5-super-vl:free': 'Nemotron 3.5 Super VL',
};

function formatModelLabel(rawId: string, apiName?: string): string {
  if (FRIENDLY_NAMES[rawId]) return FRIENDLY_NAMES[rawId];
  if (apiName) {
    const cleaned = apiName
      .replace(/^[^:]+:\s*/, '')
      .replace(/\s*\(free\)\s*$/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleaned.length >= 2 && cleaned.length <= 28) return cleaned;
  }
  const slug = (rawId.split('/').pop() || rawId).replace(/:free$/i, '');
  return slug
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, ch => ch.toUpperCase())
    .slice(0, 26);
}

let cachedFree: { at: number; items: OpenRouterModelOption[] } | null = null;

async function fetchLiveFreeModels(): Promise<OpenRouterModelOption[]> {
  if (cachedFree && Date.now() - cachedFree.at < 10 * 60 * 1000) {
    return cachedFree.items;
  }
  try {
    const res = await fetch('https://openrouter.ai/api/v1/models', {
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      const json = (await res.json()) as { data?: OpenRouterRawModel[] };
      const all = json.data || [];
      const free = all.filter(m => {
        const id = String(m.id || '');
        if (!id || id.startsWith('~')) return false;
        if (/(embed|bge-|minilm|rerank|toolcall)/i.test(id)) return false;
        return id === 'openrouter/free' || id.endsWith(':free');
      });

      const priority = [
        'google/gemma-4-31b-it:free',
        'nvidia/nemotron-3-ultra-550b-a55b:free',
        'z-ai/glm-5.3:free',
        'prime-intellect/intellect-4:free',
        'nvidia/nemotron-3.5-super-vl:free',
        'google/gemma-4-26b-a4b-it:free',
        'openrouter/free',
      ];
      free.sort((a, b) => {
        const ia = priority.indexOf(String(a.id || ''));
        const ib = priority.indexOf(String(b.id || ''));
        return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
      });

      const items: OpenRouterModelOption[] = free.slice(0, 8).map(m => {
        const rawId = String(m.id);
        return {
          id: `or:${rawId}`,
          raw_id: rawId,
          name: formatModelLabel(rawId, m.name),
          tag: 'Open',
        };
      });
      if (items.length > 0) {
        cachedFree = { at: Date.now(), items };
        return items;
      }
    }
  } catch {
    /* fall back */
  }
  return FALLBACK_FREE_MODELS.map(m => ({ ...m, id: `or:${m.raw_id}` }));
}

export default async function handler(): Promise<Response> {
  const apiKey = (process.env.OPENROUTER_API_KEY || '').trim();
  if (!apiKey) {
    return new Response(JSON.stringify({ enabled: false, models: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  const customList = (process.env.OPENROUTER_MODELS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  const models: OpenRouterModelOption[] =
    customList.length > 0
      ? customList.map(rawId => ({
          id: `or:${rawId}`,
          raw_id: rawId,
          name: formatModelLabel(rawId),
          tag: 'Open',
        }))
      : await fetchLiveFreeModels();

  return new Response(JSON.stringify({ enabled: true, models }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=60, s-maxage=300',
    },
  });
}
