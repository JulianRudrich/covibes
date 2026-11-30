import { randomUUID } from 'node:crypto';

import type { DB } from '@covibes/db';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { inject } from 'vitest';

import { createApp } from '@server/app';
import { withUser } from '@server/db/database';
import {
  createErrorReporter,
  describeError,
  errorFingerprint,
  maskMessage,
} from '@server/monitoring/error-reports';
import { projectConnections } from '@server/realtime/connections';
import { createTestServer } from '@server/testing';

const test = createTestServer();

async function rows() {
  return test.db.admin
    .selectFrom('error_reports')
    .select(['name', 'message', 'place', 'count', 'hour', 'first_at', 'last_at'])
    .orderBy('name')
    .orderBy('hour')
    .execute();
}

beforeEach(async () => {
  await test.db.admin.deleteFrom('error_reports').execute();
});

describe('describing errors (spec 35b)', () => {
  it('keeps the name, the first line and the top of the stack', () => {
    const error = new TypeError('Cannot read properties of undefined\nsecond line');
    const described = describeError(error);
    expect(described.name).toBe('TypeError');
    expect(described.message).toBe('Cannot read properties of undefined');
    expect(described.stack.split('\n')[0]).toMatch(/^at /);
    expect(describeError('plain text')).toEqual({
      name: 'Thrown',
      message: 'plain text',
      stack: '',
    });
    expect(describeError(new Error('x'.repeat(600))).message).toHaveLength(500);
  });

  it('counts errors that differ only in ids and numbers as one kind per place', () => {
    expect(maskMessage('Run 9f1c2d3e-0000-4000-8000-000000000001 failed after 3 tries')).toBe(
      'Run <id> failed after <n> tries',
    );
    const first = describeError(new Error('Project 12 is gone'));
    const second = describeError(new Error('Project 345 is gone'));
    expect(errorFingerprint(first, 'GET /api/x')).toBe(errorFingerprint(second, 'GET /api/x'));
    expect(errorFingerprint(first, 'GET /api/x')).not.toBe(errorFingerprint(first, 'GET /api/y'));
  });
});

describe('collecting errors (spec 35b)', () => {
  it('writes one row per kind and hour and adds later reports to it', async () => {
    // Recent times: the first write also deletes reports older than 30 days.
    const hour = Math.floor(Date.now() / 3_600_000) * 3_600_000;
    const firstHour = new Date(hour).toISOString();
    const nextHour = new Date(hour + 3_600_000).toISOString();
    let now = new Date(hour + 59 * 60_000);
    const reporter = createErrorReporter(test.db.admin, { flushMs: 3_600_000, now: () => now });
    reporter.report(new Error('Project 1 is gone'), 'GET /api/projects/:id');
    reporter.report(new Error('Project 2 is gone'), 'GET /api/projects/:id');
    reporter.report(new RangeError('too far'), 'POST /api/messages');
    await reporter.flush();
    expect(await rows()).toMatchObject([
      { name: 'Error', message: 'Project 1 is gone', place: 'GET /api/projects/:id', count: 2 },
      { name: 'RangeError', message: 'too far', count: 1 },
    ]);
    reporter.report(new Error('Project 3 is gone'), 'GET /api/projects/:id');
    now = new Date(hour + 60.5 * 60_000);
    reporter.report(new Error('Project 4 is gone'), 'GET /api/projects/:id');
    await reporter.stop();
    const stored = await rows();
    expect(stored.map((row) => [row.name, row.count, row.hour.toISOString()])).toEqual([
      ['Error', 3, firstHour],
      ['Error', 1, nextHour],
      ['RangeError', 1, firstHour],
    ]);
    expect(stored[0]?.last_at.getTime()).toBe(hour + 59 * 60_000);
  });

  it('drops kinds beyond the limit and says how many', async () => {
    const log = vi.fn();
    const reporter = createErrorReporter(test.db.admin, { flushMs: 3_600_000, log });
    for (let index = 0; index < 101; index++) {
      reporter.report(new Error(`kind ${'x'.repeat(index)}`), 'GET /api/flood');
    }
    reporter.report(new Error('kind '), 'GET /api/flood');
    await reporter.stop();
    expect(await rows()).toHaveLength(100);
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: 'error_reports_dropped', count: 1 }));
  });

  it('keeps what could not be written and writes it once the database answers', async () => {
    const { adminUrl } = inject('database');
    const pool = new pg.Pool({ connectionString: adminUrl });
    let down = true;
    const flaky = new Kysely<DB>({
      dialect: new PostgresDialect({
        pool: {
          options: pool.options,
          connect: () =>
            down ? Promise.reject(new Error('connect ECONNREFUSED')) : pool.connect(),
          end: () => pool.end(),
        },
      }),
    });
    const log = vi.fn();
    const reporter = createErrorReporter(flaky, { flushMs: 3_600_000, log });
    reporter.report(new Error('first'), 'GET /api/a');
    await reporter.flush();
    reporter.report(new Error('first'), 'GET /api/a');
    await reporter.flush();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(
      JSON.stringify({ event: 'error_reports_failed', reason: 'connect ECONNREFUSED' }),
    );
    down = false;
    await reporter.stop();
    expect(await rows()).toMatchObject([{ message: 'first', count: 2 }]);
    await flaky.destroy();
  });

  it('deletes reports older than 30 days', async () => {
    await sql`
      insert into error_reports (source, fingerprint, hour, name, message, place, stack, count, first_at, last_at)
      values
        ('server', repeat('1', 64), date_trunc('hour', now() - interval '31 days'), 'Old', '', 'GET /a', '', 1,
          now() - interval '31 days', now() - interval '31 days'),
        ('server', repeat('2', 64), date_trunc('hour', now() - interval '29 days'), 'Recent', '', 'GET /a', '', 1,
          now() - interval '29 days', now() - interval '29 days')`.execute(test.db.admin);
    const reporter = createErrorReporter(test.db.admin, { flushMs: 3_600_000 });
    await reporter.stop();
    expect((await rows()).map((row) => row.name)).toEqual(['Recent']);
  });

  it('is out of reach of the application role', async () => {
    const userId = randomUUID();
    await expect(
      withUser(test.db.app, userId, (trx) => trx.selectFrom('error_reports').selectAll().execute()),
    ).rejects.toMatchObject({ code: '42501' });
    await expect(
      withUser(test.db.app, userId, (trx) => trx.deleteFrom('error_reports').execute()),
    ).rejects.toMatchObject({ code: '42501' });
  });
});

describe('the server reports its unexpected errors (spec 35b)', () => {
  const report = vi.fn();
  const app = createApp({
    env: test.env,
    db: test.db,
    auth: test.auth,
    mail: { mailer: test.outbox, outbox: test.outbox },
    live: test.realtime,
    documents: test.collab,
    files: test.files,
    connections: projectConnections(test.realtime, test.collab),
    errors: { report },
  });
  app.get('/api/monitoring-test/:id', () => {
    throw new Error('Something broke');
  });
  afterAll(() => {
    report.mockReset();
  });

  it('reports what it answers with a 500, by route, not by address', async () => {
    const response = await app.request('/api/monitoring-test/42');
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: { code: 'internal' } });
    expect(report).toHaveBeenCalledWith(expect.any(Error), 'GET /api/monitoring-test/:id');
  });

  it('does not report answers that are meant, like a missing page', async () => {
    report.mockClear();
    expect((await app.request('/api/nothing-here')).status).toBe(404);
    expect(report).not.toHaveBeenCalled();
  });
});
