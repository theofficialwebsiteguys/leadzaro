'use strict';

const path = require('node:path');
const { fork } = require('node:child_process');
const { Op } = require('sequelize');
const { sequelize, OpenPlace, OpenPlaceArea } = require('../../models');
const { env } = require('../../core/config/env');
const { defineJob, scheduleJob } = require('../../core/jobs/queue');
const { nameKey, phoneDigits } = require('../../core/text/nameKey');
const { latestRelease, tileFor, TILES_PER_DEGREE } = require('./openPlacesLoader');
const { matchPlaces, NEARBY } = require('./openPlacesMatch');

/**
 * The public business list (ADR 0023): free open data from the Overture Maps
 * Foundation, used to find the Facebook page, Instagram or email that a
 * business's own website doesn't show.
 *
 * The country is split into map squares a quarter degree wide (about 17 by
 * 13 miles). A square is copied into our database the first time a search
 * or a business falls in it, in a separate process, and refreshed when a new
 * monthly release comes out. Lookups then run on our own copy: no cost, no
 * limit, and nothing about a business leaves the app.
 *
 * Settings: OPEN_PLACES=off turns loading off; OPEN_PLACES_MAX_ROWS caps
 * what is kept (least recently used squares go first).
 */

const REFRESH_JOB = 'open_places.refresh';
const LOADER = path.join(__dirname, 'openPlacesLoader.js');
const LOAD_TIMEOUT_MS = 4 * 60 * 1000;
const TILES_PER_LOAD = 4;
const RETRY_FAILED_AFTER_MS = 30 * 60 * 1000;
const FORGET_AFTER_MS = 90 * 24 * 3600 * 1000;
const EDGE = 0.004; // degrees: close enough to a square's edge that its neighbour matters
const DEFAULT_MAX_ROWS = 600000; // about 320 MB with indexes

function maxRows() {
  const own = Number.parseInt(process.env.OPEN_PLACES_MAX_ROWS, 10);
  return own > 0 ? own : DEFAULT_MAX_ROWS;
}

function log(message) {
  // eslint-disable-next-line no-console
  if (!env.IS_TEST) console.log(`[open places] ${message}`);
}

// ------------------------------------------------------------------ loading

// Only what the loader needs: its process never sees API keys or secrets other than the database's.
const PASS_ON = /^(DB_|DATABASE_|PG)|^(PATH|NODE_ENV|NODE_EXTRA_CA_CERTS|HOME|TEMP|TMP|SYSTEMROOT|HTTPS?_PROXY|NO_PROXY)$/i;

function runLoader(tiles) {
  return new Promise((resolve) => {
    const child = fork(LOADER, tiles, {
      execArgv: ['--max-old-space-size=96', '--max-semi-space-size=4'],
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => PASS_ON.test(key))),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    let result = null;
    const stop = () => child.kill();
    const timer = setTimeout(() => { result = { ok: false, error: 'Loading took too long' }; stop(); }, LOAD_TIMEOUT_MS);
    process.once('exit', stop);
    const finish = (fallback) => {
      clearTimeout(timer);
      process.removeListener('exit', stop);
      resolve(result || fallback);
    };
    child.once('message', (message) => { result = message; });
    child.once('error', (err) => finish({ ok: false, error: err.message }));
    child.once('exit', (code) => finish({ ok: false, error: `The loader stopped (${code})` }));
  });
}

let runner = env.IS_TEST ? null : runLoader;
const waiting = new Map(); // tile → { promise, resolve, urgent }
let busy = false;

function loadingEnabled() {
  return Boolean(runner) && process.env.OPEN_PLACES !== 'off';
}

async function noteFailure(tiles, error) {
  for (const tile of tiles) {
    // A square that is already loaded stays usable; only a new one is marked failed.
    // eslint-disable-next-line no-await-in-loop
    const [area, created] = await OpenPlaceArea.findOrCreate({ where: { tile }, defaults: { status: 'failed', error, attemptedAt: new Date(), lastUsedAt: new Date() } });
    // eslint-disable-next-line no-await-in-loop
    if (!created) await area.update({ error, attemptedAt: new Date() });
  }
}

/** Keeps the copy within its limit: the squares unused for longest go first, never the ones just loaded. */
async function trim(keep) {
  let total = Number(await OpenPlaceArea.sum('rowCount')) || 0;
  if (total <= maxRows()) return;
  const areas = await OpenPlaceArea.findAll({ where: { tile: { [Op.notIn]: keep } }, order: [[sequelize.literal('"lastUsedAt" ASC NULLS FIRST')]] });
  for (const area of areas) {
    if (total <= maxRows()) break;
    total -= area.rowCount;
    // eslint-disable-next-line no-await-in-loop
    await forget([area.tile]);
  }
}

async function forget(tiles) {
  await sequelize.transaction(async (transaction) => {
    await OpenPlace.destroy({ where: { tile: tiles }, transaction });
    await OpenPlaceArea.destroy({ where: { tile: tiles }, transaction });
  });
}

/** Loads waiting squares, up to four neighbours at a time, one process at a time. */
async function pump() {
  if (busy) return;
  busy = true;
  try {
    while (waiting.size) {
      const [first] = [...waiting.entries()].sort((a, b) => Number(b[1].urgent) - Number(a[1].urgent))[0];
      const [lat, lng] = first.split(':').map(Number);
      const distance = (tile) => { const [a, b] = tile.split(':').map(Number); return Math.max(Math.abs(a - lat), Math.abs(b - lng)); };
      const batch = [...waiting.keys()].sort((a, b) => distance(a) - distance(b)).filter((tile) => distance(tile) <= 4).slice(0, TILES_PER_LOAD);
      let ok = false;
      try {
        // eslint-disable-next-line no-await-in-loop
        const result = await runner(batch);
        ok = Boolean(result?.ok);
        if (ok) {
          log(`loaded ${batch.join(', ')} from ${result.release}: ${Object.values(result.counts || {}).reduce((sum, n) => sum + n, 0)} businesses, ${result.megabytes} MB in ${result.seconds}s`);
          // eslint-disable-next-line no-await-in-loop
          await trim(batch);
        } else {
          log(`could not load ${batch.join(', ')}: ${result?.error}`);
          // eslint-disable-next-line no-await-in-loop
          await noteFailure(batch, String(result?.error || 'Unknown error').slice(0, 300));
        }
      } catch (err) {
        log(`load of ${batch.join(', ')} failed: ${err.name}`);
      }
      for (const tile of batch) {
        waiting.get(tile)?.resolve(ok);
        waiting.delete(tile);
      }
    }
  } finally {
    busy = false;
  }
}

/** Asks for squares to be loaded. The same square asked for twice is loaded once. */
function request(tiles, { urgent = false } = {}) {
  const promises = tiles.map((tile) => {
    let entry = waiting.get(tile);
    if (!entry) {
      entry = { urgent };
      entry.promise = new Promise((resolve) => { entry.resolve = resolve; });
      waiting.set(tile, entry);
    }
    entry.urgent = entry.urgent || urgent;
    return entry.promise;
  });
  pump().catch((err) => log(`stopped: ${err.name}`));
  return Promise.all(promises);
}

const isPosition = (p) => Number.isFinite(p?.lat) && Number.isFinite(p?.lng) && Math.abs(p.lat) <= 85 && Math.abs(p.lng) <= 180 && !(p.lat === 0 && p.lng === 0);

/** The square a position falls in, plus neighbours when it is near an edge. */
function tilesAround({ lat, lng }) {
  return [...new Set([tileFor(lat, lng), tileFor(lat - EDGE, lng), tileFor(lat + EDGE, lng), tileFor(lat, lng - EDGE), tileFor(lat, lng + EDGE)])];
}

/** Which of these squares still need loading (a recent failure isn't retried straight away). */
async function missing(tiles) {
  const areas = new Map((await OpenPlaceArea.findAll({ where: { tile: tiles } })).map((a) => [a.tile, a]));
  const needed = tiles.filter((tile) => {
    const area = areas.get(tile);
    if (!area) return true;
    return area.status === 'failed' && Date.now() - new Date(area.attemptedAt || 0).getTime() > RETRY_FAILED_AFTER_MS;
  });
  return { needed, areas };
}

/** Makes sure the squares are loaded, waiting at most `waitMs`. Returns the ones that are usable now. */
async function ensure(tiles, { waitMs }) {
  const { needed } = await missing(tiles);
  if (needed.length && loadingEnabled()) {
    let timer;
    const timeout = new Promise((resolve) => { timer = setTimeout(resolve, waitMs); });
    await Promise.race([request(needed, { urgent: true }), timeout]);
    clearTimeout(timer);
  }
  const ready = await OpenPlaceArea.findAll({ where: { tile: tiles, status: 'ready' }, attributes: ['tile', 'release'] });
  if (ready.length) await OpenPlaceArea.update({ lastUsedAt: new Date() }, { where: { tile: ready.map((a) => a.tile) } });
  return ready;
}

/** After a search: starts loading the squares its results are in, so research finds them ready. Never throws. */
async function preload(results) {
  try {
    if (!loadingEnabled()) return [];
    const counts = new Map();
    for (const r of results || []) {
      const position = { lat: Number(r.latitude ?? NaN), lng: Number(r.longitude ?? NaN) };
      if (r.latitude != null && isPosition(position)) {
        const tile = tileFor(position.lat, position.lng);
        counts.set(tile, (counts.get(tile) || 0) + 1);
      }
    }
    const busiest = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, TILES_PER_LOAD).map(([tile]) => tile);
    if (!busiest.length) return [];
    const { needed } = await missing(busiest);
    if (needed.length) request(needed).catch(() => {});
    return needed;
  } catch (err) {
    log(`preload skipped: ${err.name}`);
    return [];
  }
}

// ------------------------------------------------------------------- lookup

/**
 * Finds a business on the list.
 * facts: { name, phone, city, state, position: { lat, lng, approximate } }
 * Returns { status: 'checked' | 'unavailable', matches } with the best match
 * first. `unavailable` means the area isn't loaded (yet).
 */
async function lookup(facts, { waitMs = 90000 } = {}) {
  const position = isPosition(facts.position) ? facts.position : null;
  const phone = phoneDigits(facts.phone);
  const key = nameKey(facts.name);
  const ready = position ? await ensure(tilesAround(position), { waitMs }) : [];
  if (position && !ready.some((a) => a.tile === tileFor(position.lat, position.lng))) return { status: 'unavailable', matches: [] };

  const any = [];
  if (phone) any.push({ phones: { [Op.overlap]: [phone] } });
  if (position && !position.approximate) {
    any.push({
      lat: { [Op.between]: [position.lat - NEARBY.lat, position.lat + NEARBY.lat] }, lng: { [Op.between]: [position.lng - NEARBY.lng, position.lng + NEARBY.lng] },
    });
  } else if (key && facts.city) {
    any.push({ nameKey: key, locality: { [Op.iLike]: String(facts.city).replace(/[\\%_]/g, '\\$&') } });
  }
  if (!any.length) return { status: 'unavailable', matches: [] };
  const rows = await OpenPlace.findAll({ where: { [Op.or]: any }, limit: 5000, raw: true });
  if (!position && !rows.length) return { status: 'unavailable', matches: [] };
  return { status: 'checked', matches: matchPlaces(rows, facts, position) };
}

// ------------------------------------------------------------------ upkeep

/** Weekly: drops squares nobody needed for 90 days and reloads the rest when a new release is out. */
async function refresh() {
  const unused = await OpenPlaceArea.findAll({ where: { lastUsedAt: { [Op.lt]: new Date(Date.now() - FORGET_AFTER_MS) } }, attributes: ['tile'] });
  if (unused.length) await forget(unused.map((a) => a.tile));
  if (!loadingEnabled()) return { removed: unused.length, reloaded: 0 };
  const release = await latestRelease();
  const old = await OpenPlaceArea.findAll({ where: { [Op.or]: [{ release: { [Op.ne]: release } }, { release: null }] }, attributes: ['tile'] });
  const results = old.length ? await request(old.map((a) => a.tile)) : [];
  return { release, removed: unused.length, reloaded: results.filter(Boolean).length };
}

defineJob(REFRESH_JOB, refresh, { concurrency: 1, retryLimit: 1, expireInSeconds: 3000 });
scheduleJob(REFRESH_JOB, '30 8 * * 1');

/** For Settings: how much is loaded and from when. */
async function summary() {
  const areas = await OpenPlaceArea.findAll({ raw: true });
  const ready = areas.filter((a) => a.status === 'ready');
  return {
    enabled: loadingEnabled() || ready.length > 0,
    areas: ready.length,
    businesses: ready.reduce((sum, a) => sum + a.rowCount, 0),
    release: ready.map((a) => a.release).sort().pop() || null,
    loadedAt: ready.map((a) => a.loadedAt).filter(Boolean).sort((a, b) => a - b).pop() || null,
    problem: areas.some((a) => a.status === 'failed'),
  };
}

/** Tests only: stands in for the loader process (null turns loading off). */
function setRunnerForTests(fn) {
  if (env.IS_TEST) runner = fn;
}

module.exports = {
  REFRESH_JOB, lookup, preload, refresh, summary, tilesAround, setRunnerForTests, MILES_PER_TILE: 69 / TILES_PER_DEGREE,
};
