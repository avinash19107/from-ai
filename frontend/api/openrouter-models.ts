declare const process: { env: Record<string, string | undefined> };

export const config = {
  runtime: 'edge',
};

interface OpenRouterRawModel {
  id?: string;
  name?: string;
}

export interface OpenRouterModelOption {
  id: string; // e.g. "or:google/gemma-4-31b-it:free"
  raw_id: string;
  name: string;
  tag: string;
}

const FALLBACK_FREE_MODELS: Array<{ raw_id: string; name: string; tag: string }> = [
  { raw_id: 'openrouter/free', name: 'Auto Free', tag: 'Cloud' },
  { raw_id: 'google/gemma-4-31b-it:free', name: 'Gemma 4 31B', tag: 'Cloud' },
  { raw_id: 'nvidia/nemotron-3-ultra-550b-a55b:free', name: 'Nemotron 3 Ultra', tag: 'Cloud' },
  { raw_id: 'z-ai/glm-5.3:free', name: 'GLM 5.3', tag: 'Cloud' },
  { raw_id: 'google/gemma-4-26b-a4b-it:free', name: 'Gemma 4 26B', tag: 'Cloud' },
];

function formatModelLabel(rawId: string, apiName?: string): string {
  if (rawId === 'openrouter/free') return 'Auto Free';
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

      // Prefer well-known strong models first, then remaining live free models (max 8)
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
          tag: 'Cloud',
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
  const enabled = Boolean(apiKey);
  if (!enabled) {
    return new Response(JSON.stringify({ enabled: false, models: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  }

  const customList = (process.env.OPENROUTER_MODELS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

  let models: OpenRouterModelOption[];
  if (customList.length > 0) {
    models = customList.map(rawId => ({
      id: `or:${rawId}`,
      raw_id: rawId,
      name: formatModelLabel(rawId),
      tag: rawId.endsWith(':free') ? 'Cloud' : 'Pro',
    }));
  } else {
    models = await fetchLiveFreeModels();
  }

  return new Response(JSON.stringify({ enabled: true, models }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'public, max-age=60, s-maxage=300',
    },
  });
}
