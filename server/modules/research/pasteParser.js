'use strict';

const { toE164 } = require('../sales/salesCommon');
const { emailsIn, judgeEmail } = require('./extract');
const { classifySocialUrl } = require('./socialProfiles');

/**
 * "Paste anything" (Leadzaro V2, ADR 0019): an employee copies a Facebook
 * About section, a Yelp page or an email signature into Leadzaro, and this
 * pulls out the emails, phone numbers, website and social profiles. Nothing
 * is fetched; the text is only read.
 */

const MAX_TEXT = 20000;
const URL_RE = /\b((?:https?:\/\/)?(?:www\.)?[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.[a-z]{2,24}(?:\/[^\s<>"'()]*)?)/gi;
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\b[2-9]\d{2}\)?[\s.-]?[2-9]\d{2}[\s.-]?\d{4}\b/g;
const NOT_A_SITE = /^(gmail|yahoo|hotmail|outlook|aol|icloud|me|live|msn|comcast|verizon|optonline|att)\.(com|net)$/i;

function parsePastedText(raw) {
  const text = String(raw || '').slice(0, MAX_TEXT);
  const items = [];
  const seen = new Set();
  const add = (item) => {
    const key = `${item.kind}:${item.value}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };

  for (const found of emailsIn(text, text)) {
    const verdict = judgeEmail(found.email, '', null);
    if (verdict.keep) add({ kind: 'email', value: found.email, url: null, label: found.email });
  }

  for (const match of text.matchAll(PHONE_RE)) {
    const e164 = toE164(match[0]);
    if (e164) add({ kind: 'phone', value: e164, url: `tel:${e164}`, label: match[0].trim() });
  }

  for (const match of text.matchAll(URL_RE)) {
    let candidate = match[1].replace(/[.,;:!?)]+$/, '');
    // Skip the domain half of an email address.
    const before = text[match.index - 1];
    if (before === '@') continue; // eslint-disable-line no-continue
    if (!/^https?:\/\//i.test(candidate)) candidate = `https://${candidate}`;
    let url;
    try { url = new URL(candidate); } catch { continue; } // eslint-disable-line no-continue
    const social = classifySocialUrl(url.href);
    if (social) {
      add({
        kind: social.kind, value: social.url.toLowerCase(), url: social.url, label: social.handle ? `@${social.handle}` : social.url,
      });
      continue; // eslint-disable-line no-continue
    }
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    if (NOT_A_SITE.test(host) || /\.(png|jpe?g|gif|webp|pdf)$/i.test(url.pathname)) continue; // eslint-disable-line no-continue
    // A known platform we don't track as a contact method (e.g. a facebook.com/sharer link) is not their website.
    if (/(^|\.)(facebook|instagram|tiktok|youtube|linkedin|twitter|x|yelp|google|apple|bing)\.com$/i.test(host)) continue; // eslint-disable-line no-continue
    add({
      kind: 'website', value: `${url.protocol}//${url.hostname.toLowerCase()}${url.pathname === '/' ? '' : url.pathname}`.replace(/\/$/, ''), url: url.href, label: host,
    });
  }

  return items.slice(0, 30);
}

module.exports = { parsePastedText };
