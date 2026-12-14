'use strict';

/**
 * The free review a business sees at /audit/:token (Leadzaro V2), built from
 * what research actually saw: the latest research run and the business's
 * findings. Written for the owner, in plain language.
 *
 * Only findings a person confirmed, or automatic ones with confirmed/likely
 * confidence, are shown; dismissed and "possible" ones never are. What is
 * working is listed too, but only for things the crawl actually saw.
 */
const SHOWN_CONFIDENCE = ['confirmed', 'likely'];

const ISSUES = {
  no_website: {
    key: 'has_website', label: 'A website of your own',
    detail: (c) => `We couldn’t find a website for ${c.name}. Most people look a business up before they call or visit — a simple site gives them your hours, photos and an easy way to reach you.`,
  },
  social_only: {
    key: 'has_website', label: 'A website of your own',
    detail: () => 'Your Google listing points to your social media page. That works for people who already follow you, but a website also shows up in Google searches and works for people without an account.',
  },
  site_unreachable: {
    key: 'site_loads', label: 'Your website loads',
    detail: (c) => `Your website didn’t load when we checked${c.checkedOn ? ` on ${c.checkedOn}` : ''}.`,
  },
  not_https: {
    key: 'secure', label: 'Secure connection',
    detail: () => 'Your site loads without https, so browsers label it “Not secure”. That warning makes some visitors leave.',
  },
  not_mobile_friendly: {
    key: 'mobile', label: 'Works well on phones',
    detail: () => 'Your homepage isn’t set up for phone screens, so it likely shows as a small desktop page. Most local searches happen on phones.',
  },
  slow_mobile: {
    key: 'speed', label: 'Fast on phones',
    detail: (c, f) => `Google’s PageSpeed test scored your site ${f.evidence?.value ?? 'low'}/100 on mobile. Slow pages lose visitors before they finish loading.`,
  },
  no_contact_form: {
    key: 'contact', label: 'Easy to contact',
    detail: () => 'We couldn’t find a contact form or an email address on the pages we checked, so customers who don’t want to call have no other way to reach you.',
  },
  no_online_booking: {
    key: 'booking', label: 'Online booking',
    detail: () => 'We couldn’t find a way to book online. Many customers book in the evening or between tasks, when calling isn’t convenient.',
  },
  no_online_ordering: {
    key: 'ordering', label: 'Online ordering',
    detail: () => 'We couldn’t find online ordering on your site, so customers have to call to order.',
  },
  outdated_site: {
    key: 'current', label: 'Up to date',
    detail: (c, f) => (f.evidence?.value
      ? `Your footer says © ${f.evidence.value}, which can make visitors wonder whether your hours and details are still current.`
      : 'Parts of your site look like they haven’t been updated in a while.'),
  },
  no_app: {
    key: 'app', label: 'Your own app',
    detail: () => 'We couldn’t find an app your regular customers could order from.',
  },
};

function shown(finding) {
  if (!ISSUES[finding.category]) return false;
  if (finding.status === 'dismissed') return false;
  return finding.status === 'confirmed' || SHOWN_CONFIDENCE.includes(finding.confidence);
}

function day(value) {
  return value ? new Date(value).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : null;
}

/**
 * @param {object} input
 * @param {string} input.name      business name
 * @param {object|null} input.outcome  latest ResearchRun.outcome
 * @param {Date|null} input.checkedAt  when that run finished
 * @param {Array} input.findings   the business's Finding rows
 * @returns {{score:number, summary:string, checks:Array<{key,label,passed,detail}>}}
 */
function buildPresenceReview({ name, outcome = null, checkedAt = null, findings = [] }) {
  const c = { name: name || 'your business', checkedOn: day(checkedAt) };
  const checks = [];
  const taken = new Set();

  // What could bring them more customers: highest priority first.
  for (const f of [...findings].filter(shown).sort((a, b) => (b.priority || 0) - (a.priority || 0))) {
    const issue = ISSUES[f.category];
    if (taken.has(issue.key)) continue; // eslint-disable-line no-continue
    taken.add(issue.key);
    checks.push({ key: issue.key, label: issue.label, passed: false, detail: issue.detail(c, f) });
  }

  // What's working: only what the crawl actually saw.
  const site = outcome?.website;
  if (site?.status === 'ok') {
    const signals = outcome.site?.signals || {};
    const speed = outcome.site?.pageSpeed;
    const anyFinding = (category) => findings.some((f) => f.category === category);
    const good = (key, label, detail) => { if (!taken.has(key)) { taken.add(key); checks.push({ key, label, passed: true, detail }); } };
    good('has_website', 'A website of your own', 'You have your own website, so customers can find you beyond your Google listing.');
    if (site.secure === true) good('secure', 'Secure connection', 'Your site uses a secure (https) connection.');
    if (signals.viewport) good('mobile', 'Works well on phones', 'Your homepage is set up for phone screens.');
    if (speed?.ok && speed.score >= 50) good('speed', 'Fast on phones', `Google’s PageSpeed test scored your site ${speed.score}/100 on mobile.`);
    if (!anyFinding('no_contact_form') && (site.pagesChecked || 0) > 0) good('contact', 'Easy to contact', 'Customers can reach you from your website.');
    if ((signals.booking || []).length) good('booking', 'Online booking', 'Customers can book with you online.');
    if ((signals.ordering || []).length || (signals.ecommerce || []).length) good('ordering', 'Online ordering', 'Customers can order from you online.');
    const year = Number(signals.copyrightYear);
    if (year && year >= new Date().getFullYear() - 1) good('current', 'Up to date', 'Your site shows a recent date, so it looks current.');
  }

  const issues = checks.filter((x) => !x.passed).length;
  const passed = checks.length - issues;
  const score = checks.length ? Math.max(10, Math.round((100 * passed) / checks.length)) : 50;
  let summary;
  if (!issues) summary = `${c.name} covers the basics we check online.`;
  else if (taken.has('has_website') && checks.some((x) => x.key === 'has_website' && !x.passed)) {
    summary = `${c.name} doesn’t have its own website yet. Here’s what that can cost you, and what a simple site would fix.`;
  } else {
    summary = `We found ${issues} thing${issues === 1 ? '' : 's'} that could be costing ${c.name} customers${passed ? `, and ${passed} that ${passed === 1 ? 'is' : 'are'} working well` : ''}.`;
  }
  return { score, summary, checks };
}

module.exports = { buildPresenceReview, ISSUES };
