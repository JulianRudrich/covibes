import type { DB } from '@covibes/db';
import { startTestDatabase, type TestDatabase } from '@covibes/db/testing';
import { Kysely, PostgresDialect } from 'kysely';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readDatabase } from '@server/monitoring/events';

// Its own database: the events are read by time window across tables other tests write to.
let database: TestDatabase;
let pool: pg.Pool;
let admin: Kysely<DB>;
let projectId: string;

beforeAll(async () => {
  database = await startTestDatabase();
  pool = new pg.Pool({ connectionString: database.adminUrl });
  admin = new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
  const user = await pool.query<{ id: string }>(
    "insert into users (name, email, email_verified) values ('Ops', 'ops@example.org', true) returning id",
  );
  const project = await pool.query<{ id: string }>(
    "insert into projects (name, owner_id) values ('Monitoring', $1) returning id",
    [user.rows[0]?.id],
  );
  projectId = project.rows[0]?.id ?? '';
});
afterAll(async () => {
  await admin.destroy();
  await database.stop();
});

const window = (fromMinutes: number, toMinutes: number) => ({
  from: new Date(Date.now() + fromMinutes * 60_000),
  to: new Date(Date.now() + toMinutes * 60_000),
});

describe('events of the monitor (spec 35b)', () => {
  it('reads the worker heartbeat, budget warnings, error reports, failed jobs and failed runs', async () => {
    await pool.query(
      `insert into worker_heartbeats (singleton, instance_id, heartbeat_at, ai_available, ai_retry_at)
       values (true, gen_random_uuid(), now(), false, now() + interval '1 minute')`,
    );
    await pool.query(
      `insert into ai_budget_warnings (month, created_at, committed_usd, limit_usd)
       values ('2026-11-01', now() - interval '5 minutes', 16.2, 20),
              ('2026-10-01', now() - interval '40 days', 17, 20)`,
    );
    await pool.query(
      `insert into error_reports (source, fingerprint, hour, name, message, place, stack, count, first_at, last_at)
       values ('server', repeat('a', 64), date_trunc('hour', now()), 'TypeError', 'boom', 'GET /api/x', '', 3,
               now() - interval '6 minutes', now() - interval '5 minutes'),
              ('server', repeat('b', 64), date_trunc('hour', now() - interval '2 days'), 'Error', 'old', 'GET /api/y', '', 1,
               now() - interval '2 days', now() - interval '2 days')`,
    );
    const job = await pool.query<{ id: string }>(
      "select id from graphile_worker.add_job('notification_mail', '{}'::json, max_attempts => 1)",
    );
    // As the worker leaves a job whose last attempt failed.
    await pool.query(
      `update graphile_worker._private_jobs
       set attempts = 1, last_error = E'[\\n  {\\n    "message": "Invalid input"\\n  }\\n]'
       where id = $1`,
      [job.rows[0]?.id],
    );
    await pool.query(
      `insert into ai_runs (project_id, agent_key, status, error, finished_at)
       values ($1, 'moderator', 'error', E'AI access is temporarily\\nunavailable', now() - interval '5 minutes'),
              ($1, 'critic', 'error', 'AI access is temporarily unavailable', now() - interval '5 minutes'),
              ($1, 'critic', 'done', null, now() - interval '5 minutes')`,
      [projectId],
    );

    const reading = await readDatabase(admin, window(-10, 1));
    expect(reading.heartbeat).toMatchObject({ aiAvailable: false });
    expect(reading.heartbeat?.aiRetryAt).toBeInstanceOf(Date);
    expect(reading.budget).toEqual([
      { month: '2026-11', committedUsd: '16.200000', limitUsd: '20.000000' },
    ]);
    expect(reading.errors).toMatchObject([
      { kind: 'server', title: 'TypeError: boom (GET /api/x)', count: 3 },
      { kind: 'job', title: 'notification_mail: [ { "message": "Invalid input" } ]', count: 1 },
      { kind: 'run', title: 'AI access is temporarily unavailable', count: 2 },
    ]);
    expect(reading.dropped).toBe(0);

    // The next window starts where this one ended, so nothing is read twice.
    const next = await readDatabase(admin, window(1, 2));
    expect(next.budget).toEqual([]);
    expect(next.errors).toEqual([]);
  });

  it('counts what does not fit as dropped', async () => {
    await pool.query(
      `insert into error_reports (source, fingerprint, hour, name, message, place, stack, count, first_at, last_at)
       select 'server', lpad(to_hex(n), 64, '0'), date_trunc('hour', now()), 'Error', 'kind ' || n, 'GET /api/z', '', 1,
         now() + interval '3 minutes', now() + interval '3 minutes'
       from generate_series(1, 53) n`,
    );
    const reading = await readDatabase(admin, window(2, 4));
    expect(reading.errors).toHaveLength(50);
    expect(reading.dropped).toBe(3);
  });
});
