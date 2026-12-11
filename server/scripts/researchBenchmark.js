'use strict';

/**
 * Contact-research benchmark (Leadzaro V2, Phase 0). Read-only.
 *
 * Runs a research engine on a fixed set of businesses and reports how often
 * it ends up with a way to contact them. Nothing is written to the database,
 * and no paid API is called unless an engine needs one and its key is set.
 *
 *   node server/scripts/researchBenchmark.js [--limit 100] [--engine current]
 *        [--csv businesses.csv] [--sample tmp/research-benchmark/sample.json]
 *
 * Businesses come from one of:
 *   - --sample  a saved sample, so before/after runs use the same businesses
 *   - --csv     a file with a name,city,state,website header
 *   - --places  6 live Google Places searches (free tier) plus the DB prospects
 *   - the dev DB (default): recent prospects, half with a website and half without
 *
 * Every run saves its sample next to its results. Re-run with --sample to
 * compare engines on identical businesses.
 *
 * Inputs are what discovery has at the start: name, place and website.
 * Email and social details that people entered by hand are never passed in.
 * They are used only as "known" answers, to check whether the engine
 * finds the same thing.
 */

require('dotenv').config();
const fs = require('node:fs');
const path = require('node:path');

const OUT_DIR = path.join(__dirname, '..', '..', 'tmp', 'research-benchmark');
const CONCURRENCY = 4;

function arg(name, fallback = null) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const lower = (s) => String(s || '').trim().toLowerCase();
const fbKey = (url) => lower(url).replace(/^https?:\/\/(www\.|m\.|web\.)?/, '').replace(/\/+$/, '');

// ------------------------------------------------------------------ engines
// Each engine takes the facts discovery starts from and returns a normalized result:
// { emails: [], facebook: [], instagram: [], contactForms: [], websiteStatus, failureKind, notes }

const ENGINES = {
  /** The engine in production before V2 (ADR 0014): the business's own website only. */
  async current(biz) {
    // eslint-disable-next-line global-require
    const { discover } = require('../modules/sales/contactDiscoveryService');
    const r = await discover({ website: biz.website, name: biz.name });
    const facebook = r.facebook?.url && r.facebook.match !== 'uncertain' ? [r.facebook.url] : [];
    return {
      emails: r.status === 'found' && r.email ? [r.email] : [],
      possibleEmails: r.status === 'needs_review' ? (r.candidates || []).map((c) => c.email) : [],
      facebook,
      possibleFacebook: r.facebook?.match === 'uncertain' ? [r.facebook.url] : [],
      instagram: [],
      contactForms: [],
      websiteStatus: r.website ? (r.website.standalone === false ? 'social_only' : (r.website.reachable ? 'ok' : 'failed')) : 'none',
      failureKind: r.website?.errorKind || null,
      pagesChecked: (r.pages || []).filter((p) => p.ok).length,
    };
  },
};

/**
 * The V2 research engine (plan §5). Web search runs only when a provider key
 * is set; choose one with --search brave|serper. "Found" means confirmed or
 * likely; possible matches are counted as "to review".
 */
async function v2(biz) {
  // eslint-disable-next-line global-require
  const { researchBusiness } = require('../modules/research/researchEngine');
  // eslint-disable-next-line global-require
  const { getSearchProvider } = require('../core/integrations/search/searchAdapter');
  const search = getSearchProvider(arg('search'));
  const r = await researchBusiness({
    name: biz.name, city: biz.city, state: biz.state, website: biz.website, phone: biz.phone || null,
  }, { search, spend: async () => true });
  const sure = (kind) => r.candidates.filter((c) => c.kind === kind && ['confirmed', 'likely'].includes(c.confidence) && !c.details?.noMx).map((c) => c.url || c.value);
  const unsure = (kind) => r.candidates.filter((c) => c.kind === kind && c.confidence === 'possible').map((c) => c.url || c.value);
  return {
    emails: sure('email'),
    possibleEmails: unsure('email'),
    facebook: sure('facebook'),
    possibleFacebook: unsure('facebook'),
    instagram: sure('instagram'),
    contactForms: sure('contact_form'),
    websiteStatus: r.website.status === 'ok' ? 'ok' : ({ none: 'none', social_only: 'social_only' }[r.website.status] || 'failed'),
    failureKind: r.website.status === 'blocked' ? 'blocked' : (r.website.errorKind || null),
    pagesChecked: r.website.pagesChecked || 0,
    searchQueries: r.outcome.queries,
    costMicros: r.costMicros,
    steps: r.steps.map((s) => `${s.key}:${s.status}`),
  };
}
ENGINES.v2 = v2;

// ------------------------------------------------------------------ samples

function parseCsv(file) {
  const [header, ...rows] = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  const cols = header.split(',').map((c) => c.trim().toLowerCase());
  return rows.map((row, i) => {
    const values = row.split(',');
    const item = Object.fromEntries(cols.map((c, j) => [c, (values[j] || '').trim() || null]));
    return { id: `csv-${i + 1}`, name: item.name, city: item.city, state: item.state, website: item.website, known: {} };
  }).filter((b) => b.name);
}

async function sampleFromDb(limit) {
  // eslint-disable-next-line global-require
  const { sequelize } = require('../models');
  const half = Math.ceil(limit / 2);
  const select = (withSite, n) => sequelize.query(`
    SELECT id, name, city, state, website, email, "facebookUrl", "socialLinks", "detailsSource"
    FROM "Organizations"
    WHERE type = 'prospect' AND "deletedAt" IS NULL
      AND ${withSite ? `website IS NOT NULL AND website <> ''` : `(website IS NULL OR website = '')`}
    ORDER BY "createdAt" DESC LIMIT :n`, { replacements: { n }, type: sequelize.QueryTypes.SELECT });
  const withSite = await select(true, half);
  const without = await select(false, limit - withSite.length);
  await sequelize.close();
  return [...withSite, ...without].map((o) => {
    const socials = Array.isArray(o.socialLinks) ? o.socialLinks : [];
    const ig = socials.find((s) => s.platform === 'instagram')?.url || null;
    return {
      id: o.id,
      name: o.name,
      city: o.city,
      state: o.state,
      website: o.website || null,
      known: {
        email: o.email ? lower(o.email) : null,
        emailEnteredByHand: ['manual', 'verified'].includes(o.detailsSource?.email),
        facebook: o.facebookUrl || null,
        instagram: ig,
      },
    };
  });
}

/**
 * A real-world sample from 6 Google Places searches in the TWG home market.
 * At most 6 Text Search requests and 2 geocodes, well inside Google's free
 * monthly usage. The sample is saved, so later runs reuse it with --sample.
 */
async function sampleFromPlaces() {
  process.env.DEMO_MODE = 'false'; // read when the search module loads
  // eslint-disable-next-line global-require
  const { searchGuided } = require('../services/leadSearchService');
  const plans = [
    { area: 'Rockland County, NY', queries: ['landscaper', 'barber shop', 'pizza restaurant'] },
    { area: 'Westchester County, NY', queries: ['roofing contractor', 'nail salon', 'auto repair shop'] },
  ];
  const items = [];
  for (const plan of plans) {
    // eslint-disable-next-line no-await-in-loop
    const res = await searchGuided({
      mode: 'area', areas: [plan.area], queries: plan.queries.map((q) => ({ query: q, label: q })), maxQueries: 3,
    });
    if (res.source !== 'google') throw new Error('Places search fell back to demo data — check GOOGLE_PLACES_API_KEY.');
    for (const p of res.items) {
      items.push({
        id: `place-${p.googlePlaceId}`, name: p.name, city: p.city, state: p.state, website: p.website, category: p.category, known: {},
      });
    }
  }
  return items;
}

// ------------------------------------------------------------------ run

async function runAll(items, engine) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next;
      next += 1;
      const biz = items[i];
      const started = Date.now();
      try {
        // eslint-disable-next-line no-await-in-loop
        const r = await engine(biz);
        results[i] = { ...biz, result: r, ms: Date.now() - started };
      } catch (err) {
        results[i] = { ...biz, result: null, error: err.message, ms: Date.now() - started };
      }
      process.stdout.write(`\r${results.filter(Boolean).length}/${items.length}`);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  process.stdout.write('\n');
  return results;
}

const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '—');

function summarize(rows) {
  const groups = {
    all: rows,
    'with website': rows.filter((r) => r.website && r.result?.websiteStatus !== 'social_only'),
    'no website / social only': rows.filter((r) => !r.website || r.result?.websiteStatus === 'social_only'),
  };
  const lines = [];
  for (const [label, list] of Object.entries(groups)) {
    const n = list.length;
    const has = (fn) => list.filter((r) => r.result && fn(r.result)).length;
    lines.push(`\n${label} (${n})`);
    lines.push(`  email found ............ ${pct(has((x) => x.emails.length), n)}   (+ ${pct(has((x) => !x.emails.length && x.possibleEmails?.length), n)} needing review)`);
    lines.push(`  facebook found ......... ${pct(has((x) => x.facebook.length), n)}   (+ ${pct(has((x) => !x.facebook.length && x.possibleFacebook?.length), n)} uncertain)`);
    lines.push(`  instagram found ........ ${pct(has((x) => x.instagram.length), n)}`);
    lines.push(`  contact form found ..... ${pct(has((x) => x.contactForms.length), n)}`);
    lines.push(`  CONTACTABLE ............ ${pct(has((x) => x.emails.length || x.facebook.length || x.instagram.length || x.contactForms.length), n)}`);
    if (label === 'with website') {
      const failed = list.filter((r) => r.result?.websiteStatus === 'failed');
      const kinds = failed.reduce((acc, r) => ({ ...acc, [r.result.failureKind || 'unknown']: (acc[r.result.failureKind || 'unknown'] || 0) + 1 }), {});
      lines.push(`  site couldn't load ..... ${pct(failed.length, n)} ${JSON.stringify(kinds)}`);
    }
  }
  // Agreement with what people had already found by hand.
  const knownEmail = rows.filter((r) => r.known?.email && r.result);
  const knownFb = rows.filter((r) => r.known?.facebook && r.result);
  const knownIg = rows.filter((r) => r.known?.instagram && r.result);
  lines.push('\nagainst known answers (on file, found earlier by engine or by hand)');
  lines.push(`  email: engine found the same address ...... ${knownEmail.filter((r) => r.result.emails.map(lower).includes(r.known.email)).length}/${knownEmail.length}`);
  const byHand = knownEmail.filter((r) => r.known.emailEnteredByHand);
  lines.push(`  email entered by hand, engine found it .... ${byHand.filter((r) => r.result.emails.map(lower).includes(r.known.email)).length}/${byHand.length}`);
  lines.push(`  facebook: engine found the same page ...... ${knownFb.filter((r) => r.result.facebook.map(fbKey).includes(fbKey(r.known.facebook))).length}/${knownFb.length}`);
  lines.push(`  instagram: engine found the same profile .. ${knownIg.filter((r) => r.result.instagram.map(fbKey).includes(fbKey(r.known.instagram))).length}/${knownIg.length}`);
  const times = rows.map((r) => r.ms).sort((a, b) => a - b);
  lines.push(`\ntime per business: median ${times[Math.floor(times.length / 2)] || 0} ms, slowest ${times[times.length - 1] || 0} ms; errors ${rows.filter((r) => r.error).length}`);
  return lines.join('\n');
}

async function main() {
  const engineName = arg('engine', 'current');
  const engine = ENGINES[engineName];
  if (!engine) throw new Error(`Unknown engine "${engineName}". Available: ${Object.keys(ENGINES).join(', ')}`);
  const limit = Math.min(Math.max(Number(arg('limit', 100)) || 100, 1), 500);

  let items;
  if (arg('sample')) items = JSON.parse(fs.readFileSync(arg('sample'), 'utf8'));
  else if (arg('csv')) items = parseCsv(arg('csv')).slice(0, limit);
  else if (process.argv.includes('--places')) items = [...(await sampleFromPlaces()), ...(await sampleFromDb(limit))];
  else items = await sampleFromDb(limit);
  if (!items.length) throw new Error('No businesses to check.');

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  if (!arg('sample')) fs.writeFileSync(path.join(OUT_DIR, `sample-${stamp}.json`), JSON.stringify(items, null, 2));

  // eslint-disable-next-line no-console
  console.log(`Engine "${engineName}" on ${items.length} businesses…`);
  const rows = await runAll(items, engine);
  const summary = summarize(rows);
  const outFile = path.join(OUT_DIR, `results-${engineName}-${stamp}.json`);
  fs.writeFileSync(outFile, JSON.stringify({ engine: engineName, at: new Date().toISOString(), summary, rows }, null, 2));
  // eslint-disable-next-line no-console
  console.log(`${summary}\n\nSaved: ${outFile}`);
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error(`Benchmark failed: ${err.name}: ${err.message}`);
  process.exit(1);
});
