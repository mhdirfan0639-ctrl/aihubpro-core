// Web search for the chat page's Research switch. One free provider (Tavily, free plan, no payment
// method). The question text is sent to that provider; nothing else is.
const MAX_QUERY = 400;

export class SearchError extends Error {
  constructor(code, message, status) { super(message); this.code = code; this.status = status; }
}

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
function safeUrl(u) {
  try { const x = new URL(String(u)); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null; } catch { return null; }
}

/** Run one basic search. Returns up to maxResults cleaned results: { n, title, url, snippet }. */
export async function webSearch({ query, key, fetchImpl = fetch, url = 'https://api.tavily.com/search', maxResults = 5, timeoutMs = 20000 }) {
  const q = clip(query, MAX_QUERY);
  if (!q) throw new SearchError('bad_query', 'The question is empty.', 400);
  if (!key) throw new SearchError('search_not_configured', 'Research is not set up yet. Run: node tools\\set-search-key.mjs', 503);
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({ query: q, search_depth: 'basic', max_results: maxResults, include_answer: false, include_images: false, include_raw_content: false }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new SearchError('search_unreachable', `The web search service could not be reached (${err?.cause?.code ?? err.name}).`, 502);
  }
  if (res.status === 401 || res.status === 403) throw new SearchError('search_auth_failed', 'The web search service refused the saved key. Run: node tools\\set-search-key.mjs', 502);
  if (res.status === 429 || res.status === 432 || res.status === 433) throw new SearchError('search_quota_exhausted', 'The free web search allowance is used up or rate-limited for now. Ask again without Research, or try later.', 429);
  if (!res.ok) throw new SearchError('search_failed', `The web search service answered with an error (${res.status}).`, 502);
  let data;
  try { data = await res.json(); } catch { throw new SearchError('search_failed', 'The web search service sent an unreadable answer.', 502); }
  const results = [];
  for (const r of Array.isArray(data?.results) ? data.results : []) {
    const href = safeUrl(r?.url);
    const snippet = clip(r?.content, 1500);
    if (!href || !snippet) continue;                     // drop anything that is not a normal web link with text
    results.push({ n: results.length + 1, title: clip(r?.title, 200) || href, url: href, snippet });
    if (results.length >= maxResults) break;
  }
  return { query: q, results };
}
