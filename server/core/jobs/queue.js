'use strict';

const { env } = require('../config/env');
const { runInBackground } = require('./background');

/**
 * Durable background jobs (Leadzaro V2, ADR 0019).
 *
 * Uses pg-boss on the app's own Postgres (schema "pgboss") and runs inside
 * the web process, so no Redis and no extra dyno. Jobs survive restarts,
 * retry on failure and never run twice at once for the same key, for
 * example one research run per business.
 *
 * When the queue is off, a job runs straight away in this process through
 * runInBackground, so callers never have to check. The queue is off in
 * tests, when JOBS_ENABLED=false, and before startQueue() has finished.
 */

const definitions = new Map(); // name → { handler, concurrency, retryLimit, expireInSeconds }
const schedules = new Map(); // name → cron (UTC); only runs while the queue is running
let boss = null;
let starting = null;

/**
 * Registers a job type. Call this at module load, before startQueue().
 * The handler receives (data, { jobId, attempt }) and its result is stored with the job.
 */
function defineJob(name, handler, { concurrency = 2, retryLimit = 2, expireInSeconds = 300 } = {}) {
  definitions.set(name, {
    handler, concurrency, retryLimit, expireInSeconds,
  });
}

/** Runs a defined job on a cron schedule (UTC) while the queue runs. Call at module load. */
function scheduleJob(name, cron) {
  schedules.set(name, cron);
}

function connectionOptions() {
  if (process.env.DATABASE_URL) {
    return {
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: process.env.DATABASE_SSL_REJECT_UNAUTHORIZED === 'true' },
    };
  }
  return {
    host: process.env.DB_HOST || 'localhost',
    port: Number.parseInt(process.env.DB_PORT, 10) || 5432,
    user: process.env.DB_USER || 'leadzaro_user',
    password: process.env.DB_PASS || 'leadzaro_pass',
    database: process.env.DB_NAME || 'leadzaro',
  };
}

function log(message) {
  // eslint-disable-next-line no-console
  console.log(`[queue] ${message}`);
}

/** Starts pg-boss and the workers for every defined job. Never throws: on failure jobs keep running inline. */
async function startQueue() {
  if (boss || starting || !env.JOBS_ENABLED || env.IS_TEST || process.env.JOBS_IN_PROCESS === 'false') return starting;
  starting = (async () => {
    try {
      // eslint-disable-next-line global-require
      const { PgBoss } = require('pg-boss');
      const instance = new PgBoss({ ...connectionOptions(), application_name: 'leadzaro-jobs', max: 4 });
      instance.on('error', (err) => log(`error: ${err?.name || 'Error'} ${String(err?.message || '').slice(0, 160)}`));
      await instance.start();
      for (const [name, def] of definitions) {
        // eslint-disable-next-line no-await-in-loop
        await instance.createQueue(name, {
          policy: 'stately', retryLimit: def.retryLimit, retryBackoff: true, expireInSeconds: def.expireInSeconds, retentionSeconds: 7 * 24 * 3600, deleteAfterSeconds: 7 * 24 * 3600,
        });
        // eslint-disable-next-line no-await-in-loop
        await instance.work(name, { localConcurrency: def.concurrency, batchSize: 1 }, async ([job]) => def.handler(job.data, { jobId: job.id }));
      }
      for (const [name, cron] of schedules) {
        // eslint-disable-next-line no-await-in-loop
        if (definitions.has(name)) await instance.schedule(name, cron, {}, { tz: 'UTC' });
      }
      boss = instance;
      process.once('SIGTERM', () => { instance.stop({ graceful: true, timeout: 20000 }).catch(() => {}); });
      log(`started (${definitions.size} job types)`);
    } catch (err) {
      log(`not started, jobs run inline: ${err?.name || 'Error'} ${String(err?.message || '').slice(0, 160)}`);
      boss = null;
    } finally {
      starting = null;
    }
  })();
  return starting;
}

/**
 * Queues a job. With `key`, only one job per key waits and one runs at a
 * time; a duplicate request returns null instead of a job id.
 */
async function enqueue(name, data, { key = null, startAfterSeconds = null } = {}) {
  const def = definitions.get(name);
  if (!def) throw new Error(`Unknown job "${name}"`);
  if (!boss) {
    runInBackground(name, () => def.handler(data, { jobId: null }));
    return 'inline';
  }
  const options = {};
  if (key) options.singletonKey = String(key);
  if (startAfterSeconds) options.startAfter = startAfterSeconds;
  return boss.send(name, data, options);
}

function queueRunning() {
  return Boolean(boss);
}

module.exports = {
  defineJob, scheduleJob, startQueue, enqueue, queueRunning,
};
