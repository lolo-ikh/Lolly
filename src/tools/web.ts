import { defineTool } from './schema.ts';

const MAX_RESPONSE_BYTES = 1_200_000;
const DEFAULT_TIMEOUT = 9_000;

function htmlToText(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = decodeEntities(titleMatch?.[1] ?? '').replace(/\s+/g, ' ').trim();
  const body = html
    .replace(/<(script|style|noscript|svg|head|iframe|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ');
  return {
    title,
    text: decodeEntities(body).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim(),
  };
}

function decodeEntities(text: string): string {
  return text
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, code: string) => {
      const value = Number(code);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : ' ';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, code: string) => {
      const value = parseInt(code, 16);
      return value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : ' ';
    });
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n... [truncated ${text.length - max} chars]`;
}

async function fetchGuarded(url: string, init: RequestInit = {}): Promise<{ text: string; status: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TIMEOUT);
  const signal = init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal;
  try {
    const res = await fetch(url, { ...init, signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader = res.body?.getReader();
    if (!reader) return { text: await res.text(), status: res.status };
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('response exceeded 1.2 MB');
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { text: new TextDecoder().decode(merged), status: res.status };
  } finally {
    clearTimeout(timer);
  }
}

interface SearchHit {
  title: string;
  url: string;
  snippet: string;
}

function formatHits(hits: SearchHit[], query: string, source: string): string {
  if (!hits.length) return `No web results for "${query}" (${source}).`;
  return `${source} results for "${query}" (${hits.length}):\n` + hits
    .slice(0, 8)
    .map((hit, i) => `${i + 1}. ${hit.title || hit.url}\n   ${hit.url}\n   ${hit.snippet}`)
    .join('\n');
}

async function searchSearx(query: string, limit: number): Promise<SearchHit[] | null> {
  const base = process.env.LOLLY_SEARX_URL?.trim();
  if (!base) return null;
  try {
    const url = new URL(base);
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'json');
    const { text } = await fetchGuarded(url.toString());
    const data = JSON.parse(text) as { results?: Array<{ title?: string; url?: string; content?: string }> };
    return (data.results ?? []).slice(0, limit).map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: clip(String(r.content ?? '').replace(/\s+/g, ' '), 320),
    })).filter((r) => r.url);
  } catch {
    return null;
  }
}

async function searchTavily(query: string, limit: number): Promise<SearchHit[] | null> {
  const key = process.env.LOLLY_TAVILY_KEY?.trim();
  if (!key) return null;
  try {
    const { text } = await fetchGuarded('https://api.tavily.com/search', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: key, query, max_results: limit }),
    });
    const data = JSON.parse(text) as { results?: Array<{ title?: string; url?: string; content?: string }> };
    return (data.results ?? []).slice(0, limit).map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: clip(String(r.content ?? '').replace(/\s+/g, ' '), 320),
    })).filter((r) => r.url);
  } catch {
    return null;
  }
}

async function searchBrave(query: string, limit: number): Promise<SearchHit[] | null> {
  const key = process.env.LOLLY_BRAVE_KEY?.trim();
  if (!key) return null;
  try {
    const url = new URL('https://api.search.brave.com/res/v1/web/search');
    url.searchParams.set('q', query);
    url.searchParams.set('count', String(limit));
    const { text } = await fetchGuarded(url.toString(), {
      headers: { 'X-Subscription-Token': key, Accept: 'application/json' },
    });
    const data = JSON.parse(text) as { web?: { results?: Array<{ title?: string; url?: string; description?: string }> } };
    return (data.web?.results ?? []).slice(0, limit).map((r) => ({
      title: String(r.title ?? ''),
      url: String(r.url ?? ''),
      snippet: clip(String(r.description ?? '').replace(/\s+/g, ' '), 320),
    })).filter((r) => r.url);
  } catch {
    return null;
  }
}

async function searchDuckDuckGo(query: string, limit: number): Promise<SearchHit[] | null> {
  try {
    const url = new URL('https://html.duckduckgo.com/html/');
    url.searchParams.set('q', query);
    const { text } = await fetchGuarded(url.toString(), {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LollyLocalAgent/0.1)' },
    });
    const hits: SearchHit[] = [];
    const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRe = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;
    const links = [...text.matchAll(re)];
    const snippets = [...text.matchAll(snippetRe)];
    for (let i = 0; i < Math.min(links.length, limit); i++) {
      const link = links[i];
      let target = decodeEntities(link?.[1] ?? '');
      const uddg = /uddg=([^&]+)/.exec(target);
      if (uddg?.[1]) {
        try { target = decodeURIComponent(uddg[1]); } catch { /* keep raw */ }
      }
      if (!/^https?:\/\//i.test(target)) continue;
      hits.push({
        title: htmlToText(link?.[2] ?? '').text,
        url: target,
        snippet: clip(htmlToText(snippets[i]?.[1] ?? '').text, 320),
      });
    }
    return hits.length ? hits : null;
  } catch {
    return null;
  }
}

export type WebSearchArgs = { query: string; limit: number; engine: string };

export const webSearchTool = defineTool<WebSearchArgs>({
  name: 'web_search',
  description:
    'Search the public web for current documentation, API details, or facts. Uses local SearXNG or configured Brave/Tavily keys when available, with a DuckDuckGo fallback. Returns compact titles, URLs, and snippets; use web_fetch to read a result in full.',
  parameters: {
    query: { type: 'string', description: 'Search query.', required: true },
    limit: { type: 'number', description: 'Max results (default 5, max 8).', required: false, default: 5 },
    engine: {
      type: 'string',
      description: 'Optional provider: auto, searx, tavily, brave, or ddg.',
      required: false,
      default: 'auto',
    },
  },
  async execute(args) {
    const query = String(args.query ?? '').trim();
    if (!query) throw new Error('query must not be empty');
    const limit = Math.max(1, Math.min(8, Math.floor(args.limit || 5)));
    const engine = String(args.engine || 'auto').toLowerCase();
    const providers: Array<[string, () => Promise<SearchHit[] | null>]> = [
      ['searx', () => searchSearx(query, limit)],
      ['tavily', () => searchTavily(query, limit)],
      ['brave', () => searchBrave(query, limit)],
      ['ddg', () => searchDuckDuckGo(query, limit)],
    ];
    const ordered = engine === 'auto' ? providers : providers.filter(([name]) => name === engine);
    for (const [name, run] of ordered) {
      const hits = await run();
      if (hits && hits.length) return formatHits(hits, query, name);
    }
    return `Web search unavailable for "${query}". Lolly is offline or no search provider responded. Optional: run a local SearXNG instance and set LOLLY_SEARX_URL, or set LOLLY_BRAVE_KEY / LOLLY_TAVILY_KEY in .env.`;
  },
});

function isBlockedHost(hostname: string): boolean {
  if (process.env.LOLLY_ALLOW_LOCAL_FETCH === '1') return false;
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host === '::1') return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) return true;
  if (/^169\.254\./.test(host) || /^0\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(host)) return true;
  return false;
}

export type WebFetchArgs = { url: string; maxChars: number };

export const webFetchTool = defineTool<WebFetchArgs>({
  name: 'web_fetch',
  description:
    'Fetch a public web page and extract readable text (HTML tags/scripts stripped, truncated). Blocked on private/local addresses for safety.',
  parameters: {
    url: { type: 'string', description: 'Full http(s) URL to read.', required: true },
    maxChars: { type: 'number', description: 'Max characters to return (default 6000, max 20000).', required: false, default: 6000 },
  },
  async execute(args) {
    const raw = String(args.url ?? '').trim();
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error('Provide a full URL, e.g. https://example.com/docs');
    }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http and https URLs are supported.');
    if (isBlockedHost(url.hostname)) throw new Error(`Refusing to fetch private/local host "${url.hostname}".`);
    const max = Math.max(500, Math.min(20_000, Math.floor(args.maxChars || 6_000)));

    const { text } = await fetchGuarded(url.toString(), {
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; LollyLocalAgent/0.1)' },
    });
    const isHtml = /<html|<body|<div|<p[\s>]|<title/i.test(text.slice(0, 4_000));
    const parsed = isHtml ? htmlToText(text) : { title: '', text: decodeEntities(text) };
    const body = clip(parsed.text.replace(/\s+/g, ' ').slice(0, max * 2), max);
    return `URL: ${url.toString()}${parsed.title ? `\nTitle: ${parsed.title}` : ''}\n\n${body || '(empty page)'}`;
  },
});
