'use strict';

/**
 * Google PageSpeed Insights (Leadzaro V2, ADR 0019): the mobile performance
 * score of a business's homepage, as evidence for a "slow on phones"
 * opportunity. Optional: off unless PAGESPEED_API_KEY is set. The API is
 * free with a key (daily quota applies). Never throws.
 */

const ENDPOINT = 'https://www.googleapis.com/pagespeedonline/v5/runPagespeed';

function configured() {
  return Boolean(process.env.PAGESPEED_API_KEY);
}

async function mobileScore(url, { timeoutMs = 45000 } = {}) {
  if (!configured()) return { ok: false, error: 'not configured' };
  let target;
  try {
    target = new URL(url);
    if (!['http:', 'https:'].includes(target.protocol)) return { ok: false, error: 'not a web address' };
  } catch {
    return { ok: false, error: 'not a web address' };
  }
  const query = new URLSearchParams({
    url: target.href, strategy: 'mobile', category: 'performance', key: process.env.PAGESPEED_API_KEY,
  });
  try {
    const res = await fetch(`${ENDPOINT}?${query}`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { ok: false, error: `PageSpeed returned ${res.status}` };
    const data = await res.json();
    const score = data?.lighthouseResult?.categories?.performance?.score;
    if (typeof score !== 'number') return { ok: false, error: 'no score returned' };
    const audits = data.lighthouseResult.audits || {};
    return {
      ok: true,
      score: Math.round(score * 100),
      largestPaint: audits['largest-contentful-paint']?.displayValue || null,
      checkedUrl: data.lighthouseResult.finalDisplayedUrl || target.href,
    };
  } catch (err) {
    return { ok: false, error: err?.name === 'TimeoutError' ? 'timed out' : 'request failed' };
  }
}

module.exports = { configured, mobileScore };
