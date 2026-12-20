'use strict';

const { Client } = require('pg');
const { nameKey, phoneDigits } = require('../../core/text/nameKey');

/**
 * Copies map squares of the free Overture Maps business list into our own
 * database (ADR 0023). Runs as a separate process started by
 * openPlacesService, so a load never slows the web app and its memory goes
 * back when it finishes:
 *
 *   node server/modules/research/openPlacesLoader.js 164:-296 [more squares]
 *
 * The list is published monthly as large files. Their built-in index says
 * which parts cover which area, so only those parts are downloaded (tens of
 * megabytes, not the 13 GB whole). Nothing about our businesses is sent.
 *
 * Only plain Node, the Postgres driver and the file reader are loaded here:
 * no models, no app configuration.
 */

const BUCKET = 'https://overturemaps-us-west-2.s3.amazonaws.com/';
const INDEX = 'https://stac.overturemaps.org/';
const TILES_PER_DEGREE = 4;
const COLUMNS = ['id', 'names', 'confidence', 'websites', 'socials', 'emails', 'phones', 'addresses', 'bbox', 'operating_status'];
const MIN_CONFIDENCE = 0.4;
const BATCH = 500;
const LOCK = 7420123; // one load at a time across processes (deploys overlap briefly)

async function fetchOk(url, options = {}, attempts = 3) {
  for (let i = 1; ; i += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await fetch(url, { ...options, signal: AbortSignal.timeout(45000) });
      if (!res.ok) throw Object.assign(new Error(`${new URL(url).hostname} answered ${res.status}`), { final: res.status === 404 || res.status === 403 });
      // eslint-disable-next-line no-await-in-loop
      return await (options.headers?.range ? res.arrayBuffer() : res.text());
    } catch (err) {
      if (err.final || i >= attempts) throw err;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => { setTimeout(resolve, 600 * i); });
    }
  }
}

/** The newest monthly release, for example "2026-12-16.0". */
async function latestRelease() {
  const xml = await fetchOk(`${BUCKET}?list-type=2&prefix=release/&delimiter=/`);
  const releases = [...xml.matchAll(/<Prefix>release\/(\d{4}-\d{2}-\d{2}\.\d+)\/<\/Prefix>/g)].map((m) => m[1]).sort();
  if (!releases.length) throw new Error('No release of the public business list was found');
  return releases[releases.length - 1];
}

async function listFiles(release) {
  const xml = await fetchOk(`${BUCKET}?list-type=2&prefix=release/${release}/theme=places/type=place/`);
  const files = [...xml.matchAll(/<Key>([^<]+\.parquet)<\/Key>[\s\S]*?<Size>(\d+)<\/Size>/g)].map((m) => ({ key: m[1], size: Number(m[2]) }));
  if (!files.length) throw new Error(`Release ${release} has no business files`);
  return files.sort((a, b) => (a.key < b.key ? -1 : 1));
}

function tileBox(tile) {
  const [lat, lng] = String(tile).split(':').map(Number);
  return {
    south: lat / TILES_PER_DEGREE, north: (lat + 1) / TILES_PER_DEGREE, west: lng / TILES_PER_DEGREE, east: (lng + 1) / TILES_PER_DEGREE,
  };
}

const tileFor = (lat, lng) => `${Math.floor(lat * TILES_PER_DEGREE)}:${Math.floor(lng * TILES_PER_DEGREE)}`;

const overlaps = (box, area) => area.west <= box.east && area.east >= box.west && area.south <= box.north && area.north >= box.south;

/** The files whose area covers any of the squares, from the published index; every file when the index can't be used. */
async function filesCovering(release, files, boxes) {
  try {
    const collection = JSON.parse(await fetchOk(`${INDEX}${release}/places/place/collection.json`));
    const areas = collection.extent.spatial.bbox.slice(1); // the first one is the whole world
    if (areas.length !== files.length) return files;
    const covering = files.filter((_, i) => {
      const [west, south, east, north] = areas[i];
      return boxes.some((box) => overlaps(box, { west, south, east, north }));
    });
    return covering.length ? covering : files;
  } catch {
    return files;
  }
}

/** A file read over HTTP in ranges. */
function remoteFile({ key, size }, counter) {
  return {
    byteLength: size,
    async slice(start, end = size) {
      const buffer = await fetchOk(`${BUCKET}${key}`, { headers: { range: `bytes=${start}-${end - 1}` } });
      counter.bytes += buffer.byteLength;
      return buffer;
    },
  };
}

/** Row groups (blocks of rows) that can hold businesses in any of the squares. */
function blocksFor(metadata, boxes) {
  const blocks = [];
  let start = 0;
  for (const group of metadata.row_groups) {
    const rows = Number(group.num_rows);
    const stats = (path) => group.columns.find((c) => c.meta_data.path_in_schema.join('.') === path)?.meta_data.statistics;
    const x = stats('bbox.xmin');
    const y = stats('bbox.ymin');
    const known = [x?.min_value, x?.max_value, y?.min_value, y?.max_value].every((v) => typeof v === 'number');
    if (!known || boxes.some((box) => overlaps(box, {
      west: x.min_value, east: x.max_value, south: y.min_value, north: y.max_value,
    }))) blocks.push([start, start + rows]);
    start += rows;
  }
  return blocks;
}

const texts = (list, max, length = 400) => {
  const out = (Array.isArray(list) ? list : []).filter((v) => typeof v === 'string' && v.trim() && v.length <= length).slice(0, max).map((v) => v.trim());
  return out.length ? out : null;
};

/** One published business in our shape, or null when it isn't useful (no page or email, closed, doubtful). */
function toRow(place, wanted) {
  const socials = texts(place.socials, 5);
  const emails = texts(place.emails, 3, 255);
  if (!socials && !emails) return null;
  if (place.operating_status === 'permanently_closed') return null;
  if (typeof place.confidence === 'number' && place.confidence < MIN_CONFIDENCE) return null;
  const name = String(place.names?.primary || '').trim().slice(0, 255);
  const lat = place.bbox?.ymin;
  const lng = place.bbox?.xmin;
  if (!name || typeof lat !== 'number' || typeof lng !== 'number') return null;
  const tile = tileFor(lat, lng);
  if (!wanted.has(tile)) return null;
  const address = place.addresses?.[0] || {};
  return {
    tile,
    id: place.id,
    name,
    nameKey: nameKey(name),
    phones: texts((place.phones || []).map(phoneDigits), 3),
    locality: address.locality ? String(address.locality).slice(0, 120) : null,
    region: address.region ? String(address.region).replace(/^[A-Z]{2}-/, '').slice(0, 16) : null,
    lat: Number(lat.toFixed(6)),
    lng: Number(lng.toFixed(6)),
    websites: texts(place.websites, 2),
    socials,
    emails: emails ? emails.map((e) => e.toLowerCase()) : null,
    confidence: typeof place.confidence === 'number' ? Number(place.confidence.toFixed(3)) : null,
  };
}

async function insert(client, rows) {
  await client.query(`
    INSERT INTO "OpenPlaces" (tile, id, name, "nameKey", phones, locality, region, lat, lng, websites, socials, emails, confidence)
    SELECT tile, id, name, "nameKey", phones, locality, region, lat, lng, websites, socials, emails, confidence
    FROM jsonb_to_recordset($1::jsonb) AS r(tile text, id uuid, name text, "nameKey" text, phones text[], locality text, region text, lat float8, lng float8, websites text[], socials text[], emails text[], confidence real)
    ON CONFLICT DO NOTHING`, [JSON.stringify(rows)]);
}

function clientOptions() {
  if (process.env.DATABASE_URL && process.env.NODE_ENV !== 'test') {
    return { connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'true' } };
  }
  // eslint-disable-next-line global-require
  const config = require('../../config/config')[process.env.NODE_ENV || 'development'];
  return {
    host: config.host, port: config.port, user: config.username, password: config.password, database: config.database,
  };
}

/**
 * Replaces the squares' businesses with the newest release, all or nothing.
 * Squares already on that release (loaded by another process meanwhile) are
 * left alone.
 */
async function loadTiles(tiles) {
  const started = Date.now();
  const counter = { bytes: 0 };
  // The file reader is an ES module.
  const { parquetMetadataAsync, parquetReadObjects } = await import('hyparquet');
  const { compressors } = await import('hyparquet-compressors');

  const release = await latestRelease();
  const client = new Client({ ...clientOptions(), application_name: 'leadzaro-open-places' });
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK]);
    const current = await client.query('SELECT tile FROM "OpenPlaceAreas" WHERE tile = ANY($1) AND status = \'ready\' AND release = $2', [tiles, release]);
    const done = new Set(current.rows.map((r) => r.tile));
    const todo = tiles.filter((tile) => !done.has(tile));
    const counts = Object.fromEntries(todo.map((tile) => [tile, 0]));
    if (todo.length) {
      const wanted = new Set(todo);
      const boxes = todo.map(tileBox);
      const files = await filesCovering(release, await listFiles(release), boxes);
      await client.query('DELETE FROM "OpenPlaces" WHERE tile = ANY($1)', [todo]);
      let pending = [];
      const flush = async () => {
        if (pending.length) await insert(client, pending);
        pending = [];
      };
      for (const entry of files) {
        const file = remoteFile(entry, counter);
        // eslint-disable-next-line no-await-in-loop
        const metadata = await parquetMetadataAsync(file, { initialFetchSize: 1 << 19 });
        for (const [rowStart, rowEnd] of blocksFor(metadata, boxes)) {
          // One block at a time keeps memory flat however big the area is.
          // eslint-disable-next-line no-await-in-loop
          const places = await parquetReadObjects({
            file, metadata, compressors, rowStart, rowEnd, columns: COLUMNS,
          });
          for (const place of places) {
            const row = toRow(place, wanted);
            if (row) {
              pending.push(row);
              counts[row.tile] += 1;
              // eslint-disable-next-line no-await-in-loop
              if (pending.length >= BATCH) await flush();
            }
          }
        }
      }
      await flush();
      for (const tile of todo) {
        // eslint-disable-next-line no-await-in-loop
        await client.query(`
          INSERT INTO "OpenPlaceAreas" (tile, release, status, "rowCount", error, "loadedAt", "attemptedAt", "lastUsedAt")
          VALUES ($1, $2, 'ready', $3, NULL, now(), now(), now())
          ON CONFLICT (tile) DO UPDATE SET release = $2, status = 'ready', "rowCount" = $3, error = NULL, "loadedAt" = now(), "attemptedAt" = now()`, [tile, release, counts[tile]]);
      }
    }
    await client.query('COMMIT');
    return {
      release, counts, megabytes: Math.round(counter.bytes / 1e5) / 10, seconds: Math.round((Date.now() - started) / 100) / 10,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

if (require.main === module) {
  const tiles = process.argv.slice(2).filter((t) => /^-?\d{1,3}:-?\d{1,4}$/.test(t));
  const finish = (message, code) => {
    // eslint-disable-next-line no-console
    if (!process.send) { console.log(JSON.stringify(message)); process.exit(code); }
    process.send(message, () => process.exit(code));
  };
  loadTiles(tiles)
    .then((result) => finish({ ok: true, ...result, peakMegabytes: Math.round(process.resourceUsage().maxRSS / 1024) }, 0))
    .catch((err) => finish({ ok: false, error: String(err?.message || err).slice(0, 280) }, 1));
}

module.exports = {
  latestRelease, toRow, tileFor, tileBox, TILES_PER_DEGREE,
};
