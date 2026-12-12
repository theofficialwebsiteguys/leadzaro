'use strict';

const dns = require('node:dns').promises;
const { registrableDomain, toE164 } = require('../sales/salesCommon');
const { crawlSite, mergeFacts } = require('./crawler');
const { classifySocialUrl, nameResemblance } = require('./socialProfiles');
const { emailsIn, judgeEmail } = require('./extract');
const { COST_MICROS } = require('../../core/integrations/search/searchAdapter');

/**
 * The research engine (V2, LEADZARO_V2_PLAN.md §5). It takes the facts a
 * search gave us about one business and finds ways to reach it, cheapest
 * source first, stopping when there is enough to act on:
 *
 *   1. the Google listing (phone, website)
 *   2. the business's own website (crawler)
 *   3. web search, only for what is still missing, at most `maxQueries`
 *   4. identity matching: confirmed / likely / possible
 *   5. free email checks (MX records)
 *
 * Pure orchestration: no database. `spend(provider, operation, costMicros)`
 * is asked before every paid call and returns false when a budget is used
 * up. The job (researchService) and the benchmark share this function.
 */

const RANK = { confirmed: 3, likely: 2, possible: 1 };
const LOOKS = { strong: 2, partial: 1, none: 0 };
const SOCIAL_KINDS = ['facebook', 'instagram', 'tiktok', 'youtube', 'linkedin', 'x', 'yelp', 'linktree'];

const STATES = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY', 'district of columbia': 'DC',
};
const ABBREVIATIONS = new Set(Object.values(STATES));

function stateCode(state) {
  const s = String(state || '').trim();
  if (ABBREVIATIONS.has(s.toUpperCase())) return s.toUpperCase();
  return STATES[s.toLowerCase()] || null;
}

// Sites that describe businesses rather than belonging to one: never taken as the official website.
const DIRECTORIES = /(^|\.)(yelp|bbb|yellowpages|mapquest|manta|chamberofcommerce|nextdoor|angi|angieslist|homeadvisor|thumbtack|houzz|porch|bizapedia|opencorporates|google|apple|tripadvisor|doordash|grubhub|ubereats|seamless|menupages|allmenus|birdeye|buildzoom|groupon|foursquare|citysearch|superpages|local|dexknows|waze|pinterest|reddit|indeed|glassdoor|ziprecruiter|bloomberg|dnb|zoominfo|wikipedia|alignable|expertise|threebestrated|bark|booksy|vagaro|styleseat|fresha|mindbodyonline|restaurantji|sirved|zmenu|menuweb|cylex|hotfrog|brownbook|ezlocal|merchantcircle|showmelocal|n49|chamberorganizer|bestprosintown|loc8nearme|storeboard|yellowbook|whitepages|spokeo|facebook|instagram|tiktok|youtube|linkedin|twitter|x|linktr|yelp-support|slicelife|toasttab|order|square|weedmaps|leafly|dutchie|iheartjane)\.[a-z.]+$/i;

/** Adds or strengthens a candidate (one per kind + value). */
function addCandidate(list, c) {
  const existing = list.find((x) => x.kind === c.kind && x.value === c.value);
  if (!existing) { list.push(c); return; }
  if ((RANK[c.confidence] || 0) > (RANK[existing.confidence] || 0)) Object.assign(existing, c, { details: { ...existing.details, ...c.details } });
}

function emailConfidenceOnSite(e) {
  if (e.sameDomain) return 'confirmed';
  if (e.freeProvider) return 'likely';
  return 'possible';
}

async function mxCheck(domain, cache) {
  if (cache.has(domain)) return cache.get(domain);
  const withTimeout = (p) => Promise.race([p, new Promise((_, rej) => { setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEOUT' })), 3000); })]);
  const check = (async () => {
    try {
      const records = await withTimeout(dns.resolveMx(domain));
      if (records.length) return 'mx_ok';
    } catch (err) {
      if (!['ENOTFOUND', 'ENODATA'].includes(err.code)) return 'unverified';
      if (err.code === 'ENOTFOUND') return 'no_mx';
    }
    // No MX record: mail falls back to the domain's own address (RFC 5321 §5.1).
    try {
      const a = await withTimeout(dns.resolve4(domain));
      return a.length ? 'mx_ok' : 'no_mx';
    } catch (err) {
      return ['ENOTFOUND', 'ENODATA'].includes(err.code) ? 'no_mx' : 'unverified';
    }
  })();
  cache.set(domain, check);
  return check;
}

/** Text that places a search result somewhere else (a different state's ZIP line). */
function otherState(text, ourCode) {
  if (!ourCode) return false;
  const codes = [...String(text || '').matchAll(/\b([A-Z]{2})\s+\d{5}\b/g)].map((m) => m[1]).filter((c) => ABBREVIATIONS.has(c));
  return codes.length > 0 && !codes.includes(ourCode);
}

function placeMatch(text, facts, siteDomain) {
  const t = String(text || '').toLowerCase();
  const phone = String(facts.phone || '').replace(/\D/g, '').slice(-7);
  if (phone.length === 7 && t.replace(/\D/g, '').includes(phone)) return 'phone';
  if (siteDomain && t.includes(siteDomain)) return 'domain';
  if (facts.city && t.includes(String(facts.city).toLowerCase())) return 'city';
  return null;
}

/** Social, email and website candidates from one page of search results. */
function readSearchResults(results, facts, ctx, query) {
  const ourState = stateCode(facts.state);
  for (const r of results) {
    const text = `${r.title} ${r.snippet}`;
    if (otherState(text, ourState)) continue; // eslint-disable-line no-continue
    const where = placeMatch(text, facts, ctx.siteDomain);
    const social = classifySocialUrl(r.url);
    const byTitle = nameResemblance(r.title, facts.name);
    const byHandle = social ? nameResemblance(social.handle, facts.name) : 'none';
    const resemblance = LOOKS[byTitle] >= LOOKS[byHandle] ? byTitle : byHandle;
    let identity = null; // how sure we are this result is about this business
    if (where === 'phone' || where === 'domain') identity = 'confirmed';
    else if (resemblance === 'strong' && where === 'city') identity = 'likely';
    else if (resemblance === 'strong' || (resemblance === 'partial' && where === 'city')) identity = 'possible';

    if (social && identity && SOCIAL_KINDS.includes(social.kind) && !(social.kind === 'linkedin' && social.person)) {
      addCandidate(ctx.candidates, {
        kind: social.kind, value: social.url.toLowerCase(), url: social.url, label: social.handle ? `@${social.handle}` : null, source: 'search', sourceUrl: r.url, evidence: `${r.title} — ${r.snippet}`.slice(0, 500), confidence: identity, details: { query, match: where || 'name' },
      });
    }

    // Addresses written in the result itself (a directory or social page that lists the email).
    for (const e of emailsIn(text, text)) {
      const verdict = judgeEmail(e.email, e.context, ctx.siteDomain);
      if (!verdict.keep) continue; // eslint-disable-line no-continue
      let confidence = 'possible';
      if (identity === 'confirmed' || (identity === 'likely' && (verdict.sameDomain || verdict.freeProvider))) confidence = verdict.sameDomain ? 'confirmed' : 'likely';
      if (verdict.sameDomain && identity) confidence = 'confirmed';
      addCandidate(ctx.candidates, {
        kind: 'email', value: e.email, url: null, label: null, source: 'search', sourceUrl: r.url, evidence: `${r.title} — ${r.snippet}`.slice(0, 500), confidence, details: { query, sameDomain: verdict.sameDomain, freeProvider: verdict.freeProvider, match: where || 'name' },
      });
    }

    // An official website when Google listed none.
    if (!social && ctx.needWebsite && !ctx.websiteCandidate) {
      let host;
      try { host = new URL(r.url).hostname.toLowerCase(); } catch { continue; } // eslint-disable-line no-continue
      const domain = registrableDomain(host);
      if (!domain || DIRECTORIES.test(host)) continue; // eslint-disable-line no-continue
      const domainLooks = nameResemblance(domain.split('.')[0], facts.name);
      if (domainLooks === 'strong' && (where || resemblance === 'strong')) ctx.websiteCandidate = { url: `https://${host}/`, domain, confidence: where ? 'likely' : 'possible', evidence: `${r.title} — ${r.snippet}`.slice(0, 300) };
    }
  }
}

function strongest(candidates, kinds, min = 'likely') {
  return candidates.filter((c) => kinds.includes(c.kind) && (RANK[c.confidence] || 0) >= RANK[min] && !c.details?.noMx);
}

function websiteCandidates(crawl, merged, facts, source) {
  const list = [];
  for (const e of merged.emails) {
    list.push({
      kind: 'email', value: e.email, url: null, label: null, source, sourceUrl: e.pageUrl, evidence: e.context, confidence: emailConfidenceOnSite(e), details: { via: e.via, sameDomain: e.sameDomain, freeProvider: e.freeProvider, preferred: e.preferred },
    });
  }
  const byKind = {};
  for (const s of merged.socials) (byKind[s.kind] = byKind[s.kind] || []).push(s);
  for (const [kind, profiles] of Object.entries(byKind)) {
    if (!SOCIAL_KINDS.includes(kind)) continue; // eslint-disable-line no-continue
    for (const s of profiles) {
      if (kind === 'linkedin' && s.person) continue; // eslint-disable-line no-continue
      const looks = nameResemblance(s.handle, facts.name);
      // Linked from their own site: theirs if it resembles the name, or if it's the only one of its kind
      // and a visible link (a profile seen only in scripts can be a theme's or the designer's).
      let confidence = 'possible';
      if (looks !== 'none') confidence = 'confirmed';
      else if (profiles.length === 1 && s.via !== 'page_source') confidence = 'likely';
      list.push({
        kind, value: s.url.toLowerCase(), url: s.url, label: s.handle ? `@${s.handle}` : null, source, sourceUrl: s.pageUrl, evidence: `Linked from ${s.pageUrl}`, confidence, details: { via: s.via },
      });
    }
  }
  const form = merged.forms[0];
  if (form) {
    list.push({
      kind: 'contact_form', value: form.pageUrl.toLowerCase().replace(/\/$/, ''), url: form.pageUrl, label: form.provider ? `Contact form (${form.provider})` : 'Contact form', source, sourceUrl: form.pageUrl, evidence: `Form on ${form.pageUrl}`, confidence: 'confirmed', details: { hasCaptcha: Boolean(form.hasCaptcha), provider: form.provider, kind: form.kind },
    });
  }
  for (const p of merged.phones) {
    const e164 = toE164(p.phone);
    if (e164) {
      list.push({
        kind: 'phone', value: e164, url: `tel:${e164}`, label: p.phone, source, sourceUrl: p.pageUrl, evidence: `On ${p.pageUrl}`, confidence: 'confirmed', details: { via: p.via },
      });
    }
  }
  return list;
}

function websiteSummary(crawl, foundVia) {
  return {
    url: crawl.startUrl,
    finalUrl: crawl.finalUrl,
    status: crawl.status,
    secure: crawl.secure,
    siteDomain: crawl.siteDomain,
    pagesChecked: crawl.pages.filter((p) => p.ok).length,
    pages: crawl.pages,
    error: crawl.error,
    errorKind: crawl.errorKind,
    foundVia,
  };
}

/**
 * facts: { name, city, state, website, phone, category }
 * options: { search (provider from searchAdapter), spend, maxQueries }
 */
async function researchBusiness(facts, { search = null, spend = async () => true, maxQueries = 3 } = {}) {
  const steps = [];
  const ctx = {
    candidates: [], siteDomain: null, needWebsite: false, websiteCandidate: null,
  };
  let website = { status: 'none', url: null, foundVia: null };
  let merged = null;
  let costMicros = 0;
  const step = (key, status, summary, extra = {}) => steps.push({
    key, status, summary, at: new Date().toISOString(), ...extra,
  });

  // 1. The Google listing.
  const listedPhone = String(facts.phone || '').replace(/\D/g, '').length >= 10 ? toE164(facts.phone) : null;
  if (listedPhone) {
    addCandidate(ctx.candidates, {
      kind: 'phone', value: listedPhone, url: `tel:${listedPhone}`, label: facts.phone, source: 'google_places', sourceUrl: null, evidence: 'Google business listing', confidence: 'likely', details: {},
    });
  }

  // 2. Their website.
  const listedSocial = facts.website ? classifySocialUrl(facts.website) : null;
  if (listedSocial) {
    addCandidate(ctx.candidates, {
      kind: listedSocial.kind, value: listedSocial.url.toLowerCase(), url: listedSocial.url, label: `@${listedSocial.handle}`, source: 'google_places', sourceUrl: null, evidence: 'Listed as their website on Google', confidence: 'confirmed', details: {},
    });
    website = { status: 'social_only', url: facts.website, foundVia: 'places' };
    step('website', 'skipped', `Google lists a ${listedSocial.kind} page as their website, so there's no site to read.`);
  } else if (facts.website) {
    const startUrl = /^https?:\/\//i.test(facts.website) ? facts.website : `https://${facts.website}`;
    const crawl = await crawlSite(startUrl);
    website = websiteSummary(crawl, 'places');
    ctx.siteDomain = crawl.siteDomain || registrableDomain(startUrl);
    if (crawl.status === 'ok') {
      merged = mergeFacts(crawl.facts);
      websiteCandidates(crawl, merged, facts, 'website').forEach((c) => addCandidate(ctx.candidates, c));
      step('website', 'done', `Read ${website.pagesChecked} page${website.pagesChecked === 1 ? '' : 's'} on ${crawl.siteDomain}.`);
    } else {
      step('website', crawl.status === 'blocked' ? 'blocked' : 'failed', crawl.status === 'blocked' ? `${crawl.siteDomain || 'The site'} declines automated checks — trying search instead.` : `Couldn’t load the site (${crawl.error}).`);
    }
  } else {
    ctx.needWebsite = true;
    step('website', 'skipped', 'No website on the Google listing.');
  }

  // 3. Search, only for what's missing.
  const needEmail = () => !strongest(ctx.candidates, ['email']).length;
  const needSocial = (kind) => !strongest(ctx.candidates, [kind]).length;
  const queries = [];
  const q = (text) => text.replace(/\s+/g, ' ').trim();
  const where = [facts.city, stateCode(facts.state) || facts.state].filter(Boolean).join(' ');
  if (search?.configured && (needEmail() || needSocial('facebook') || needSocial('instagram') || ctx.needWebsite)) {
    queries.push({ key: 'general', text: q(`"${facts.name}" ${where}`) });
    queries.push({ key: 'email', text: q(`"${facts.name}" ${facts.city || ''} email`), when: needEmail });
    queries.push({ key: 'social', text: null, when: () => needSocial('facebook') || needSocial('instagram') });
  }
  let ran = 0;
  for (const query of queries) {
    if (ran >= maxQueries) break;
    if (query.when && !query.when()) continue; // eslint-disable-line no-continue
    let { text } = query;
    if (query.key === 'social') text = q(`site:${needSocial('facebook') ? 'facebook.com' : 'instagram.com'} "${facts.name}" ${facts.city || ''}`);
    const cost = COST_MICROS[search.provider] || 0;
    // eslint-disable-next-line no-await-in-loop
    if (!(await spend(search.provider, 'web_search', cost))) {
      step('search', 'budget', 'Search budget reached — skipped. Use the search links to look by hand.');
      break;
    }
    costMicros += cost;
    ran += 1;
    // eslint-disable-next-line no-await-in-loop
    const res = await search.search(text);
    if (!res.ok) { step('search', 'failed', `${res.error}`, { query: text }); continue; } // eslint-disable-line no-continue
    readSearchResults(res.results, facts, ctx, text);
    step('search', 'done', `Searched: ${text} (${res.results.length} results).`, { query: text, provider: search.provider });

    // An official website found by search is read like any other.
    if (ctx.websiteCandidate && !ctx.websiteCandidate.crawled) {
      ctx.websiteCandidate.crawled = true;
      // eslint-disable-next-line no-await-in-loop
      const crawl = await crawlSite(ctx.websiteCandidate.url);
      if (crawl.status === 'ok') {
        ctx.siteDomain = crawl.siteDomain;
        website = { ...websiteSummary(crawl, 'search'), confidence: ctx.websiteCandidate.confidence, evidence: ctx.websiteCandidate.evidence };
        merged = mergeFacts(crawl.facts);
        // Facts from a site we only *think* is theirs are one level less certain.
        websiteCandidates(crawl, merged, facts, 'search').forEach((c) => addCandidate(ctx.candidates, { ...c, confidence: ctx.websiteCandidate.confidence === 'likely' ? (c.confidence === 'confirmed' ? 'likely' : 'possible') : 'possible', details: { ...c.details, websiteFoundBySearch: true } }));
        step('website', 'done', `Found a likely website by search (${crawl.siteDomain}) and read ${website.pagesChecked} page${website.pagesChecked === 1 ? '' : 's'}.`);
      }
    }
  }
  if (!search?.configured && (needEmail() || needSocial('facebook'))) step('search', 'skipped', 'Web search isn’t set up, so only their website was checked.');

  // 5. Free email checks.
  const mxCache = new Map();
  for (const c of ctx.candidates.filter((x) => x.kind === 'email')) {
    const domain = c.value.split('@')[1];
    // eslint-disable-next-line no-await-in-loop
    const mx = await mxCheck(domain, mxCache);
    c.verification = mx;
    if (mx === 'no_mx') c.details = { ...c.details, noMx: true };
  }

  // Outcome.
  const found = (kind) => strongest(ctx.candidates, [kind]);
  const counts = {};
  for (const kind of ['email', 'phone', 'facebook', 'instagram', 'contact_form', 'tiktok', 'yelp']) counts[kind] = found(kind).length;
  const contactable = Boolean(counts.email || counts.facebook || counts.instagram || counts.contact_form);
  const toReview = ctx.candidates.filter((c) => ['email', 'facebook', 'instagram'].includes(c.kind) && c.confidence !== 'confirmed');
  const parts = [];
  if (counts.email) parts.push(`email ${found('email')[0].value}`);
  if (counts.facebook) parts.push('Facebook page');
  if (counts.instagram) parts.push('Instagram');
  if (counts.contact_form) parts.push('a contact form');
  const summary = contactable ? `Found ${parts.join(', ')}.${toReview.length ? ` ${toReview.length} finding${toReview.length === 1 ? '' : 's'} to confirm.` : ''}` : `No way to contact them was found automatically.${toReview.length ? ` ${toReview.length} possible match${toReview.length === 1 ? '' : 'es'} to check.` : ''}`;

  return {
    website,
    candidates: ctx.candidates,
    signals: merged?.signals || null,
    jsonLd: merged?.jsonLd || null,
    title: merged?.title || null,
    excerpt: merged?.excerpt || null,
    searched: Boolean(search?.configured) && ran > 0,
    steps,
    costMicros,
    outcome: {
      contactable, counts, needsReview: toReview.length > 0, summary, queries: ran,
    },
  };
}

module.exports = { researchBusiness, stateCode };
