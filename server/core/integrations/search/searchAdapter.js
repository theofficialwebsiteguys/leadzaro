'use strict';

/**
 * Web search providers for the research engine (V2, plan §5 step 3).
 *
 * The provider is chosen by SEARCH_PROVIDER: 'brave' (BRAVE_SEARCH_API_KEY),
 * 'serper' (SERPER_API_KEY) or 'disabled' (the default when no key is set).
 *
 * search() never throws. It returns { ok, provider, results: [{ title, url,
 * snippet }], error? }. These are fixed, trusted API hosts, so this code
 * doesn't need safeFetch. Callers record the cost before calling (see
 * core/usage).
 */

// Estimated cost per request, in micro-dollars (see LEADZARO_V2_PLAN.md §10).
const COST_MICROS = { brave: 5000, serper: 1000, disabled: 0 };
const TIMEOUT_MS = 8000;

function clean(text, max = 400) {
  return String(text || '').replace(/<[^>]+>/g, '').replace(/&quot;/g, '"').replace(/&#39;/g, '\'').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim().slice(0, max);
}

class DisabledSearch {
  constructor() { this.provider = 'disabled'; this.configured = false; }

  // eslint-disable-next-line class-methods-use-this
  async search() {
    return {
      ok: false, provider: 'disabled', results: [], error: 'No search provider is configured.',
    };
  }
}

class BraveSearch {
  constructor(key) { this.key = key; this.provider = 'brave'; this.configured = true; }

  async search(query, { count = 10 } = {}) {
    try {
      const url = `https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: String(count), country: 'us', search_lang: 'en' })}`;
      const res = await fetch(url, { headers: { Accept: 'application/json', 'X-Subscription-Token': this.key }, signal: AbortSignal.timeout(TIMEOUT_MS) });
      if (!res.ok) {
        return {
          ok: false, provider: this.provider, results: [], error: `Brave answered ${res.status}`, status: res.status,
        };
      }
      const data = await res.json();
      const results = (data?.web?.results || []).map((r) => ({
        title: clean(r.title, 200), url: r.url, snippet: clean([r.description, ...(r.extra_snippets || [])].join(' … '), 600),
      }));
      return { ok: true, provider: this.provider, results };
    } catch (err) {
      return {
        ok: false, provider: this.provider, results: [], error: err?.name === 'TimeoutError' ? 'Search timed out' : 'Search failed',
      };
    }
  }
}

class SerperSearch {
  constructor(key) { this.key = key; this.provider = 'serper'; this.configured = true; }

  async search(query, { count = 10 } = {}) {
    try {
      const res = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-API-KEY': this.key },
        body: JSON.stringify({ q: query, gl: 'us', hl: 'en', num: count }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        return {
          ok: false, provider: this.provider, results: [], error: `Serper answered ${res.status}`, status: res.status,
        };
      }
      const data = await res.json();
      const results = (data?.organic || []).map((r) => ({ title: clean(r.title, 200), url: r.link, snippet: clean(r.snippet, 600) }));
      return { ok: true, provider: this.provider, results };
    } catch (err) {
      return {
        ok: false, provider: this.provider, results: [], error: err?.name === 'TimeoutError' ? 'Search timed out' : 'Search failed',
      };
    }
  }
}

/** The configured provider; `name` overrides SEARCH_PROVIDER (the benchmark uses it to compare providers). */
function getSearchProvider(name = null) {
  const wanted = (name || process.env.SEARCH_PROVIDER || '').toLowerCase()
    || (process.env.BRAVE_SEARCH_API_KEY ? 'brave' : (process.env.SERPER_API_KEY ? 'serper' : 'disabled'));
  if (wanted === 'brave' && process.env.BRAVE_SEARCH_API_KEY) return new BraveSearch(process.env.BRAVE_SEARCH_API_KEY);
  if (wanted === 'serper' && process.env.SERPER_API_KEY) return new SerperSearch(process.env.SERPER_API_KEY);
  return new DisabledSearch();
}

module.exports = { getSearchProvider, COST_MICROS };
