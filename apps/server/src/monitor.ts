import { readFile, statfs } from 'node:fs/promises';

import type { DB } from '@covibes/db';
import { EnvValidationError } from '@covibes/shared';
import { Kysely, PostgresDialect } from 'kysely';
import nodemailer from 'nodemailer';
import pg from 'pg';

import { SmtpMailer } from '@server/integrations/mail/mailer';
import { openAlerts } from '@server/monitoring/alerts';
import { readReady, type BackupReading, type DiskReading } from '@server/monitoring/checks';
import { readDatabase } from '@server/monitoring/events';
import { loadMonitorEnv, type MonitorEnv } from '@server/monitoring/monitor-env';
import { callHeartbeat, instanceOf, testMail } from '@server/monitoring/notifications';
import { runRound, type RoundDeps } from '@server/monitoring/round';
import { loadState, saveState } from '@server/monitoring/state';

// The monitor of a deployment (spec 35b), next to app and worker in deploy/compose.yaml:
//
//   node dist/monitor.js run      check the instance every minute and tell the operator
//   node dist/monitor.js status   the open alerts and what waits to be sent
//   node dist/monitor.js health   the service's health check: the last round finished in time
//   node dist/monitor.js test     send a test alert and call the heartbeat

/** Where the backup service writes its health (spec 35a), in the backup volume. */
const BACKUP_HEALTH_FILE = '/backups/state/health.json';
/** The volumes whose disks are measured, as deploy/compose.yaml mounts them. */
const VOLUMES = [
  { label: 'database', path: '/var/lib/postgresql' },
  { label: 'files', path: '/data/files' },
  { label: 'backups', path: '/backups' },
];

function readEnvOrExit(): MonitorEnv {
  try {
    return loadMonitorEnv();
  } catch (error) {
    if (error instanceof EnvValidationError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
}

function log(event: Record<string, unknown>) {
  console.log(JSON.stringify(event));
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? (error.message.split('\n', 1)[0] ?? 'unknown') : 'unknown';
}

/** Alerts go by mail only with recipients and SMTP; otherwise the log is the only way. */
function mailOf(env: MonitorEnv): RoundDeps['mail'] {
  if (!env.OPERATOR_EMAIL || !env.SMTP_URL || !env.MAIL_FROM) return undefined;
  // A mail server that hangs must not hold up the round for minutes.
  const transport = nodemailer.createTransport({
    url: env.SMTP_URL,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return { mailer: new SmtpMailer(transport, env.MAIL_FROM), to: env.OPERATOR_EMAIL };
}

async function readBackups(): Promise<BackupReading> {
  try {
    return { text: await readFile(BACKUP_HEALTH_FILE, 'utf8') };
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ENOENT'
      ? { missing: true }
      : { failure: `its health report cannot be read: ${reasonOf(error)}` };
  }
}

async function readDisks(): Promise<DiskReading[]> {
  return Promise.all(
    VOLUMES.map(async ({ label, path }): Promise<DiskReading> => {
      try {
        const { type, bsize, blocks, bavail, files, ffree } = await statfs(path);
        return { label, stats: { type, bsize, blocks, bavail, files, ffree } };
      } catch {
        return { label };
      }
    }),
  );
}

async function run(env: MonitorEnv) {
  const pool = new pg.Pool({
    connectionString: env.DATABASE_ADMIN_URL,
    max: 2,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
  });
  // A broken idle connection is replaced; a database that is down shows in the round.
  pool.on('error', () => undefined);
  const admin = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  const mail = mailOf(env);
  const heartbeatUrl = env.MONITOR_HEARTBEAT_URL;
  const deps: RoundDeps = {
    now: () => new Date(),
    readReady: () => readReady(env.MONITOR_READY_URL),
    readDatabase: (window) => readDatabase(admin, window),
    readBackups,
    readDisks,
    ...(mail ? { mail } : {}),
    ...(heartbeatUrl ? { heartbeat: () => callHeartbeat(heartbeatUrl) } : {}),
    instance: instanceOf(env.APP_URL),
    log,
  };
  log({
    event: 'monitor_started',
    mail: mail
      ? 'on'
      : 'off: alerts only reach this log; set OPERATOR_EMAIL, SMTP_URL and MAIL_FROM',
    heartbeat: heartbeatUrl ? 'on' : 'off',
  });

  const stopping = new AbortController();
  process.once('SIGTERM', () => {
    stopping.abort();
  });
  process.once('SIGINT', () => {
    stopping.abort();
  });

  let state = await loadState(env.MONITOR_STATE_DIR);
  for (let round = 1; !stopping.signal.aborted; round++) {
    try {
      state = await runRound(state, deps, round);
      await saveState(env.MONITOR_STATE_DIR, state);
    } catch (error) {
      log({ event: 'round_failed', reason: reasonOf(error) });
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, env.MONITOR_INTERVAL_SECONDS * 1000);
      stopping.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
  await admin.destroy();
}

async function status(env: MonitorEnv) {
  const state = await loadState(env.MONITOR_STATE_DIR);
  const report = {
    roundAt: state.roundAt ?? null,
    mail: env.OPERATOR_EMAIL && env.SMTP_URL && env.MAIL_FROM ? 'on' : 'off',
    heartbeat: env.MONITOR_HEARTBEAT_URL ? 'on' : 'off',
    alerts: openAlerts(state).map(([alert, open]) => ({ alert, ...open })),
    waiting: {
      resolutions: Object.values(state.alerts).filter((alert) => alert.resolved).length,
      budgetWarnings: state.budget.length,
      errors: state.errors.items.length + state.errors.dropped,
    },
    delivery: state.delivery.failingSince ? state.delivery : 'ok',
  };
  console.log(JSON.stringify(report, null, 2));
}

async function health(env: MonitorEnv) {
  const state = await loadState(env.MONITOR_STATE_DIR);
  const maxAgeMs = Math.max(3 * env.MONITOR_INTERVAL_SECONDS, 180) * 1000;
  const age = state.roundAt ? Date.now() - new Date(state.roundAt).getTime() : Infinity;
  if (age > maxAgeMs) {
    console.log(
      state.roundAt ? `no round has finished since ${state.roundAt}` : 'no round has finished yet',
    );
    process.exit(1);
  }
  console.log('healthy');
}

async function test(env: MonitorEnv) {
  const instance = instanceOf(env.APP_URL);
  const mail = mailOf(env);
  let failed = false;
  if (mail) {
    try {
      await mail.mailer.send({ to: mail.to.join(', '), ...testMail(instance, new Date()) });
      console.log(`mail: sent to ${mail.to.join(', ')}`);
    } catch (error) {
      console.log(`mail: failed: ${reasonOf(error)}`);
      failed = true;
    }
  } else {
    console.log('mail: off; set OPERATOR_EMAIL, SMTP_URL and MAIL_FROM');
    failed = true;
  }
  if (!env.MONITOR_HEARTBEAT_URL) {
    console.log('heartbeat: off');
  } else if (openAlerts(await loadState(env.MONITOR_STATE_DIR)).length > 0) {
    // A call now would tell the outside monitor that all is well.
    console.log('heartbeat: not called while alerts are open');
  } else {
    const failure = await callHeartbeat(env.MONITOR_HEARTBEAT_URL);
    console.log(failure ? `heartbeat: failed: ${failure}` : 'heartbeat: called');
    failed ||= Boolean(failure);
  }
  process.exit(failed ? 1 : 0);
}

const env = readEnvOrExit();
const command = process.argv[2] ?? 'run';
switch (command) {
  case 'run':
    await run(env);
    break;
  case 'status':
    await status(env);
    break;
  case 'health':
    await health(env);
    break;
  case 'test':
    await test(env);
    break;
  default:
    console.error('usage: node dist/monitor.js run|status|health|test');
    process.exit(2);
}
