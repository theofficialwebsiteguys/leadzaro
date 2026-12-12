'use strict';

const { fetchPublicPage } = require('../../core/security/safeFetch');
const { registrableDomain } = require('../sales/salesCommon');
const { extractPage, emailRank } = require('./extract');

/**
 * Reading a business's own website for contact details (V2 research engine,
 * plan §5 step 2).
 *
 * The crawl is bounded:
 *  - limits on pages, bytes and total time
 *  - robots.txt is honoured
 *  - same-site pages only
 *  - every fetch goes through safeFetch (the SSRF guard)
 *
 * When a site refuses automated access (403, 429 or a bot challenge),
 * that refusal is respected and reported as "blocked". The site is never
 * evaded; the research engine falls back to search and the manual path.
 */

const MAX_PAGES = 8;
const TOTAL_BUDGET_MS = 20000;
const GUESSED_PATHS = ['/contact', '/contact-us', '/about', '/about-us', '/privacy-policy'];

/** Minimal robots.txt reading: the Disallow rules for "*" (and for us). */
function parseRobots(text) {
  const rules = [];
  let applies = false;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    const m = /^(user-agent|disallow|allow)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue; // eslint-disable-line no-continue
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === 'user-agent') applies = value === '*' || /leadzaro/i.test(value);
    else if (applies && field === 'disallow' && value) rules.push({ allow: false, path: value });
    else if (applies && field === 'allow' && value) rules.push({ allow: true, path: value });
  }
  return rules;
}

function allowedByRobots(rules, pathname) {
  // Longest matching rule wins (as major crawlers do); '*' and '$' are treated literally except a trailing '*'.
  let best = null;
  for (const r of rules) {
    const p = r.path.replace(/\*$/, '');
    if (pathname.startsWith(p) && (!best || p.length > best.path.length)) best = { ...r, path: p };
  }
  return !best || best.allow;
}

function isBlocked(page) {
  return !page.ok && (page.status === 403 || page.status === 429 || page.status === 503);
}

/**
 * Reads up to MAX_PAGES pages of a site. Returns
 * { status: ok|blocked|failed|disallowed, finalUrl, siteDomain, secure, pages[], facts[], error, errorKind }.
 */
async function crawlSite(startUrl, { maxPages = MAX_PAGES, budgetMs = TOTAL_BUDGET_MS } = {}) {
  const started = Date.now();
  const timeLeft = () => budgetMs - (Date.now() - started);
  const out = {
    status: 'failed', startUrl, finalUrl: null, siteDomain: null, secure: null, pages: [], facts: [], error: null, errorKind: null,
  };

  const home = await fetchPublicPage(startUrl, { timeoutMs: 8000 });
  out.pages.push({
    url: home.url, ok: home.ok, status: home.status || null, error: home.ok ? null : home.error, type: 'home',
  });
  if (!home.ok) {
    out.status = isBlocked(home) ? 'blocked' : 'failed';
    out.error = isBlocked(home) ? `The site declined an automated check (${home.status}).` : home.error;
    out.errorKind = home.kind || null;
    return out;
  }
  out.finalUrl = home.url;
  out.secure = home.url.startsWith('https://');
  out.siteDomain = registrableDomain(home.url);
  const homeFacts = extractPage(home.body, home.url, out.siteDomain);
  out.facts.push(homeFacts);

  // robots.txt: one small request; when it can't be read, the usual assumption is "allowed".
  let rules = [];
  if (timeLeft() > 3000) {
    const robots = await fetchPublicPage(new URL('/robots.txt', home.url).href, { timeoutMs: 4000, maxBytes: 100000 });
    if (robots.ok && /text\/plain/i.test(robots.contentType || 'text/plain')) rules = parseRobots(robots.body);
  }

  const queue = homeFacts.links.filter((l) => l.url.replace(/\/$/, '') !== home.url.replace(/\/$/, ''));
  if (!queue.some((l) => l.type === 'contact')) {
    for (const path of GUESSED_PATHS) {
      const url = new URL(path, home.url).href;
      if (!queue.some((q) => q.url.replace(/\/$/, '') === url)) queue.push({ url, score: 1, type: 'guess', guessed: true });
    }
  }

  const strongEmail = () => out.facts.some((f) => f.emails.some((e) => e.sameDomain && (e.via === 'mailto' || e.preferred || e.via === 'jsonld')));
  const hasSocial = () => out.facts.some((f) => f.socials.some((s) => ['facebook', 'instagram'].includes(s.kind)));
  const hasForm = () => out.facts.some((f) => f.forms.length);
  const seen = new Set([home.url.replace(/\/$/, '')]);

  for (const link of queue) {
    if (out.pages.length >= maxPages || timeLeft() < 2000) break;
    // Enough to act on: an email on their own domain plus a social profile (or a form).
    if (strongEmail() && (hasSocial() || hasForm())) break;
    const key = link.url.replace(/\/$/, '');
    if (seen.has(key)) continue; // eslint-disable-line no-continue
    seen.add(key);
    let pathname;
    try { pathname = new URL(link.url).pathname; } catch { continue; } // eslint-disable-line no-continue
    if (!allowedByRobots(rules, pathname)) {
      out.pages.push({
        url: link.url, ok: false, status: null, error: 'Disallowed by robots.txt', type: link.type,
      });
      continue; // eslint-disable-line no-continue
    }
    // A guessed address is only tried while nothing better has been read.
    if (link.guessed && out.facts.length > 1) continue; // eslint-disable-line no-continue
    // eslint-disable-next-line no-await-in-loop
    const page = await fetchPublicPage(link.url, { timeoutMs: Math.min(6000, timeLeft()), maxBytes: 800000 });
    if (link.guessed && !page.ok && page.status === 404) continue; // eslint-disable-line no-continue
    out.pages.push({
      url: page.url, ok: page.ok, status: page.status || null, error: page.ok ? null : page.error, type: link.type,
    });
    if (page.ok && /html/i.test(page.contentType || 'text/html')) out.facts.push(extractPage(page.body, page.url, out.siteDomain));
  }

  out.status = 'ok';
  return out;
}

/** Merges the facts from every page of a crawl into one list per kind. */
function mergeFacts(facts) {
  const emails = new Map();
  const socials = new Map();
  const phones = new Map();
  const forms = [];
  const signals = {
    viewport: false, builders: new Set(), booking: new Set(), ordering: new Set(), ecommerce: new Set(), copyrightYear: null, jsRendered: false, generator: null,
  };
  for (const f of facts) {
    for (const e of f.emails) if (!emails.has(e.email) || emailRank(e) > emailRank(emails.get(e.email))) emails.set(e.email, e);
    for (const s of f.socials) if (!socials.has(s.url)) socials.set(s.url, s);
    for (const p of f.phones) phones.set(p.phone.replace(/\D/g, ''), { ...p, pageUrl: f.pageUrl });
    for (const form of f.forms) forms.push(form);
    signals.viewport = signals.viewport || f.signals.viewport;
    f.signals.builders.forEach((b) => signals.builders.add(b));
    f.signals.booking.forEach((b) => signals.booking.add(b));
    f.signals.ordering.forEach((b) => signals.ordering.add(b));
    f.signals.ecommerce.forEach((b) => signals.ecommerce.add(b));
    if (f.signals.copyrightYear && (!signals.copyrightYear || f.signals.copyrightYear > signals.copyrightYear)) signals.copyrightYear = f.signals.copyrightYear;
    signals.generator = signals.generator || f.signals.generator;
  }
  signals.jsRendered = Boolean(facts[0]?.signals.jsRendered);
  // A contact page's form is the one to open; otherwise the first form found.
  forms.sort((a, b) => Number(/contact|quote|estimate/i.test(b.pageUrl)) - Number(/contact|quote|estimate/i.test(a.pageUrl)));
  return {
    emails: [...emails.values()].sort((a, b) => emailRank(b) - emailRank(a)),
    socials: [...socials.values()],
    phones: [...phones.values()],
    forms,
    jsonLd: facts.find((f) => f.jsonLd?.name)?.jsonLd || null,
    title: facts[0]?.title || null,
    excerpt: facts[0]?.excerpt || null,
    signals: {
      ...signals, builders: [...signals.builders], booking: [...signals.booking], ordering: [...signals.ordering], ecommerce: [...signals.ecommerce],
    },
  };
}

module.exports = {
  crawlSite, mergeFacts, parseRobots, allowedByRobots,
};
