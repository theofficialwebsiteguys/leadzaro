'use strict';

const { STAGES, CLOSED_STAGES } = require('./pipelineCatalog');

const OPEN_STAGES = STAGES.filter((s) => !CLOSED_STAGES.has(s));

/**
 * A first-pass, rule-based engagement score (0-100) — not machine
 * learning, just a transparent, explainable heuristic combining signals
 * already available on the source Lead and the Opportunity itself:
 * product-fit (no website = the core thing Website Guys sells),
 * business establishment (reviews/rating as a rough budget proxy),
 * pipeline progress, and recency of activity. Deliberately simple and
 * easy to retune; every contributing factor is named in the returned
 * reason so a human can see why a score is what it is and override it
 * with their own judgment at any time (see `updateStage`).
 */
function computeAutoScore({
  hasWebsite, rating, reviewCount, stage, lastActivityAt,
}) {
  const parts = [];
  let score = 0;

  if (hasWebsite) {
    score += 10;
    parts.push('has a website (+10)');
  } else {
    score += 30;
    parts.push('no website (+30)');
  }

  if (typeof reviewCount === 'number' && reviewCount > 0) {
    const points = Math.min(20, Math.round(reviewCount / 5));
    score += points;
    parts.push(`${reviewCount} reviews (+${points})`);
  }

  const numericRating = rating === null || rating === undefined ? null : Number(rating);
  if (numericRating) {
    const points = Math.round((numericRating / 5) * 20);
    score += points;
    parts.push(`${numericRating}★ rating (+${points})`);
  }

  const stageIndex = OPEN_STAGES.indexOf(stage);
  if (stageIndex > 0) {
    const points = Math.round((stageIndex / (OPEN_STAGES.length - 1)) * 20);
    score += points;
    parts.push(`pipeline progress: ${stage} (+${points})`);
  }

  if (lastActivityAt) {
    const daysSince = (Date.now() - new Date(lastActivityAt).getTime()) / 86400000;
    if (daysSince <= 7) {
      score += 10;
      parts.push('active in the last 7 days (+10)');
    } else if (daysSince <= 30) {
      score += 5;
      parts.push('active in the last 30 days (+5)');
    }
  }

  score = Math.max(0, Math.min(100, score));
  return { score, reason: `Auto-calculated (${score}/100): ${parts.join(', ')}` };
}

const CONFIDENCE_WEIGHT = { confirmed: 1, likely: 0.8, possible: 0.4 };

/**
 * Kept on file but never a reason to contact someone by itself (ADR 0022):
 * load speed differs by phone and connection, so one automatic test isn't a
 * fact the owner would recognise. A person can confirm it to use it.
 */
const BACKGROUND_CATEGORIES = ['slow_mobile'];
const isBackgroundFinding = (f) => BACKGROUND_CATEGORIES.includes(f.category) && f.status !== 'confirmed';
const FREE_MAIL = /@(gmail|yahoo|hotmail|outlook|aol|icloud|live|msn|me)\./i;

/**
 * Outreach priority (Leadzaro V2, ADR 0019): how worthwhile and how easy it
 * is to reach out now, 0-100, with plain-language reasons such as
 * "No website · Facebook page confirmed · Fits Website Build". Rules only;
 * conversion-weighted scoring waits for real reply data.
 *
 *   findings:      [{ category, label, priority, confidence, status, suggestedService }]
 *   contactPoints: [{ kind, value, confidence, status }]
 */
function outreachPriority({
  findings = [], contactPoints = [], doNotContact = false, isClient = false, contactedBefore = false,
}) {
  const reasons = [];
  if (doNotContact) return { score: 0, reasons: ['Marked do not contact'] };
  if (isClient) return { score: 0, reasons: ['Already a client'] };

  // Opportunity strength: the strongest open finding, plus a little for each extra one.
  const open = findings.filter((f) => f.status !== 'dismissed' && !isBackgroundFinding(f))
    .map((f) => ({ ...f, weight: (f.priority || 0) * (f.status === 'confirmed' ? 1 : (CONFIDENCE_WEIGHT[f.confidence] ?? 0.5)) }))
    .sort((a, b) => b.weight - a.weight);
  let score = 0;
  if (open.length) {
    score += Math.round(open[0].weight * 1.5) + Math.min(10, (open.length - 1) * 3);
    reasons.push(...open.slice(0, 2).map((f) => f.label));
  } else {
    reasons.push('No opportunity recorded yet');
  }

  // Contactability: the best way to reach them.
  const active = contactPoints.filter((p) => p.status !== 'rejected');
  const has = (kind, min = 'likely') => active.find((p) => p.kind === kind && (CONFIDENCE_WEIGHT[p.confidence] ?? 0) >= CONFIDENCE_WEIGHT[min]);
  const email = has('email');
  if (email) {
    score += 25;
    reasons.push(FREE_MAIL.test(email.value) ? 'Public email address' : 'Email on their own domain');
  } else if (has('facebook', 'confirmed') || has('instagram', 'confirmed')) {
    score += 18;
    reasons.push(has('facebook', 'confirmed') ? 'Facebook page confirmed' : 'Instagram confirmed');
  } else if (has('contact_form', 'possible')) {
    score += 12;
    reasons.push('Contact form on their site');
  } else if (has('facebook') || has('instagram')) {
    score += 8;
    reasons.push('Social profile not yet confirmed');
  } else {
    reasons.push('No way to reach them yet');
  }

  // Service fit: a finding mapped to one of the brand's services.
  const fit = open.find((f) => f.suggestedService);
  if (fit) {
    score += 15;
    reasons.push(`Fits ${fit.suggestedService}`);
  }
  if (contactedBefore) {
    score -= 15;
    reasons.push('Contacted before');
  }
  return { score: Math.max(0, Math.min(100, score)), reasons };
}

module.exports = {
  computeAutoScore, outreachPriority, isBackgroundFinding, CONFIDENCE_WEIGHT,
};
