'use strict';

const { cleanName, nameKey, phoneDigits } = require('../../core/text/nameKey');

/**
 * Decides whether an entry on the public business list is the business we
 * are researching (ADR 0023). Nothing here ever says "confirmed": the list
 * can be out of date, so a person checks the page or address first.
 *
 *   likely    same phone number and a similar name, or the same name at the
 *             same spot (or exactly the same name in the same town)
 *   possible  same phone number under another name nearby, or a name that
 *             only partly agrees, next door
 */

const NEARBY = { lat: 0.0025, lng: 0.0033 }; // a box about 900 ft each way
const SAME_NAME_METERS = 250;
const SIMILAR_NAME_METERS = 60;
const SAME_PHONE_METERS = 3000; // numbers get reassigned, and some listings carry junk ones

// Words that say what a business does, not which one it is.
const GENERIC = new Set(('pizza pizzeria restaurant ristorante trattoria grill kitchen bar cafe coffee deli bakery bagels diner catering food market grocery '
  + 'landscaping landscape landscapes landscapers lawn garden tree roofing roofers roof siding gutters barber barbers barbershop salon salons hair nail nails spa beauty unisex cuts cutz styles '
  + 'auto automotive car cars repair repairs collision body tire tires towing services service shop store center centre studio studios group solutions systems '
  + 'contracting contractor contractors construction builders building plumbing plumber heating cooling hvac electric electrical electrician painting painters flooring tile masonry paving fence fencing '
  + 'cleaning cleaners laundry home homes house improvement improvements design designs fitness gym dental dentistry dentist medical health wellness pet pets grooming '
  + 'flowers florist jewelry law legal insurance realty real estate and son sons brothers bros family general professional american new best quality custom express plus').split(' '));
const SMALL = new Set(['and', 'of', 'at', 'in', 'on', 'for', 'by', 'a', 'an', 'ny', 'nj', 'ct', 'usa']);

const squash = (s) => s.replace(/\s+/g, '');

/** "Tony"/"Tonys", "pizza"/"pizzeria", "landscape"/"landscaping": the same word in another form. */
function sameWord(a, b) {
  if (a === b || a === `${b}s` || b === `${a}s`) return true;
  const trade = GENERIC.has(a) && GENERIC.has(b); // looser for trades than for names
  const short = Math.min(a.length, b.length);
  let shared = 0;
  while (shared < short && a[shared] === b[shared]) shared += 1;
  return trade ? shared >= 4 && shared >= short * 0.75 : shared >= 5 && shared >= short * 0.85;
}

// "QQ Nails (Westchester Mall 3rd floor)" and "Bellini Nail & Spa | White Plains" are about the first part.
const mainPart = (name) => String(name || '').replace(/\([^)]*\)/g, ' ').split('|')[0];

/**
 * How alike two business names are: 'strong', 'partial' (shares a telling
 * word), 'trade' (agrees only on what they do) or 'none'. Words from the
 * town's name never count.
 */
function compareNames(listed, ours, town = '') {
  const a = cleanName(mainPart(listed)) || cleanName(listed);
  const b = cleanName(mainPart(ours)) || cleanName(ours);
  if (!a || !b) return 'none';
  if (squash(a) === squash(b)) return 'strong';
  const places = new Set(String(town || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const words = (key) => key.split(' ').filter((w) => !SMALL.has(w));
  const [short, long] = [words(a), words(b)].sort((x, y) => x.length - y.length);
  if (!short.length) return 'none';
  const matched = short.filter((w) => long.some((other) => sameWord(w, other)));
  const distinctive = (w) => w.length >= 3 && !GENERIC.has(w) && !places.has(w);
  const telling = matched.filter(distinctive);
  if (!telling.length) return short.length >= 2 && matched.length === short.length && !short.every((w) => places.has(w)) ? 'trade' : 'none';
  if (matched.length === short.length) {
    if (short.length >= 2) return 'strong';
    // One word ("Tony's") is the same business only when the rest just says what it does or where.
    return long.every((w) => sameWord(w, short[0]) || GENERIC.has(w) || places.has(w)) ? 'strong' : 'partial';
  }
  if (matched.length >= 2 && matched.length >= short.length * 0.75) return 'strong';
  const [sa, sb] = [squash(a), squash(b)].sort((x, y) => x.length - y.length);
  if (sa.length >= 10 && sb.includes(sa)) return 'strong'; // "auto body" / "autobody"
  return 'partial';
}

function metersBetween(a, b) {
  const lat = (a.lat - b.lat) * 111320;
  const lng = (a.lng - b.lng) * 111320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.sqrt(lat * lat + lng * lng);
}

function distanceText(meters) {
  if (meters <= 40) return 'at the same address';
  return `about ${Math.max(50, Math.round((meters * 3.28084) / 50) * 50)} feet away`;
}

const sameTown = (place, facts) => Boolean(place.locality && facts.city) && place.locality.trim().toLowerCase() === String(facts.city).trim().toLowerCase();

/** One entry judged against the business, or null when it isn't a match. */
function judge(place, facts, position) {
  const phone = phoneDigits(facts.phone);
  const samePhone = Boolean(phone) && (place.phones || []).includes(phone);
  const looks = compareNames(place.name, facts.name, `${facts.city || ''} ${place.locality || ''} ${facts.state || ''}`);
  const exact = position && !position.approximate ? metersBetween(position, place) : null;
  const listed = `“${place.name}”${place.locality ? `, ${place.locality}` : ''}`;
  const named = looks === 'strong' || looks === 'partial';
  if (samePhone) {
    const near = exact !== null ? exact <= SAME_PHONE_METERS : sameTown(place, facts);
    if (!named && !near) return null;
    return !named
      ? { confidence: 'possible', match: 'phone', score: 50, why: `The public business list has the same phone number under another name: ${listed}.` }
      : { confidence: 'likely', match: 'phone_name', score: looks === 'strong' ? 100 : 90, why: `On the public business list as ${listed}, with the same phone number.` };
  }
  if (exact !== null) {
    if (looks === 'strong' && exact <= SAME_NAME_METERS) return { confidence: 'likely', match: 'name_place', score: 80 - exact / 25, why: `On the public business list as ${listed}, ${distanceText(exact)}.` };
    if ((looks === 'partial' || looks === 'trade') && exact <= SIMILAR_NAME_METERS) return { confidence: 'possible', match: 'similar_name', score: 30 - exact / 10, why: `The public business list has a similar name ${distanceText(exact)}: ${listed}.` };
    return null;
  }
  if (nameKey(place.name) && nameKey(place.name) === nameKey(facts.name) && sameTown(place, facts)) return { confidence: 'likely', match: 'name_town', score: 70, why: `On the public business list as ${listed}: the same name in the same town.` };
  return null;
}

/** The best match. When even that is only possible, the next one too, so a person can pick. */
function matchPlaces(rows, facts, position) {
  const judged = rows
    .map((place) => ({ place, ...(judge(place, facts, position) || { score: 0 }) }))
    .filter((m) => m.score > 0)
    .sort((a, b) => b.score - a.score || (b.place.confidence || 0) - (a.place.confidence || 0));
  if (!judged.length) return [];
  return judged[0].confidence === 'likely' ? judged.slice(0, 1) : judged.slice(0, 2);
}

module.exports = { matchPlaces, compareNames, NEARBY };
