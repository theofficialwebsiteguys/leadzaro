'use strict';

const { BOOKING_TYPES, ORDERING_TYPES } = require('../research/findingsService');
const { isBackgroundFinding, CONFIDENCE_WEIGHT } = require('../../core/crm/scoring');

/**
 * The reason a message is built around (ADR 0022). The app offers reasons and
 * picks a sensible first one; the salesperson can switch or write their own.
 * The AI only words the chosen reason — it never chooses one.
 *
 * Three kinds:
 * - "found": something research or a teammate saw at this business;
 * - "idea": a topic that suits this type of business. It is not a fact about
 *   them, and the message may not present it as one;
 * - "own": the salesperson's own words.
 *
 * Load speed is never offered unless a person confirmed it: one automatic
 * test doesn't match what the owner sees on their own phone.
 */

const TRADE_TYPES = /contractor|roof|plumb|electric|landscap|lawn|paint|hvac|heating|carpent|remodel|floor|mason|pav(ing|er)|fence|window|siding|gutter|clean|pest|tree serv|handyman|moving|mover|garage door/i;
const CANNABIS_TYPES = /dispensar|cannabis|marijuana|weed/i;
const SHOP_TYPES = /\bshop|store|boutique|florist|jewel|gift|market|butcher|hardware/i;

/** Plain wording for what research can find. `opener` is the template's first line, used when AI is off. */
const FOUND = {
  no_website: { label: 'No website found', detail: 'Nothing turned up beyond their Google listing.', opener: (n) => `When I looked ${n} up online, I couldn’t find a website for the business.` },
  social_only: { label: 'Only a social page', detail: 'Their Google listing sends people to social media, not a website.', opener: () => 'I noticed your Google listing points to your social page rather than a website.' },
  site_unreachable: { label: 'Website didn’t load', detail: 'It failed once. Open it yourself before you mention it.', opener: () => 'I tried to visit your website recently and it didn’t load for me.' },
  not_https: { label: 'Browsers say “Not secure”', detail: 'Visitors see that warning next to their web address.', opener: () => 'I noticed browsers show a “Not secure” label next to your web address.' },
  not_mobile_friendly: { label: 'Hard to read on a phone', detail: 'Their site isn’t set up for phone screens.', opener: () => 'It looks like your website may be hard to read on a phone.' },
  slow_mobile: { label: 'Slow on phones', detail: 'Confirmed by your team.', opener: () => 'It looks like your website can be slow to open on a phone.' },
  no_contact_form: { label: 'No way to send a message', detail: 'No contact form or email on the pages checked.', opener: () => 'I couldn’t find a way to send you a message through your website.' },
  no_online_booking: { label: 'No online booking', detail: 'Couldn’t find a way to book on the pages checked.', opener: () => 'I couldn’t find a way to book online on your website.' },
  no_online_ordering: { label: 'No online ordering', detail: 'Couldn’t find a way to order on the pages checked.', opener: () => 'I couldn’t find a way to order online on your website.' },
  outdated_site: { label: 'Website looks out of date', detail: 'Parts of the site look like they haven’t changed in a while.', opener: () => 'I noticed parts of your website look like they haven’t been updated in a while.' },
  no_app: { label: 'No app of their own', detail: 'Couldn’t find an app their regulars could use.', opener: (n) => `I looked for a ${n} app and couldn’t find one.` },
};

/** Topics by type of business, then general ones. `unless` drops one that repeats something research found. */
const IDEAS = [
  {
    key: 'own_app', when: (c) => CANNABIS_TYPES.test(c.category), unless: ['no_app'], label: 'Their own app and online menu', detail: 'Regulars can browse and order without a third-party marketplace.',
    brief: 'Giving their regular customers an app and online menu under the business’s own name.',
    opener: (n) => `I’m reaching out because we help dispensaries like ${n} offer their own app and online menu.`,
  },
  {
    key: 'direct_orders', when: (c) => ORDERING_TYPES.test(c.category) && !c.ordering, unless: ['no_online_ordering'], label: 'More orders from their own site', detail: 'Customers order from them directly.',
    brief: 'Letting customers order directly from the business’s own website.',
    opener: (n) => `I’m reaching out because we help places like ${n} take orders directly through their own website.`,
  },
  {
    key: 'events_catering', when: (c) => ORDERING_TYPES.test(c.category), label: 'Catering and private events', detail: 'A simple way for customers to ask about parties and catering.',
    brief: 'Making it easy for customers to ask about catering, parties and private events through the website.',
    opener: (n) => `I’m reaching out because we help places like ${n} get more catering and private event requests through their website.`,
  },
  {
    key: 'easy_booking', when: (c) => BOOKING_TYPES.test(c.category) && !c.booking, unless: ['no_online_booking'], label: 'Booking at any hour', detail: 'Customers book without having to call.',
    brief: 'Letting customers book an appointment online at any hour, without calling.',
    opener: (n) => `I’m reaching out because we help businesses like ${n} take bookings online, at any hour.`,
  },
  {
    key: 'quote_requests', when: (c) => TRADE_TYPES.test(c.category), label: 'More quote requests', detail: 'A quick form that turns visitors into estimates.',
    brief: 'Turning website visitors into quote or estimate requests with a short, simple form.',
    opener: (n) => `I’m reaching out because we help businesses like ${n} get more quote requests through their website.`,
  },
  {
    key: 'show_work', when: (c) => TRADE_TYPES.test(c.category), label: 'Show off finished jobs', detail: 'Photos of real work help people choose who to call.',
    brief: 'Showing photos of finished jobs on the website so people can see the quality of the work before they call.',
    opener: (n) => `I’m reaching out because we help businesses like ${n} show off their finished work online.`,
  },
  {
    key: 'sell_online', when: (c) => SHOP_TYPES.test(c.category) && !ORDERING_TYPES.test(c.category) && !BOOKING_TYPES.test(c.category) && !c.ordering, unless: ['no_online_ordering'], label: 'Sell online too', detail: 'Customers buy or reserve items outside opening hours.',
    brief: 'Letting customers buy or reserve items online, including outside opening hours.',
    opener: (n) => `I’m reaching out because we help shops like ${n} sell online as well as in person.`,
  },
  {
    key: 'first_site', general: true, when: (c) => !c.hasSite, unless: ['no_website', 'social_only'], label: 'A simple first website', detail: 'Hours, photos and an easy way to reach them in one place.',
    brief: 'A simple website of their own, with hours, photos and an easy way to get in touch in one place.',
    opener: (n) => `I’m reaching out because we build simple websites for local businesses like ${n}.`,
  },
  {
    key: 'fresh_look', general: true, when: (c) => c.hasSite, unless: ['outdated_site'], label: 'A fresh look for their website', detail: 'An updated design that fits the business today.',
    brief: 'Refreshing the look of the website so it fits the business today.',
    opener: (n) => `I’m reaching out because we help local businesses like ${n} give their website a fresh look.`,
  },
  {
    key: 'hands_off', general: true, when: () => true, label: 'We look after the website', detail: 'A real person handles updates and fixes for them.',
    brief: 'Having a real person on our team handle website updates and fixes, so the owner can focus on running the business.',
    opener: (n) => `I’m reaching out because we look after websites for local businesses like ${n}, updates and fixes included.`,
  },
  {
    key: 'hello', general: true, when: () => true, label: 'Just introduce us', detail: 'A short, friendly hello. Says nothing about their site.',
    brief: 'A short, friendly introduction: who we are, the kind of local business we help, and whether they would be open to hearing more.',
    opener: (n) => `I wanted to introduce myself, since we work with local businesses like ${n}.`,
  },
];
const MAX_TYPE_IDEAS = 2;
const MAX_FOUND = 7;

const clip = (text, n) => {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), n - 20))}…`;
};

const findingKey = (f) => `finding:${f.id}`;

function weigh(f) {
  const sure = f.status === 'confirmed' ? 1 : (CONFIDENCE_WEIGHT[f.confidence] ?? 0.5);
  // What a teammate noticed beats any automatic check; the AI's homepage notes come after the checks.
  return (f.priority || 0) * sure + (f.source === 'employee' ? 1000 : 0) - (f.source === 'ai' ? 500 : 0);
}

function foundOption(f, name) {
  const known = FOUND[f.category];
  const byPerson = f.source === 'employee';
  const label = known ? known.label : clip(f.evidence?.title || f.observation, 70);
  let detail = known?.detail || null;
  if (byPerson) detail = known ? clip(f.observation, 160) : 'Added by your team';
  else if (f.category === 'outdated_site' && f.evidence?.value) detail = `The footer still says © ${f.evidence.value}.`;
  else if (!known && f.evidence?.title) detail = clip(f.observation, 160);
  return {
    key: findingKey(f),
    source: 'found',
    label,
    detail,
    unsure: f.status !== 'confirmed' && f.confidence === 'possible',
    // A site that failed to load once must be checked by a person before anyone says so.
    auto: !(f.category === 'site_unreachable' && f.status !== 'confirmed'),
    category: f.category,
    findingId: f.id,
    prompt: {
      type: 'found', text: f.observation, confidence: f.status === 'confirmed' ? 'confirmed' : f.confidence, service: f.suggestedService || null, benefit: f.benefit || null,
    },
    opening: { text: known && !byPerson ? known.opener(name) : (byPerson ? f.observation : null), fromNote: byPerson, category: f.category },
  };
}

/**
 * Every reason on offer for a business, best first: the note already saved on
 * the deal, what was found, then ideas for its type of business.
 */
function optionsFor({ organization, opportunity, findings = [], site = null }) {
  const name = organization.name;
  // Older AI notes sometimes commented on our own checks ("may conflict with the finding…"): no use as a reason.
  const usable = findings.filter((f) => f.status !== 'dismissed' && !isBackgroundFinding(f) && !(f.source === 'ai' && f.status !== 'confirmed' && /\bfindings?\b/i.test(f.observation)));
  const found = usable.sort((a, b) => weigh(b) - weigh(a)).slice(0, MAX_FOUND).map((f) => foundOption(f, name));
  const seen = new Set(usable.map((f) => f.category));
  const signals = site?.signals || {};
  const c = {
    category: organization.category || '',
    hasSite: Boolean(organization.website) && !seen.has('no_website') && !seen.has('social_only'),
    ordering: Boolean((signals.ordering || []).length || (signals.ecommerce || []).length),
    booking: Boolean((signals.booking || []).length),
  };
  const fitting = IDEAS.filter((i) => i.when(c) && !(i.unless || []).some((k) => seen.has(k)));
  const ideas = [...fitting.filter((i) => !i.general).slice(0, MAX_TYPE_IDEAS), ...fitting.filter((i) => i.general)].map((i) => ({
    key: `idea:${i.key}`, source: 'idea', label: i.label, detail: i.detail, unsure: false, auto: true, prompt: { type: 'idea', text: i.brief }, opening: { text: i.opener(name), fromNote: false },
  }));
  const note = String(opportunity.outreachReason || '').trim();
  const own = note ? [ownOption(note)] : [];
  return [...own, ...found, ...ideas];
}

function ownOption(text) {
  return {
    key: 'own', source: 'own', label: 'Your reason', detail: clip(text, 160), text, unsure: false, auto: true, prompt: { type: 'own', text },
    opening: null, // the template builds it from the saved note
  };
}

/** The reason in use: the one the person picked while it is still on offer, else the best one not used yet. */
function select(options, { picked = null, used = [] } = {}) {
  return options.find((o) => o.key === picked)
    || options.find((o) => o.auto && !used.includes(o.key))
    || options.find((o) => o.auto)
    || null;
}

/** What the screen needs: the choices and which one the message is built on. */
function present(options, selected) {
  return {
    selected: selected?.key || null,
    ownText: options.find((o) => o.key === 'own')?.text || null,
    options: options.map((o) => ({
      key: o.key, source: o.source, label: o.label, detail: o.detail, unsure: o.unsure,
    })),
  };
}

module.exports = {
  optionsFor, ownOption, select, present, FOUND, IDEAS,
};
