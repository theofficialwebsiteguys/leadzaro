'use strict';

/**
 * A business name reduced to the words that matter, for comparing names
 * written differently in different places ("The Tea Room, LLC" → "tea room").
 * Kept free of other modules so the open-data loader can use it without
 * loading the app.
 */
function cleanName(name) {
  return String(name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase() // "Café" → "cafe"
    .replace(/&/g, ' and ')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\b(the|llc|inc|co|corp|corporation|company|ltd|pllc|pc)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** The cleaned name, or null when it is too short to compare safely on its own. */
function nameKey(name) {
  const cleaned = cleanName(name);
  return cleaned.length >= 4 ? cleaned : null;
}

/** A US phone number's last ten digits, or null. */
function phoneDigits(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : null;
}

module.exports = { cleanName, nameKey, phoneDigits };
