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
  { raw_id: 'gemini-3.5-pro', name: 'Gemini 3.5 Pro' },
  { raw_id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash Lite' },
  { raw_id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
  { raw_id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
];

function formatGeminiName(rawId: string, displayName?: string): string {
  if (displayName && displayName.length >= 4 && displayName.length <= 30 && /^gemini\b/i.test(displayName)) {
    return displayName.replace(/\s+Preview$/i, '').trim();
  }
  return rawId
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
      const all = json.models || [];
      const chatModels = all
        .filter(m => {
          const methods = m.supportedGenerationMethods || [];
          if (!methods.includes('generateContent')) return false;
          const rawId = String(m.name || '').replace(/^models\//, '');
          if (!rawId.startsWith('gemini-')) return false;
          if (/(embedding|embed|aqa|tts|audio|live|image|vision|robotics|computer-use|deep-research|exp-0|001|002|1\.0|1\.5|2\.0|2\.5-flash-lite)/i.test(rawId)) {
            return false;
          }
          return true;
        })
        .map(m => {
          const rawId = String(m.name || '').replace(/^models\//, '');
          return {
            id: `gm:${rawId}`,
            raw_id: rawId,
            name: formatGeminiName(rawId, m.displayName),
            tag: 'Gemini',
          };
        });

      const priority = [
        'gemini-3.5-pro',
        'gemini-3.5-flash',
        'gemini-3.5-flash-lite',
        'gemini-3-pro',
        'gemini-3-flash',
        'gemini-2.5-pro',
        'gemini-2.5-flash',
      ];
      chatModels.sort((a, b) => {
        const score = (id: string) => {
          const exact = priority.indexOf(id);
          if (exact !== -1) return exact;
          const pref = priority.findIndex(p => id.startsWith(p));
          if (pref !== -1) return pref + 20;
          return 999;
        };
        return score(a.raw_id) - score(b.raw_id);
      });

      // Deduplicate by friendly name so preview aliases don't clutter the picker
      const seenNames = new Set<string>();
      const unique: GeminiModelOption[] = [];
      for (const m of chatModels) {
        const key = m.name.toLowerCase();
        if (seenNames.has(key)) continue;
        seenNames.add(key);
        unique.push(m);
        if (unique.length >= 6) break;
      }
      if (unique.length > 0) {
        cachedLive = { at: Date.now(), models: unique };
        return unique;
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
