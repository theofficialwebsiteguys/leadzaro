'use strict';

const cheerio = require('cheerio');
const {
  isEmail, registrableDomain, FREE_EMAIL_DOMAINS,
} = require('../sales/salesCommon');
const { classifySocialUrl, findSocialUrls } = require('./socialProfiles');

/**
 * What one web page says about a business (V2 research engine, plan §5).
 * Pure functions: HTML in, facts out. No network access, no database.
 *
 * Every value keeps the context it was found in, so the employee can see
 * why Leadzaro believes it. Nothing is guessed or made up: an address
 * that isn't written on the page is never produced.
 */

// ------------------------------------------------------------------ emails

const IGNORED_EMAIL_DOMAINS = new Set([
  'example.com', 'example.org', 'example.net', 'domain.com', 'email.com', 'yourdomain.com', 'yoursite.com', 'mysite.com', 'website.com', 'company.com', 'test.com', 'sample.com', 'yourcompany.com', 'mail.com',
  'sentry.io', 'wixpress.com', 'wix.com', 'squarespace.com', 'godaddy.com', 'secureserver.net', 'weebly.com', 'wordpress.com', 'wordpress.org', 'w3.org', 'schema.org',
  'domainsbyproxy.com', 'whoisprivacyservice.org', 'contactprivacy.com', 'withheldforprivacy.com', 'privacyguardian.org', 'whoisguard.com', 'namecheap.com', 'proxy.dreamhost.com',
  'cloudflare.com', 'gravatar.com', 'jquery.com', 'google.com', 'facebook.com', 'sentry-next.wixpress.com', 'duda.co', 'shopify.com', 'elementor.com', 'mailchimp.com',
]);
const IGNORED_LOCAL_PARTS = /^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|abuse|privacy|dmca|hostmaster|root|your-?email|your-?name|name|email|user|username|firstname|lastname|john\.?doe|jane\.?doe|example|someone|test)$/i;
const ASSET_SUFFIX = /\.(png|jpe?g|gif|webp|svg|ico|css|js|mp4|pdf|woff2?|ttf)$/i;
const DEVELOPER_CREDIT = /(website|site|web\s*design|designed|developed|built|created|powered|hosted|managed|maintained|seo|marketing)\s+(by|with)\b/i;
const PREFERRED_LOCAL = /^(info|contact|office|hello|hi|sales|service|services|appointments|booking|bookings|orders|team|admin|owner|mail|inquiries|enquiries|support|estimates|quotes)$/i;

function decodeEntities(text) {
  return String(text || '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(Number.parseInt(n, 16)))
    .replace(/&commat;/gi, '@')
    .replace(/&period;/gi, '.')
    .replace(/&amp;/gi, '&');
}

function decodeCfEmail(hex) {
  try {
    const key = Number.parseInt(hex.slice(0, 2), 16);
    let out = '';
    for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(Number.parseInt(hex.slice(i, i + 2), 16) ^ key); // eslint-disable-line no-bitwise
    return out;
  } catch {
    return null;
  }
}

function cleanEmail(raw) {
  let email = String(raw || '').trim();
  try { email = decodeURIComponent(email); } catch { /* keep raw */ }
  return email.replace(/^mailto:/i, '').split('?')[0].replace(/^[._%+-]+/, '').replace(/[.,;:]+$/, '').toLowerCase();
}

/** Keeps addresses that plausibly belong to this business; says why others were dropped. */
function judgeEmail(email, context, siteDomain) {
  if (!isEmail(email) || !/^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,24}$/.test(email) || ASSET_SUFFIX.test(email)) return { keep: false, why: 'not an email' };
  const [local, domainPart] = email.split('@');
  const domain = registrableDomain(domainPart) || domainPart;
  if (IGNORED_EMAIL_DOMAINS.has(domain) || IGNORED_EMAIL_DOMAINS.has(domainPart)) return { keep: false, why: 'placeholder or service address' };
  if (IGNORED_LOCAL_PARTS.test(local)) return { keep: false, why: 'automated or placeholder address' };
  const sameDomain = Boolean(siteDomain) && domain === siteDomain;
  if (!sameDomain && DEVELOPER_CREDIT.test(context || '')) return { keep: false, why: 'looks like the website developer’s credit' };
  return {
    keep: true, sameDomain, freeProvider: FREE_EMAIL_DOMAINS.has(domain), preferred: PREFERRED_LOCAL.test(local), domain,
  };
}

function emailRank(c) {
  return (c.sameDomain ? 8 : 0) + (c.freeProvider ? 4 : 0) + (c.preferred ? 2 : 0) + (['mailto', 'jsonld'].includes(c.via) ? 1 : 0);
}

/**
 * Every address written on a page: mailto links, plain text, Cloudflare
 * protection, JSON-LD, and "name [at] domain [dot] com" spellings.
 */
function emailsIn(html, text) {
  const out = [];
  const raw = decodeEntities(String(html || '').replace(/<style[\s\S]*?<\/style>/gi, ' '));
  const near = (index, source) => source.slice(Math.max(0, index - 160), index + 80).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  for (const m of raw.matchAll(/href\s*=\s*["']\s*mailto:([^"'#\s]+)/gi)) out.push({ email: cleanEmail(m[1]), via: 'mailto', context: near(m.index, raw) });
  for (const m of raw.matchAll(/data-cfemail\s*=\s*["']([0-9a-f]+)["']/gi)) {
    const email = decodeCfEmail(m[1]);
    if (email) out.push({ email: cleanEmail(email), via: 'obfuscated', context: near(m.index, raw) });
  }
  for (const m of raw.matchAll(/\/cdn-cgi\/l\/email-protection#([0-9a-f]+)/gi)) {
    const email = decodeCfEmail(m[1]);
    if (email) out.push({ email: cleanEmail(email), via: 'obfuscated', context: near(m.index, raw) });
  }
  // Bounded character runs keep this linear on large pages; judgeEmail validates the shape.
  for (const m of raw.matchAll(/[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{3,253}/g)) out.push({ email: cleanEmail(m[0]), via: 'text', context: near(m.index, raw) });
  // "info [at] site [dot] com" / "info (at) site.com" / "info AT site DOT com".
  const plain = String(text || '');
  const spelled = /([A-Za-z0-9._%+-]{1,64})\s*(?:\[at\]|\(at\)|\{at\}|\s+AT\s+)\s*([A-Za-z0-9-]{1,63}(?:\s*(?:\[dot\]|\(dot\)|\{dot\}|\s+DOT\s+|\.)\s*[A-Za-z0-9-]{1,63}){1,4})/g;
  for (const m of plain.matchAll(spelled)) {
    const domain = m[2].replace(/\s*(?:\[dot\]|\(dot\)|\{dot\}|\s+DOT\s+)\s*/gi, '.').replace(/\s+/g, '');
    out.push({ email: cleanEmail(`${m[1]}@${domain}`), via: 'obfuscated', context: plain.slice(Math.max(0, m.index - 120), m.index + 80).replace(/\s+/g, ' ').trim() });
  }
  return out;
}

// ------------------------------------------------------------------ JSON-LD

function walkJsonLd(node, sink) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { node.forEach((n) => walkJsonLd(n, sink)); return; }
  if (node['@graph']) walkJsonLd(node['@graph'], sink);
  const type = [].concat(node['@type'] || []).join(' ');
  if (node.email) sink.emails.push(String(node.email));
  if (node.telephone) sink.phones.push(String(node.telephone));
  if (node.sameAs) [].concat(node.sameAs).forEach((u) => sink.sameAs.push(String(u)));
  if (!sink.name && node.name && /LocalBusiness|Organization|Store|Restaurant|Service|Contractor|Salon|Shop|Dentist|Attorney|Business/i.test(type)) sink.name = String(node.name).slice(0, 200);
  if (node.contactPoint) walkJsonLd(node.contactPoint, sink);
  if (node.address && typeof node.address === 'object' && !sink.address) {
    const a = node.address;
    sink.address = [a.streetAddress, a.addressLocality, a.addressRegion, a.postalCode].filter(Boolean).join(', ').slice(0, 300) || null;
  }
}

function jsonLdIn($) {
  const sink = {
    name: null, emails: [], phones: [], sameAs: [], address: null,
  };
  $('script[type="application/ld+json"]').each((_, el) => {
    try { walkJsonLd(JSON.parse($(el).contents().text()), sink); } catch { /* malformed JSON-LD is common; ignore */ }
  });
  return sink;
}

// ------------------------------------------------------------------ forms & signals

const FORM_MARKERS = [
  ['wpcf7', 'Contact Form 7'], ['gform_wrapper', 'Gravity Forms'], ['wpforms', 'WPForms'], ['nf-form', 'Ninja Forms'], ['elementor-form', 'Elementor'], ['fluentform', 'Fluent Forms'],
  ['sqs-block-form', 'Squarespace'], ['hsforms', 'HubSpot'], ['hs-form', 'HubSpot'], ['jotform', 'Jotform'], ['typeform.com', 'Typeform'], ['docs.google.com/forms', 'Google Forms'],
  ['wufoo.com', 'Wufoo'], ['formstack', 'Formstack'], ['123formbuilder', '123FormBuilder'], ['data-ux="ContactForm"', 'GoDaddy'], ['wixui-form', 'Wix'],
];
const CAPTCHA = /g-recaptcha|recaptcha\/api\.js|grecaptcha|hcaptcha|cf-turnstile|challenges\.cloudflare\.com\/turnstile/i;
const BOOKING = [
  ['calendly.com', 'Calendly'], ['acuityscheduling.com', 'Acuity'], ['squareup.com/appointments', 'Square Appointments'], ['square.site/book', 'Square Appointments'], ['vagaro.com', 'Vagaro'],
  ['booksy.com', 'Booksy'], ['schedulicity.com', 'Schedulicity'], ['mindbodyonline.com', 'Mindbody'], ['setmore.com', 'Setmore'], ['simplybook', 'SimplyBook'], ['styleseat.com', 'StyleSeat'],
  ['fresha.com', 'Fresha'], ['glossgenius.com', 'GlossGenius'], ['opentable.com', 'OpenTable'], ['resy.com', 'Resy'], ['exploretock.com', 'Tock'], ['housecallpro.com', 'Housecall Pro'],
  ['clienthub.getjobber.com', 'Jobber'], ['getjobber.com', 'Jobber'], ['servicetitan.com', 'ServiceTitan'], ['zocdoc.com', 'Zocdoc'],
];
const ORDERING = [
  ['toasttab.com', 'Toast'], ['order.online', 'DoorDash storefront'], ['chownow.com', 'ChowNow'], ['grubhub.com', 'Grubhub'], ['ubereats.com', 'Uber Eats'], ['doordash.com', 'DoorDash'],
  ['slicelife.com', 'Slice'], ['menufy.com', 'Menufy'], ['clover.com/online-ordering', 'Clover'], ['popmenu.com', 'Popmenu'], ['beyondmenu.com', 'BeyondMenu'],
  ['dutchie.com', 'Dutchie'], ['iheartjane.com', 'Jane'], ['weedmaps.com', 'Weedmaps'], ['leafly.com', 'Leafly'],
];
const ECOMMERCE = [
  ['cdn.shopify.com', 'Shopify'], ['woocommerce', 'WooCommerce'], ['bigcommerce.com', 'BigCommerce'], ['sqs-add-to-cart', 'Squarespace Commerce'], ['ecwid.com', 'Ecwid'], ['wix-stores', 'Wix Stores'], ['square.site', 'Square Online'],
];
const BUILDERS = [
  ['static.wixstatic.com', 'Wix'], ['wix.com', 'Wix'], ['static1.squarespace.com', 'Squarespace'], ['img1.wsimg.com', 'GoDaddy'], ['weebly.com', 'Weebly'], ['wp-content', 'WordPress'],
  ['multiscreensite.com', 'Duda'], ['cdn.shopify.com', 'Shopify'], ['webflow.com', 'Webflow'], ['framerusercontent.com', 'Framer'], ['site123', 'SITE123'], ['strikingly', 'Strikingly'],
];

function markersIn(html, list) {
  const lower = html.toLowerCase();
  return [...new Set(list.filter(([needle]) => lower.includes(needle.toLowerCase())).map(([, name]) => name))];
}

function formsIn($, html, pageUrl) {
  const forms = [];
  $('form').each((_, el) => {
    const f = $(el);
    if (f.attr('role') === 'search' || /search/i.test(f.attr('class') || '') || /search/i.test(f.attr('action') || '')) return;
    const textarea = f.find('textarea').length;
    const email = f.find('input[type="email"], input[name*="email" i]').length;
    const inputs = f.find('input:not([type="hidden"]):not([type="submit"]):not([type="button"])').length;
    // A newsletter box (just an email field) or a login form isn't a way to start a conversation.
    if (f.find('input[type="password"]').length) return;
    if (!textarea && inputs < 3) return;
    forms.push({
      pageUrl, kind: textarea ? 'message' : 'fields', fields: inputs + textarea, hasEmailField: email > 0, provider: null,
    });
  });
  const providers = markersIn(html, FORM_MARKERS);
  if (!forms.length && providers.length) forms.push({ pageUrl, kind: 'embedded', fields: null, hasEmailField: null, provider: providers[0] });
  else if (forms.length && providers.length) forms[0].provider = providers[0];
  return forms.length ? [{ ...forms[0], hasCaptcha: CAPTCHA.test(html) }] : [];
}

function copyrightYear(text) {
  let year = null;
  for (const m of String(text || '').matchAll(/(?:©|copyright)\s*(?:\d{4}\s*[-–]\s*)?(\d{4})/gi)) {
    const y = Number(m[1]);
    if (y >= 1995 && y <= new Date().getFullYear() + 1 && (!year || y > year)) year = y;
  }
  return year;
}

// ------------------------------------------------------------------ links

const PAGE_HINTS = [
  [/contact|get-?in-?touch|reach-?us|connect/i, 10, 'contact'],
  [/quote|estimate|free-?consult/i, 6, 'quote'],
  [/about|our-?story|who-?we-?are/i, 6, 'about'],
  [/privacy/i, 5, 'privacy'],
  [/team|staff|our-?people|meet/i, 4, 'team'],
  [/locations?|directions|find-?us|visit/i, 4, 'location'],
  [/terms|legal/i, 3, 'terms'],
  [/book|appointment|schedule|reserv/i, 2, 'booking'],
];

/** Same-site links worth reading for contact details, best first. */
function candidateLinks($, pageUrl, siteDomain) {
  const out = new Map();
  $('a[href]').each((_, el) => {
    const a = $(el);
    let href;
    try { href = new URL(decodeEntities(a.attr('href')), pageUrl); } catch { return; }
    if (!['http:', 'https:'].includes(href.protocol) || registrableDomain(href.hostname) !== siteDomain) return;
    if (/\.(pdf|jpe?g|png|gif|webp|zip|docx?|xlsx?)$/i.test(href.pathname)) return;
    href.hash = '';
    const label = `${href.pathname} ${a.text()}`.slice(0, 200);
    let score = 0;
    let type = null;
    for (const [re, points, name] of PAGE_HINTS) {
      if (re.test(label) && points > score) { score = points; type = name; }
    }
    if (!score) return;
    if (a.closest('footer, [class*="footer" i], [id*="footer" i]').length) score += 1;
    const key = href.href.replace(/\/$/, '');
    const existing = out.get(key);
    if (!existing || existing.score < score) out.set(key, { url: href.href, score, type });
  });
  return [...out.values()].sort((x, y) => y.score - x.score);
}

// ------------------------------------------------------------------ main

/**
 * Facts from one page. `siteDomain` is the business's own registrable
 * domain, used to tell their addresses from everyone else's.
 */
function extractPage(html, pageUrl, siteDomain) {
  const body = String(html || '');
  const $ = cheerio.load(body);
  $('script:not([type="application/ld+json"]), style, noscript, svg').remove();
  // A space at every block boundary, so "<p>9pm</p><p>Tue</p>" reads "9pm Tue", not "9pmTue".
  $('br').replaceWith(' ');
  $('p, div, li, td, th, tr, h1, h2, h3, h4, h5, h6, section, article, header, footer, nav, aside, address, dt, dd, blockquote, figcaption, label, button, option').append(' ');
  const text = $('body').text().replace(/\s+/g, ' ').trim();
  const reload = cheerio.load(body); // the untouched document, for links, forms and JSON-LD
  const ld = jsonLdIn(reload);

  const emailCandidates = [
    ...emailsIn(body, text),
    ...ld.emails.map((e) => ({ email: cleanEmail(e), via: 'jsonld', context: 'Structured business data on the page' })),
  ];
  const emails = [];
  const rejected = [];
  for (const c of emailCandidates) {
    const verdict = judgeEmail(c.email, c.context, siteDomain);
    if (!verdict.keep) {
      if (!rejected.some((r) => r.email === c.email)) rejected.push({ email: c.email, why: verdict.why });
      continue; // eslint-disable-line no-continue
    }
    const entry = {
      email: c.email, via: c.via, context: c.context.slice(0, 240), sameDomain: verdict.sameDomain, freeProvider: verdict.freeProvider, preferred: verdict.preferred, pageUrl,
    };
    const i = emails.findIndex((e) => e.email === entry.email);
    if (i === -1) emails.push(entry);
    else if (emailRank(entry) > emailRank(emails[i])) emails[i] = entry;
  }

  const phones = [];
  reload('a[href^="tel:" i]').each((_, el) => {
    const v = String(reload(el).attr('href') || '').replace(/^tel:/i, '').trim();
    if (v.replace(/\D/g, '').length >= 10) phones.push({ phone: v, via: 'tel' });
  });
  ld.phones.forEach((p) => { if (p.replace(/\D/g, '').length >= 10) phones.push({ phone: p, via: 'jsonld' }); });

  // Social links: anchors first (most reliable), then JSON-LD sameAs, then anything in the raw page.
  const socials = new Map();
  const addSocial = (s, via) => { if (s && !socials.has(s.url)) socials.set(s.url, { ...s, via, pageUrl }); };
  reload('a[href]').each((_, el) => addSocial(classifySocialUrl(reload(el).attr('href')), 'link'));
  ld.sameAs.forEach((u) => addSocial(classifySocialUrl(u), 'jsonld'));
  findSocialUrls(body).forEach((s) => addSocial(s, 'page_source'));

  const lowerHtml = body.toLowerCase();
  const scripts = (body.match(/<script\b/gi) || []).length;
  return {
    pageUrl,
    title: reload('title').first().text().trim().slice(0, 200) || null,
    // What the page says about the business, for personal outreach (untrusted text).
    excerpt: [
      reload('meta[name="description"]').attr('content') || '',
      reload('h1, h2').slice(0, 4).map((_, el) => reload(el).text().replace(/\s+/g, ' ').trim()).get().join(' · '),
      text.slice(0, 600),
    ].filter(Boolean).join('\n').slice(0, 1200),
    emails: emails.sort((a, b) => emailRank(b) - emailRank(a)),
    rejectedEmails: rejected.slice(0, 10),
    phones: [...new Map(phones.map((p) => [p.phone.replace(/\D/g, ''), p])).values()],
    socials: [...socials.values()],
    forms: formsIn(reload, body, pageUrl),
    jsonLd: { name: ld.name, address: ld.address },
    links: siteDomain ? candidateLinks(reload, pageUrl, siteDomain) : [],
    signals: {
      viewport: reload('meta[name="viewport"]').length > 0,
      generator: reload('meta[name="generator"]').attr('content')?.slice(0, 80) || null,
      builders: markersIn(lowerHtml, BUILDERS),
      booking: markersIn(lowerHtml, BOOKING),
      ordering: markersIn(lowerHtml, ORDERING),
      ecommerce: markersIn(lowerHtml, ECOMMERCE),
      copyrightYear: copyrightYear(text),
      textLength: text.length,
      // Very little text but lots of scripts: the content is probably drawn by JavaScript.
      jsRendered: text.length < 250 && scripts >= 5,
    },
  };
}

module.exports = {
  extractPage, judgeEmail, emailRank, cleanEmail, emailsIn, decodeCfEmail,
};
