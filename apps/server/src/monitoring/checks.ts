import { z } from 'zod';

import type { Severity } from '@server/monitoring/state';

// The conditions of the monitor (spec 35b). Each reading becomes an observation: the condition
// holds, passes, or is unknown because it could not be read; an unknown observation changes no
// alert.

export type Observation =
  | { status: 'ok' }
  | { status: 'problem'; severity: Severity; summary: string; details: string[] }
  | { status: 'unknown'; reason: string };

const READY_TIMEOUT_MS = 5_000;
/** A due job that waits longer than this means the worker does not keep up. */
const JOB_WAIT_SECONDS = 600;
/** The worker writes its heartbeat every 10 seconds; readiness allows 45. */
const WORKER_HEARTBEAT_SECONDS = 45;
/** The backup service reports its health every 5 minutes. */
const BACKUP_REPORT_MAX_AGE_MS = 30 * 60_000;
const DISK_WARNING_PERCENT = 15;
const DISK_CRITICAL_PERCENT = 5;

const readinessSchema = z.object({
  status: z.enum(['ready', 'not_ready']),
  checks: z.object({
    database: z.boolean(),
    migrations: z.boolean(),
    worker: z.boolean(),
    collaboration: z.boolean(),
  }),
  queue: z.object({ pending: z.number(), oldestAgeSeconds: z.number() }).nullable(),
});
export type ReadinessReport = z.infer<typeof readinessSchema>;

export type ReadyReading = { report: ReadinessReport } | { failure: string };

/** Asks the app's `/ready`; a missing or malformed answer is a failure, not an exception. */
export async function readReady(
  url: string,
  fetcher: typeof fetch = fetch,
  timeoutMs = READY_TIMEOUT_MS,
): Promise<ReadyReading> {
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(timeoutMs) });
    const body: unknown = await response.json().catch(() => undefined);
    const report = readinessSchema.safeParse(body);
    if (report.success) return { report: report.data };
    return {
      failure: `the app answered HTTP ${String(response.status)} without a readiness report`,
    };
  } catch (error) {
    return {
      failure:
        error instanceof Error && error.name === 'TimeoutError'
          ? `the app did not answer within ${String(timeoutMs / 1000)} seconds`
          : 'the app could not be reached',
    };
  }
}

const FAILED_CHECKS: Record<keyof ReadinessReport['checks'], string> = {
  database: 'database: the app cannot reach the database',
  migrations: 'migrations: the database does not match the migrations of this version',
  worker: 'worker: the worker has not reported for more than 45 seconds',
  collaboration: 'collaboration: documents of the boards or of the plan cannot be stored',
};

export function observeReadiness(reading: ReadyReading): Observation {
  if ('failure' in reading) {
    return {
      status: 'problem',
      severity: 'critical',
      summary: 'The instance does not answer',
      details: [reading.failure],
    };
  }
  if (reading.report.status === 'ready') return { status: 'ok' };
  const details = Object.entries(reading.report.checks)
    .filter(([, passed]) => !passed)
    .map(([check]) => FAILED_CHECKS[check as keyof ReadinessReport['checks']]);
  return { status: 'problem', severity: 'critical', summary: 'The instance is not ready', details };
}

/** Only a ready instance can tell whether its worker keeps up. */
export function observeJobs(reading: ReadyReading): Observation {
  if ('failure' in reading || reading.report.status !== 'ready' || !reading.report.queue) {
    return { status: 'unknown', reason: 'the instance is not ready' };
  }
  const { pending, oldestAgeSeconds } = reading.report.queue;
  if (oldestAgeSeconds <= JOB_WAIT_SECONDS) return { status: 'ok' };
  return {
    status: 'problem',
    severity: 'warning',
    summary: 'Jobs are waiting',
    details: [
      `${String(pending)} due job${pending === 1 ? '' : 's'}; the oldest has waited ${minutes(oldestAgeSeconds * 1000)}`,
    ],
  };
}

export type WorkerHeartbeat = {
  heartbeatAt: Date;
  aiAvailable: boolean;
  aiRetryAt: Date | null;
};

/**
 * The worker marks model calls unavailable after failures and keeps a time for the next try; a
 * worker that has not called a model yet has no such time, and a silent worker is `not_ready`.
 */
export function observeAi(heartbeat: WorkerHeartbeat | null | undefined, now: Date): Observation {
  if (heartbeat === undefined) return { status: 'unknown', reason: 'the database does not answer' };
  if (
    heartbeat === null ||
    now.getTime() - heartbeat.heartbeatAt.getTime() > WORKER_HEARTBEAT_SECONDS * 1000
  ) {
    return { status: 'unknown', reason: 'the worker does not report' };
  }
  if (heartbeat.aiAvailable || heartbeat.aiRetryAt === null) return { status: 'ok' };
  return {
    status: 'problem',
    severity: 'warning',
    summary: 'AI calls fail',
    details: [
      `the worker's last model calls failed; it tries again after ${formatTime(heartbeat.aiRetryAt)}`,
    ],
  };
}

const backupHealthSchema = z.object({ at: z.iso.datetime(), problems: z.array(z.string()) });

export type BackupReading = { text: string } | { missing: true } | { failure: string };

/** The health the backup service writes after each round and health check (spec 35a). */
export function observeBackups(reading: BackupReading, now: Date): Observation {
  const problem = (summary: string, details: string[]): Observation => ({
    status: 'problem',
    severity: 'critical',
    summary,
    details,
  });
  if ('missing' in reading) {
    return problem('The backup service has not reported its health', [
      'there is no health report in the backup volume',
    ]);
  }
  if ('failure' in reading) {
    return problem('The backup service has not reported its health', [reading.failure]);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(reading.text);
  } catch {
    parsed = undefined;
  }
  const health = backupHealthSchema.safeParse(parsed);
  if (!health.success) {
    return problem('The backup service has not reported its health', [
      'its health report cannot be read',
    ]);
  }
  const age = now.getTime() - new Date(health.data.at).getTime();
  if (age > BACKUP_REPORT_MAX_AGE_MS) {
    return problem('The backup service has not reported its health', [
      `its last report is ${minutes(age)} old`,
    ]);
  }
  if (health.data.problems.length === 0) return { status: 'ok' };
  return problem('The backups are unhealthy', health.data.problems);
}

export type DiskReading = {
  /** What lies on the disk, e.g. "database". */
  label: string;
  stats?: {
    type: number;
    bsize: number;
    blocks: number;
    bavail: number;
    files: number;
    ffree: number;
  };
};

/** Volumes on the same file system are one disk; the lowest share of space or inodes counts. */
export function observeDisks(readings: DiskReading[]): Observation {
  const disks = new Map<string, { labels: string[]; stats: NonNullable<DiskReading['stats']> }>();
  for (const reading of readings) {
    if (!reading.stats) continue;
    const { type, bsize, blocks } = reading.stats;
    const key = `${String(type)}:${String(bsize)}:${String(blocks)}`;
    const disk = disks.get(key);
    if (disk) disk.labels.push(reading.label);
    else disks.set(key, { labels: [reading.label], stats: reading.stats });
  }
  if (disks.size === 0) return { status: 'unknown', reason: 'no volume could be measured' };
  let severity: Severity | undefined;
  const details: string[] = [];
  for (const { labels, stats } of disks.values()) {
    const space = stats.blocks > 0 ? (stats.bavail / stats.blocks) * 100 : 100;
    const inodes = stats.files > 0 ? (stats.ffree / stats.files) * 100 : 100;
    const lowest = Math.min(space, inodes);
    if (lowest >= DISK_WARNING_PERCENT) continue;
    if (lowest < DISK_CRITICAL_PERCENT) severity = 'critical';
    else severity ??= 'warning';
    const free = stats.bavail * stats.bsize;
    const total = stats.blocks * stats.bsize;
    details.push(
      `the disk of the ${joinLabels(labels)}: ${percent(space)} free (${gibibytes(free)} of ${gibibytes(total)})` +
        (inodes < DISK_WARNING_PERCENT ? `, ${percent(inodes)} of the inodes free` : ''),
    );
  }
  if (!severity) return { status: 'ok' };
  return { status: 'problem', severity, summary: 'The disk is filling up', details };
}

export function minutes(ms: number): string {
  const total = Math.max(0, Math.round(ms / 60_000));
  if (total < 1) return 'less than a minute';
  if (total < 120) return `${String(total)} minute${total === 1 ? '' : 's'}`;
  const hours = Math.round(total / 60);
  return hours < 48 ? `${String(hours)} hours` : `${String(Math.round(hours / 24))} days`;
}

/** UTC to the minute, the way every alert writes a time. */
export function formatTime(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function percent(value: number): string {
  return `${value < 1 ? value.toFixed(1) : String(Math.floor(value))} %`;
}

function gibibytes(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(1)} GiB`;
}

function joinLabels(labels: string[]): string {
  return labels.length < 2
    ? (labels[0] ?? '')
    : `${labels.slice(0, -1).join(', ')} and ${labels.at(-1) ?? ''}`;
}
