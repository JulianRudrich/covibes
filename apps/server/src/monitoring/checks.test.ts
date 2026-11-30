import { describe, expect, it } from 'vitest';

import {
  observeAi,
  observeBackups,
  observeDisks,
  observeJobs,
  observeReadiness,
  readReady,
  type ReadinessReport,
} from '@server/monitoring/checks';

const now = new Date('2026-11-30T12:00:00Z');
const ready: ReadinessReport = {
  status: 'ready',
  checks: { database: true, migrations: true, worker: true, collaboration: true },
  queue: { pending: 0, oldestAgeSeconds: 0 },
};
const GiB = 1024 ** 3;

function disk(freePercent: number, inodesFreePercent = 50, blocks = 100 * 1024) {
  return {
    type: 1,
    bsize: GiB / 1024,
    blocks,
    bavail: Math.round((blocks * freePercent) / 100),
    files: 1000,
    ffree: Math.round(10 * inodesFreePercent),
  };
}

describe('readiness, jobs and AI (spec 35b)', () => {
  it('reads the readiness report and turns an answer without it into a failure', async () => {
    const answer = (status: number, body: unknown) => () =>
      Promise.resolve(new Response(JSON.stringify(body), { status }));
    expect(await readReady('http://app/ready', answer(200, { ...ready, ai: 'available' }))).toEqual(
      {
        report: ready,
      },
    );
    expect(await readReady('http://app/ready', answer(502, { error: 'bad gateway' }))).toEqual({
      failure: 'the app answered HTTP 502 without a readiness report',
    });
    expect(await readReady('http://app/ready', () => Promise.reject(new Error('refused')))).toEqual(
      { failure: 'the app could not be reached' },
    );
    const hanging = (_url: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason as Error);
        });
      });
    expect(await readReady('http://app/ready', hanging, 20)).toEqual({
      failure: 'the app did not answer within 0.02 seconds',
    });
  });

  it('names the failed checks of an instance that is not ready', () => {
    expect(observeReadiness({ report: ready })).toEqual({ status: 'ok' });
    expect(
      observeReadiness({
        report: {
          ...ready,
          status: 'not_ready',
          checks: { ...ready.checks, worker: false, collaboration: false },
        },
      }),
    ).toEqual({
      status: 'problem',
      severity: 'critical',
      summary: 'The instance is not ready',
      details: [
        'worker: the worker has not reported for more than 45 seconds',
        'collaboration: documents of the boards or of the plan cannot be stored',
      ],
    });
    expect(observeReadiness({ failure: 'the app could not be reached' })).toMatchObject({
      summary: 'The instance does not answer',
      details: ['the app could not be reached'],
    });
  });

  it('warns about jobs that wait longer than ten minutes only while the instance is ready', () => {
    const waiting = (oldestAgeSeconds: number) => ({
      report: { ...ready, queue: { pending: 4, oldestAgeSeconds } },
    });
    expect(observeJobs(waiting(600))).toEqual({ status: 'ok' });
    expect(observeJobs(waiting(900))).toMatchObject({
      status: 'problem',
      severity: 'warning',
      details: ['4 due jobs; the oldest has waited 15 minutes'],
    });
    expect(observeJobs({ report: { ...waiting(900).report, status: 'not_ready' } })).toMatchObject({
      status: 'unknown',
    });
  });

  it('reports failing model calls, not a worker that has not called a model yet', () => {
    const beat = { heartbeatAt: new Date(now.getTime() - 5_000) };
    expect(observeAi({ ...beat, aiAvailable: false, aiRetryAt: null }, now)).toEqual({
      status: 'ok',
    });
    expect(observeAi({ ...beat, aiAvailable: true, aiRetryAt: null }, now)).toEqual({
      status: 'ok',
    });
    expect(
      observeAi({ ...beat, aiAvailable: false, aiRetryAt: new Date('2026-11-30T12:01:00Z') }, now),
    ).toMatchObject({
      status: 'problem',
      summary: 'AI calls fail',
      details: ["the worker's last model calls failed; it tries again after 2026-11-30 12:01 UTC"],
    });
    expect(observeAi(undefined, now)).toMatchObject({ status: 'unknown' });
    expect(
      observeAi(
        { heartbeatAt: new Date(now.getTime() - 60_000), aiAvailable: false, aiRetryAt: now },
        now,
      ),
    ).toMatchObject({ status: 'unknown' });
  });
});

describe('backups (spec 35b)', () => {
  const report = (at: Date, problems: string[] = []) => ({
    text: JSON.stringify({ at: at.toISOString(), problems }),
  });

  it('passes a fresh healthy report and lists the problems of an unhealthy one', () => {
    expect(observeBackups(report(new Date(now.getTime() - 60_000)), now)).toEqual({
      status: 'ok',
    });
    expect(observeBackups(report(now, ['WAL archiving fails since 11:00']), now)).toEqual({
      status: 'problem',
      severity: 'critical',
      summary: 'The backups are unhealthy',
      details: ['WAL archiving fails since 11:00'],
    });
  });

  it('treats a missing, unreadable or stale report as a backup service that does not report', () => {
    const silent = { summary: 'The backup service has not reported its health' };
    expect(observeBackups({ missing: true }, now)).toMatchObject(silent);
    expect(observeBackups({ text: '{"at":' }, now)).toMatchObject(silent);
    expect(observeBackups({ failure: 'permission denied' }, now)).toMatchObject({
      ...silent,
      details: ['permission denied'],
    });
    expect(observeBackups(report(new Date(now.getTime() - 31 * 60_000)), now)).toMatchObject({
      ...silent,
      details: ['its last report is 31 minutes old'],
    });
  });
});

describe('disks (spec 35b)', () => {
  it('passes with enough space and reports volumes on the same disk once', () => {
    expect(
      observeDisks([
        { label: 'database', stats: disk(40) },
        { label: 'files', stats: disk(40) },
      ]),
    ).toEqual({ status: 'ok' });
    expect(
      observeDisks([
        { label: 'database', stats: disk(10) },
        { label: 'files', stats: disk(10) },
        { label: 'backups', stats: disk(10) },
      ]),
    ).toEqual({
      status: 'problem',
      severity: 'warning',
      summary: 'The disk is filling up',
      details: ['the disk of the database, files and backups: 10 % free (10.0 GiB of 100.0 GiB)'],
    });
  });

  it('turns critical below five percent of space or inodes', () => {
    expect(observeDisks([{ label: 'backups', stats: disk(4) }])).toMatchObject({
      severity: 'critical',
    });
    expect(observeDisks([{ label: 'files', stats: disk(50, 3) }])).toMatchObject({
      severity: 'critical',
      details: ['the disk of the files: 50 % free (50.0 GiB of 100.0 GiB), 3 % of the inodes free'],
    });
    // A file system without an inode count (e.g. btrfs) is judged by its space.
    expect(observeDisks([{ label: 'files', stats: { ...disk(50), files: 0, ffree: 0 } }])).toEqual({
      status: 'ok',
    });
  });

  it('reports separate disks separately and is unknown when nothing could be measured', () => {
    expect(
      observeDisks([
        { label: 'database', stats: disk(12, 50, 200 * 1024) },
        { label: 'backups', stats: disk(30) },
      ]),
    ).toMatchObject({
      severity: 'warning',
      details: ['the disk of the database: 12 % free (24.0 GiB of 200.0 GiB)'],
    });
    expect(observeDisks([{ label: 'database' }])).toMatchObject({ status: 'unknown' });
  });
});
