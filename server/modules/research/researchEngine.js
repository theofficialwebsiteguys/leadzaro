'use strict';

const dns = require('node:dns').promises;
const { registrableDomain, toE164 } = require('../sales/salesCommon');
const { crawlSite, mergeFacts } = require('./crawler');
const { classifySocialUrl, nameResemblance } = require('./socialProfiles');
const { judgeEmail } = require('./extract');

/**
 * The research engine (V2, LEADZARO_V2_PLAN.md §5). It takes the facts a
 * search gave us about one business and finds ways to reach it, cheapest
 * source first, stopping when there is enough to act on:
 *
 *   1. the Google listing (phone, website)
 *   2. the business's own website (crawler)
 *   3. the public business list (free open data, ADR 0023), only for what
 *      is still missing; its findings always wait for a person to check them
 *   4. free email checks (MX records)
 *
 * Everything here is free. Pure orchestration, no database: the job
 * (researchService) and the benchmark pass in the list lookup.
 */

const RANK = { confirmed: 3, likely: 2, possible: 1 };
const SOCIAL_KINDS = ['facebook', 'instagram', 'tiktok', 'youtube', 'linkedin', 'x', 'yelp', 'linktree'];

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

/**
 * Social pages, emails and a website from entries on the public business
 * list. Never "confirmed", however good the match: a person checks first.
 * Only fills gaps, or backs up something already found elsewhere.
 */
function readListMatches(matches, facts, ctx, { needEmail, needSocial }) {
  const gaps = { email: needEmail() && !facts.email, facebook: needSocial('facebook') && !facts.facebookUrl, instagram: needSocial('instagram') };
  const wanted = (kind, value) => (kind in gaps ? gaps[kind] : true) || ctx.candidates.some((c) => c.kind === kind && c.value === value);
  for (const { place, confidence, match, why } of matches) {
    const details = { match, listedName: place.name };
    const listedSites = (place.websites || []).filter((url) => !classifySocialUrl(url));
    for (const url of [...(place.socials || []), ...(place.websites || [])]) {
      const social = classifySocialUrl(url);
      if (!social || !SOCIAL_KINDS.includes(social.kind) || social.person) continue; // eslint-disable-line no-continue
      const value = social.url.toLowerCase();
      if (!wanted(social.kind, value)) continue; // eslint-disable-line no-continue
      addCandidate(ctx.candidates, {
        kind: social.kind, value, url: social.url, label: /^\d+$/.test(social.handle) ? place.name : `@${social.handle}`, source: 'open_data', sourceUrl: null, evidence: why, confidence, details,
      });
    }
    for (const email of place.emails || []) {
      const verdict = judgeEmail(email, '', ctx.siteDomain || registrableDomain(listedSites[0] || ''));
      if (!verdict.keep || !wanted('email', email)) continue; // eslint-disable-line no-continue
      // An address at some other company's domain may belong to a franchise, an agent or an old owner.
      const own = verdict.sameDomain || verdict.freeProvider;
      addCandidate(ctx.candidates, {
        kind: 'email', value: email, url: null, label: null, source: 'open_data', sourceUrl: null, evidence: why, confidence: own ? confidence : 'possible', details: { ...details, sameDomain: verdict.sameDomain, freeProvider: verdict.freeProvider, preferred: verdict.preferred },
      });
    }
    // A website when Google lists none.
    if (ctx.needWebsite && !ctx.websiteCandidate && confidence === 'likely') {
      for (const raw of listedSites) {
        let host = null;
        try { host = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase(); } catch { /* not a link */ }
        if (host && registrableDomain(host) && !DIRECTORIES.test(host)) {
          ctx.websiteCandidate = { url: `https://${host}/`, evidence: why };
          break;
        }
      }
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
 * facts: { name, city, state, website, phone, category, email, facebookUrl, position }
 * lookup(facts): finds the business on the public business list and returns
 * { status, matches } (openPlacesService.lookup); null to skip that step.
 */
async function researchBusiness(facts, { lookup = null } = {}) {
  const steps = [];
  const ctx = {
    candidates: [], siteDomain: null, needWebsite: false, websiteCandidate: null,
  };
  let website = { status: 'none', url: null, foundVia: null };
  let merged = null;
  const step = (key, status, summary, extra = {}) => steps.push({
    key, status, summary, at: new Date().toISOString(), ...extra,
  });

  // Started now so it runs while their website is being read (its area may still be loading).
  const listed = lookup ? Promise.resolve().then(() => lookup(facts)).catch(() => ({ status: 'unavailable', matches: [] })) : null;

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
      step('website', crawl.status === 'blocked' ? 'blocked' : 'failed', crawl.status === 'blocked' ? `${crawl.siteDomain || 'The site'} declines automated checks.` : `Couldn’t load the site (${crawl.error}).`);
    }
  } else {
    ctx.needWebsite = true;
    step('website', 'skipped', 'No website on the Google listing.');
  }

  // 3. The public business list, for what's still missing.
  const needEmail = () => !strongest(ctx.candidates, ['email']).length;
  const needSocial = (kind) => !strongest(ctx.candidates, [kind]).length;
  const list = await listed;
  const best = list?.matches?.[0] || null;
  if (best) {
    readListMatches(list.matches, facts, ctx, { needEmail, needSocial });
    step('list', 'done', best.why);
  } else if (list?.status === 'checked') {
    step('list', 'done', 'They aren’t on the public business list.');
  } else if (list) {
    step('list', 'skipped', 'The public business list couldn’t be checked for their area. Research them again later.');
  }

  // A website found on the list is read like any other.
  if (ctx.websiteCandidate) {
    const crawl = await crawlSite(ctx.websiteCandidate.url);
    if (crawl.status === 'ok') {
      ctx.siteDomain = crawl.siteDomain;
      website = { ...websiteSummary(crawl, 'open_data'), confidence: 'likely', evidence: ctx.websiteCandidate.evidence };
      merged = mergeFacts(crawl.facts);
      // Facts from a site we only *think* is theirs are one level less certain.
      websiteCandidates(crawl, merged, facts, 'open_data').forEach((c) => addCandidate(ctx.candidates, { ...c, confidence: c.confidence === 'confirmed' ? 'likely' : 'possible', details: { ...c.details, websiteFromList: true } }));
      step('website', 'done', `Found a likely website on the public business list (${crawl.siteDomain}) and read ${website.pagesChecked} page${website.pagesChecked === 1 ? '' : 's'}.`);
    }
  }

  // 4. Free email checks.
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
    onList: Boolean(best && best.confidence === 'likely'),
    listStatus: list?.status || null,
    steps,
    outcome: {
      contactable, counts, needsReview: toReview.length > 0, summary,
    },
  };
}

module.exports = { researchBusiness };
