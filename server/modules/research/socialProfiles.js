'use strict';

const { nameKey } = require('../sales/salesCommon');

/**
 * Recognizing social profile links and judging whether a profile belongs to
 * a business (V2 research engine, LEADZARO_V2_PLAN.md §5).
 *
 * Profiles are only ever *recognized from links*: on the business's own
 * site, or in search results. Facebook and Instagram pages are never
 * fetched; their terms forbid automated collection, and the contact
 * details sit behind a login.
 */

const FACEBOOK_SKIP = /^(sharer|share|plugins|dialog|tr|login|help|policies|policy|privacy|legal|terms|watch|groups|events|hashtag|photo|photos|story\.php|permalink\.php|l\.php|wix|squarespace|godaddy|weebly|wordpress|business|ads|pages\/create|marketplace|gaming|reel|reels|search|people|home\.php|notes|media|profile\.php$)(\/|\.php|\?|$)/i;
const INSTAGRAM_SKIP = new Set(['p', 'reel', 'reels', 'explore', 'accounts', 'stories', 'about', 'developer', 'legal', 'tv', 'direct', 'web', 'static', 'privacy', 'terms', 'instagram']);
const X_SKIP = new Set(['intent', 'share', 'home', 'i', 'search', 'hashtag', 'login', 'signup', 'privacy', 'tos', 'twitter', 'x', 'settings', 'explore', 'messages']);
// Placeholder accounts that website themes link to by default.
const PLACEHOLDER_HANDLES = new Set(['wix', 'squarespace', 'godaddy', 'weebly', 'wordpress', 'facebook', 'instagram', 'twitter', 'youtube', 'tiktok', 'linkedin', 'yourpage', 'yourusername', 'username', 'yourcompany', 'company', 'page', 'elementor', 'themeforest', 'envato', 'shopify']);

function parse(raw) {
  try {
    const text = String(raw || '').trim().replace(/&amp;/g, '&');
    if (!text) return null;
    return new URL(/^https?:\/\//i.test(text) ? text : `https://${text.replace(/^\/\//, '')}`);
  } catch {
    return null;
  }
}

function firstSegment(url) {
  return decodeURIComponent(url.pathname.split('/').filter(Boolean)[0] || '');
}

/**
 * A social profile link → { kind, url (canonical), handle } or null when it
 * isn't a profile (share buttons, plugins, posts, placeholders).
 */
function classifySocialUrl(raw) {
  const url = parse(raw);
  if (!url || !['http:', 'https:'].includes(url.protocol)) return null;
  const host = url.hostname.toLowerCase().replace(/^(www|m|web|mobile|business|en-gb|en)\./, '');
  const path = url.pathname.replace(/\/+$/, '');
  const seg = firstSegment(url);

  if (['facebook.com', 'fb.com', 'fb.me'].includes(host)) {
    if (/^\/profile\.php$/i.test(path)) {
      const id = String(url.searchParams.get('id') || '').replace(/\D/g, '');
      return id.length >= 6 ? { kind: 'facebook', url: `https://www.facebook.com/profile.php?id=${id}`, handle: id } : null;
    }
    const rest = `${path.replace(/^\//, '')}${url.search}`;
    if (!rest || FACEBOOK_SKIP.test(rest)) return null;
    let handle = path.replace(/^\//, '');
    if (/^pages\//i.test(handle)) handle = handle.replace(/^pages\/(?:category\/[^/]+\/)?/i, '');
    const [name, second] = handle.split('/');
    if (!name || name.length > 100 || PLACEHOLDER_HANDLES.has(name.toLowerCase())) return null;
    // A short number is not a page ("facebook.com/2008/fbml" is an old XML namespace); page ids are long.
    if (/^\d+$/.test(name) && name.length < 6) return null;
    // Older page addresses are "Page-Name/<page id>": the id is what identifies the page.
    const pagePath = second && /^\d{6,}$/.test(second) ? `${name}/${second}` : name;
    return { kind: 'facebook', url: `https://www.facebook.com/${pagePath}`, handle: name };
  }
  if (host === 'instagram.com' || host === 'instagr.am') {
    if (!seg || INSTAGRAM_SKIP.has(seg.toLowerCase()) || !/^[A-Za-z0-9._]{1,30}$/.test(seg) || PLACEHOLDER_HANDLES.has(seg.toLowerCase())) return null;
    return { kind: 'instagram', url: `https://www.instagram.com/${seg}/`, handle: seg };
  }
  if (host === 'tiktok.com') {
    if (!/^@[A-Za-z0-9._]{2,24}$/.test(seg)) return null;
    return { kind: 'tiktok', url: `https://www.tiktok.com/${seg}`, handle: seg.slice(1) };
  }
  if (host === 'youtube.com') {
    const parts = path.split('/').filter(Boolean);
    if (/^@[\w.-]{3,30}$/.test(parts[0] || '')) return { kind: 'youtube', url: `https://www.youtube.com/${parts[0]}`, handle: parts[0].slice(1) };
    if (['channel', 'c', 'user'].includes(parts[0]) && parts[1]) return { kind: 'youtube', url: `https://www.youtube.com/${parts[0]}/${parts[1]}`, handle: parts[1] };
    return null;
  }
  if (host === 'linkedin.com') {
    const parts = path.split('/').filter(Boolean);
    if (['company', 'in', 'school'].includes(parts[0]) && parts[1]) return { kind: 'linkedin', url: `https://www.linkedin.com/${parts[0]}/${parts[1]}`, handle: parts[1], person: parts[0] === 'in' };
    return null;
  }
  if (host === 'x.com' || host === 'twitter.com') {
    if (!/^[A-Za-z0-9_]{1,15}$/.test(seg) || X_SKIP.has(seg.toLowerCase()) || PLACEHOLDER_HANDLES.has(seg.toLowerCase())) return null;
    return { kind: 'x', url: `https://x.com/${seg}`, handle: seg };
  }
  if (host === 'yelp.com') {
    const parts = path.split('/').filter(Boolean);
    if (parts[0] === 'biz' && parts[1]) return { kind: 'yelp', url: `https://www.yelp.com/biz/${parts[1]}`, handle: parts[1] };
    return null;
  }
  if (host === 'linktr.ee') {
    if (!/^[A-Za-z0-9._]{2,40}$/.test(seg)) return null;
    return { kind: 'linktree', url: `https://linktr.ee/${seg}`, handle: seg };
  }
  return null;
}

/** Social profile links anywhere in a block of HTML or text (scripts included: some builders put them there). */
function findSocialUrls(text) {
  const found = new Map();
  const re = /https?:\/\/(?:[a-z0-9-]+\.)?(?:facebook\.com|fb\.com|fb\.me|instagram\.com|instagr\.am|tiktok\.com|youtube\.com|linkedin\.com|x\.com|twitter\.com|yelp\.com|linktr\.ee)\/[^\s"'<>\\)]{1,250}/gi;
  for (const m of String(text || '').matchAll(re)) {
    const c = classifySocialUrl(m[0]);
    if (c && !found.has(c.url)) found.set(c.url, c);
  }
  return [...found.values()];
}

const squash = (s) => String(s || '').replace(/\s+/g, '');

/**
 * How much a handle or profile title resembles the business name:
 * 'strong' (clearly theirs), 'partial' (shares a distinctive word) or 'none'.
 */
function nameResemblance(textOrHandle, businessName) {
  const a = nameKey(String(textOrHandle || '').replace(/[-_.@]/g, ' ').replace(/\d{6,}/g, ''));
  const b = nameKey(businessName);
  if (!a || !b) return 'none';
  const sa = squash(a);
  const sb = squash(b);
  if (sa.length >= 4 && (sa.includes(sb) || sb.includes(sa))) return 'strong';
  if (sb.length >= 8 && (sa.includes(sb.slice(0, 8)) || (sa.length >= 8 && sb.includes(sa.slice(0, 8))))) return 'strong';
  const generic = new Set(['pizza', 'pizzeria', 'restaurant', 'landscaping', 'landscape', 'roofing', 'barber', 'barbershop', 'salon', 'nail', 'nails', 'spa', 'auto', 'repair', 'services', 'service', 'shop', 'cafe', 'deli', 'bakery', 'contracting', 'construction', 'cleaning', 'home', 'and', 'of', 'llc', 'inc']);
  const words = b.split(' ').filter((w) => w.length >= 4 && !generic.has(w));
  return words.some((w) => sa.includes(w)) ? 'partial' : 'none';
}

module.exports = {
  classifySocialUrl, findSocialUrls, nameResemblance,
};
