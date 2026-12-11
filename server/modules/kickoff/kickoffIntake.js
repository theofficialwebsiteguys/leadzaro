'use strict';

const { sensitiveDataProblem } = require('../clients/sensitiveData');
const { isEmail } = require('../sales/salesCommon');

/**
 * The kickoff intake (ADR 0018): what a client can tell us, normalized and
 * validated on the server, which is the authority — the browser's own
 * checks are only a convenience. Only the essentials are required.
 *
 * "I'm not sure" is a real answer, not a missing one. Material questions
 * keep four distinct states so the team can tell missing materials apart
 * from things the client wants guidance on:
 *   have  — they have it (and may upload it)
 *   none  — "I don't have this"
 *   later — "I'll send it later"
 *   help  — "I'm not sure — help me with this"
 */

const GOALS = ['more_calls', 'show_work', 'bookings', 'sell_online', 'share_info', 'look_professional', 'help_decide'];
const YES_NO_UNSURE = ['yes', 'no', 'unsure'];
const DOMAIN_MANAGEMENT = ['transfer', 'keep', 'discuss'];
const SERVICE_AREA_MODES = ['local', 'online'];
const MATERIAL_STATES = ['have', 'none', 'later', 'help'];
const COLOR_STATES = ['have', 'none', 'help'];
const PAGES_MODES = ['choose', 'recommend'];
const FEATURES_MODES = ['choose', 'none', 'unsure'];
const COMMUNICATION = ['email', 'phone', 'text', 'no_preference'];

const PAGE_OPTIONS = ['home', 'about', 'services', 'contact', 'gallery', 'menu', 'pricing', 'faq', 'testimonials', 'booking', 'blog'];
const FEATURE_OPTIONS = ['contact_form', 'online_booking', 'online_store', 'photo_gallery', 'menu', 'reviews', 'blog', 'map', 'newsletter', 'customer_accounts', 'integrations'];

const LABELS = {
  goal: {
    more_calls: 'Get more calls and inquiries',
    show_work: 'Show off our work',
    bookings: 'Take bookings or appointments',
    sell_online: 'Sell products online',
    share_info: 'Share information (hours, menu, services)',
    look_professional: 'Look established and trustworthy',
    help_decide: 'Help me decide',
  },
  page: {
    home: 'Home', about: 'About', services: 'Services', contact: 'Contact', gallery: 'Gallery', menu: 'Menu', pricing: 'Pricing', faq: 'FAQ', testimonials: 'Testimonials', booking: 'Booking', blog: 'Blog / news',
  },
  feature: {
    contact_form: 'Contact form',
    online_booking: 'Online booking',
    online_store: 'Online store',
    photo_gallery: 'Photo gallery',
    menu: 'Menu',
    reviews: 'Reviews or testimonials',
    blog: 'Blog / news',
    map: 'Map and directions',
    newsletter: 'Newsletter sign-up',
    customer_accounts: 'Customer accounts or logins',
    integrations: 'Connect to other software',
  },
  communication: {
    email: 'Email', phone: 'Phone call', text: 'Text message', no_preference: 'No preference',
  },
  material: {
    logo: 'Logo', photos: 'Business photos', content: 'Written content, service lists, menus or pricing', colors: 'Brand colors',
  },
};

const LIMITS = {
  businessName: 150,
  description: 1500,
  serviceArea: 300,
  contactName: 150,
  email: 254,
  phone: 50,
  goalDetails: 1000,
  url: 500,
  domain: 253,
  domainAlternatives: 500,
  domainNotes: 500,
  links: 1500,
  pagesOther: 500,
  featureNotes: 1500,
  contentNotes: 2000,
  colors: 300,
  notes: 2000,
};

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

const KEY_PATTERN = /\b(api[\s_-]?key|secret|access[\s_-]?token)\b\s*[:=]\s*\S{6,}/i;
const PASSWORD_PATTERN = /\b(?:pass(?:word)?|passwd|pwd)\s*[:=]\s*\S+/i;
const NO_SECRETS = 'Please don’t include passwords, keys or card numbers here — we’ll set up access with you personally.';

/**
 * Free text gets the full secrets check (passwords, keys, card numbers).
 * Links get only the password/key check — long numeric ids in social
 * links would otherwise trip the card-number heuristic. Email and phone
 * are checked by format instead.
 */
function secretProblem(value, kind) {
  if (kind === 'plain' || !value) return false;
  if (KEY_PATTERN.test(value) || PASSWORD_PATTERN.test(value)) return true;
  return kind === 'text' && Boolean(sensitiveDataProblem(value));
}

function oneOf(value, allowed) {
  return allowed.includes(value) ? value : null;
}

/**
 * Normalizes raw input into the stored shape and collects field errors.
 * `essentialsRequired` is false for follow-up updates after payment, which
 * only touch the optional sections.
 */
function normalizeAnswers(raw, { essentialsRequired = true } = {}) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const errors = {};

  const str = (path, value, max, { required = false, label, kind = 'text' } = {}) => {
    const v = text(value);
    if (required && !v) errors[path] = `${label} is required.`;
    else if (v.length > max) errors[path] = `Keep this under ${max.toLocaleString('en-US')} characters.`;
    else if (secretProblem(v, kind)) errors[path] = NO_SECRETS;
    return v.slice(0, max);
  };

  const business = input.business || {};
  const contact = input.contact || {};
  const goal = input.goal || {};
  const area = business.serviceArea || {};
  const required = essentialsRequired;

  const answers = {
    business: {
      name: str('business.name', business.name, LIMITS.businessName, { required, label: 'Business name' }),
      description: str('business.description', business.description, LIMITS.description, { required, label: 'A short description of your business' }),
      serviceArea: {
        mode: oneOf(area.mode, SERVICE_AREA_MODES),
        text: str('business.serviceArea.text', area.text, LIMITS.serviceArea),
      },
    },
    contact: {
      name: str('contact.name', contact.name, LIMITS.contactName, { required, label: 'Your name' }),
      email: str('contact.email', contact.email, LIMITS.email, { required, label: 'Email', kind: 'plain' }).toLowerCase(),
      phone: str('contact.phone', contact.phone, LIMITS.phone, { required, label: 'Phone', kind: 'plain' }),
    },
    goal: {
      primary: oneOf(goal.primary, GOALS),
      details: str('goal.details', goal.details, LIMITS.goalDetails),
    },
  };

  if (required) {
    if (!answers.business.serviceArea.mode) errors['business.serviceArea.mode'] = 'Choose where you serve customers.';
    else if (answers.business.serviceArea.mode === 'local' && !answers.business.serviceArea.text) errors['business.serviceArea.text'] = 'Tell us the town, city or area you serve.';
    if (!answers.goal.primary) errors['goal.primary'] = 'Choose a main goal, or “Help me decide”.';
  }
  if (answers.contact.email && !isEmail(answers.contact.email)) errors['contact.email'] = 'Enter an email address like name@yourbusiness.com.';
  if (answers.contact.phone && answers.contact.phone.replace(/\D/g, '').length < 7) errors['contact.phone'] = 'Enter a phone number we can reach you at.';

  Object.assign(answers, normalizeOptional(input, str));
  return { answers, errors };
}

/** The optional sections — also the only ones a client can change after paying. */
function normalizeOptional(input, str) {
  const site = input.existingWebsite || {};
  const domain = input.domain || {};
  const pages = input.pages || {};
  const features = input.features || {};
  const materials = input.materials || {};
  const material = (key, states) => {
    const m = materials[key] || {};
    return { status: oneOf(m.status, states) };
  };

  return {
    existingWebsite: {
      status: oneOf(site.status, YES_NO_UNSURE),
      url: str('existingWebsite.url', site.url, LIMITS.url, { kind: 'url' }),
    },
    domain: {
      status: oneOf(domain.status, YES_NO_UNSURE),
      address: str('domain.address', domain.address, LIMITS.domain, { kind: 'url' }),
      preferred: str('domain.preferred', domain.preferred, LIMITS.domain, { kind: 'url' }),
      alternatives: str('domain.alternatives', domain.alternatives, LIMITS.domainAlternatives, { kind: 'url' }),
      helpChoose: domain.helpChoose === true,
      management: oneOf(domain.management, DOMAIN_MANAGEMENT),
      notes: str('domain.notes', domain.notes, LIMITS.domainNotes),
    },
    social: { links: str('social.links', (input.social || {}).links, LIMITS.links, { kind: 'url' }) },
    pages: {
      mode: oneOf(pages.mode, PAGES_MODES),
      selected: [...new Set((Array.isArray(pages.selected) ? pages.selected : []).filter((p) => PAGE_OPTIONS.includes(p)))],
      other: str('pages.other', pages.other, LIMITS.pagesOther),
    },
    features: {
      mode: oneOf(features.mode, FEATURES_MODES),
      selected: [...new Set((Array.isArray(features.selected) ? features.selected : []).filter((f) => FEATURE_OPTIONS.includes(f)))],
      notes: str('features.notes', features.notes, LIMITS.featureNotes),
    },
    materials: {
      logo: material('logo', MATERIAL_STATES),
      photos: material('photos', MATERIAL_STATES),
      content: { ...material('content', MATERIAL_STATES), notes: str('materials.content.notes', (materials.content || {}).notes, LIMITS.contentNotes) },
      colors: { ...material('colors', COLOR_STATES), value: str('materials.colors.value', (materials.colors || {}).value, LIMITS.colors) },
    },
    inspiration: { links: str('inspiration.links', (input.inspiration || {}).links, LIMITS.links, { kind: 'url' }) },
    communication: { preferred: oneOf((input.communication || {}).preferred, COMMUNICATION) },
    notes: str('notes', input.notes, LIMITS.notes),
  };
}

/** The sections a client may still change after paying (they add, never re-do the essentials). */
const FOLLOW_UP_SECTIONS = ['existingWebsite', 'domain', 'social', 'pages', 'features', 'materials', 'inspiration', 'communication', 'notes'];

function mergeFollowUp(current, raw) {
  const { answers, errors } = normalizeAnswers({ ...current, ...pick(raw, FOLLOW_UP_SECTIONS) }, { essentialsRequired: false });
  const merged = { ...current };
  for (const key of FOLLOW_UP_SECTIONS) if (raw && raw[key] !== undefined) merged[key] = answers[key];
  const relevant = Object.fromEntries(Object.entries(errors).filter(([path]) => FOLLOW_UP_SECTIONS.includes(path.split('.')[0])));
  return { answers: merged, errors: relevant };
}

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return {};
  return Object.fromEntries(keys.filter((k) => obj[k] !== undefined).map((k) => [k, obj[k]]));
}

/**
 * What still needs attention, as structured items the confirmation page,
 * emails and the team's view all share: help requests, things promised
 * later, and materials the client said they have but hasn't uploaded yet.
 */
function outstandingItems(answers, assets = []) {
  const items = [];
  const add = (key, label, kind) => items.push({ key, label, kind });
  const stored = (kind) => assets.some((a) => a.kind === kind && a.status !== 'removed');
  const m = answers.materials || {};

  if (answers.goal?.primary === 'help_decide') add('goal', 'Choosing the main goal for your website', 'help');
  if (answers.domain?.status === 'unsure') add('domain', 'Checking whether you already have a domain', 'help');
  if (answers.domain?.status === 'no' && answers.domain?.helpChoose) add('domain', 'Choosing your website address (domain)', 'help');
  if (answers.domain?.status === 'yes' && (!answers.domain.management || answers.domain.management === 'discuss')) add('domain_management', 'Deciding where your domain is managed', 'help');
  if (answers.pages?.mode === 'recommend') add('pages', 'Recommending which pages make sense', 'help');
  if (answers.features?.mode === 'unsure') add('features', 'Working out which features you need', 'help');

  for (const key of ['logo', 'photos', 'content']) {
    const status = m[key]?.status;
    const label = LABELS.material[key];
    if (status === 'help') add(key, key === 'logo' ? 'Figuring out which logo files you have' : key === 'photos' ? 'Figuring out which photos to use' : 'Getting your website content together', 'help');
    if (status === 'later') add(key, label, 'later');
    const uploadKind = key === 'photos' ? 'photo' : key;
    if (status === 'have' && !stored(uploadKind) && !(key === 'content' && m.content?.notes)) add(key, label, 'upload');
  }
  if (m.colors?.status === 'help') add('colors', 'Choosing brand colors', 'help');
  return items;
}

/** Requested features are requests to discuss — never included or authorized by selecting them. */
function requestedExtras(answers) {
  return (answers.features?.selected || []).map((f) => LABELS.feature[f] || f);
}

/** Plain-text summary for the team's notification and the handoff note. */
function summaryLines(answers, assets = []) {
  const lines = [];
  const b = answers.business || {};
  const c = answers.contact || {};
  lines.push(`Business: ${b.name}`);
  if (b.description) lines.push(`What they do: ${b.description}`);
  lines.push(`Serves: ${b.serviceArea?.mode === 'online' ? `Online${b.serviceArea.text ? ` (${b.serviceArea.text})` : ''}` : b.serviceArea?.text || '—'}`);
  lines.push(`Contact: ${c.name} · ${c.email} · ${c.phone}`);
  if (answers.communication?.preferred) lines.push(`Prefers: ${LABELS.communication[answers.communication.preferred]}`);
  lines.push(`Main goal: ${LABELS.goal[answers.goal?.primary] || '—'}${answers.goal?.details ? ` — ${answers.goal.details}` : ''}`);
  if (answers.existingWebsite?.url) lines.push(`Current website: ${answers.existingWebsite.url}`);
  const d = answers.domain || {};
  if (d.status === 'yes') lines.push(`Domain: has one${d.address ? ` (${d.address})` : ''}${d.management ? ` — ${{ transfer: 'wants us to manage it', keep: 'keeping it with current provider', discuss: 'wants to discuss' }[d.management]}` : ''}`);
  if (d.status === 'no') lines.push(`Domain: needs one${d.preferred ? ` — prefers ${d.preferred}` : ''}${d.alternatives ? ` (alternatives: ${d.alternatives})` : ''}${d.helpChoose ? ' — wants help choosing' : ''}`);
  if (d.status === 'unsure') lines.push(`Domain: not sure${d.notes ? ` — ${d.notes}` : ''}`);
  if (answers.pages?.mode === 'recommend') lines.push('Pages: wants a recommendation');
  else if (answers.pages?.selected?.length || answers.pages?.other) lines.push(`Pages: ${[...answers.pages.selected.map((p) => LABELS.page[p]), answers.pages.other].filter(Boolean).join(', ')}`);
  const extras = requestedExtras(answers);
  if (extras.length) lines.push(`Requested features (to discuss and quote if beyond the standard service): ${extras.join(', ')}`);
  if (answers.features?.mode === 'unsure') lines.push('Features: not sure yet');
  if (answers.features?.notes) lines.push(`Feature notes: ${answers.features.notes}`);
  if (answers.materials?.colors?.value) lines.push(`Brand colors: ${answers.materials.colors.value}`);
  if (answers.social?.links) lines.push(`Social: ${answers.social.links.replace(/\s+/g, ' ')}`);
  if (answers.inspiration?.links) lines.push(`Inspiration: ${answers.inspiration.links.replace(/\s+/g, ' ')}`);
  if (answers.materials?.content?.notes) lines.push(`Content notes: ${answers.materials.content.notes}`);
  if (answers.notes) lines.push(`Notes: ${answers.notes}`);
  const files = assets.filter((a) => a.status !== 'removed');
  lines.push(`Files uploaded: ${files.length ? files.map((a) => a.originalName).join(', ') : 'none yet'}`);
  const outstanding = outstandingItems(answers, assets);
  const help = outstanding.filter((i) => i.kind === 'help').map((i) => i.label);
  const later = outstanding.filter((i) => i.kind !== 'help').map((i) => i.label);
  if (help.length) lines.push(`Wants help with: ${help.join('; ')}`);
  if (later.length) lines.push(`Still to come: ${later.join('; ')}`);
  return lines;
}

module.exports = {
  normalizeAnswers,
  mergeFollowUp,
  outstandingItems,
  requestedExtras,
  summaryLines,
  LABELS,
  PAGE_OPTIONS,
  FEATURE_OPTIONS,
  FOLLOW_UP_SECTIONS,
};
