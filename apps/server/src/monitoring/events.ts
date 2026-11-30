import type { DB } from '@covibes/db';
import { sql, type Kysely } from 'kysely';

import type { WorkerHeartbeat } from '@server/monitoring/checks';
import type { BudgetWarning, ErrorItem } from '@server/monitoring/state';

// What the monitor (spec 35b) reads from the database in one read-only transaction: the worker's
// view of the AI, and the events of a time window: budget warnings (spec 40), the server's error
// reports, jobs that failed for good and AI runs that failed for good. Reasons of jobs and runs
// are put on one line: a validation error, for one, spans many.

/** More rows of one kind than this in a window are summed up as dropped. */
const ROWS_PER_KIND = 50;

export type DatabaseReading = {
  heartbeat: WorkerHeartbeat | null;
  budget: BudgetWarning[];
  errors: ErrorItem[];
  /** Errors beyond what the mail lists. */
  dropped: number;
};

export async function readDatabase(
  admin: Kysely<DB>,
  window: { from: Date; to: Date },
): Promise<DatabaseReading> {
  return admin
    .transaction()
    .setAccessMode('read only')
    .execute(async (trx) => {
      await sql`set local statement_timeout = '5s'`.execute(trx);
      const heartbeat = await sql<{
        heartbeat_at: Date;
        ai_available: boolean;
        ai_retry_at: Date | null;
      }>`select heartbeat_at, ai_available, ai_retry_at from public.worker_heartbeats
         where singleton`.execute(trx);
      const budget = await sql<{ month: string; committed_usd: string; limit_usd: string }>`
        select to_char(month, 'YYYY-MM') as month, committed_usd::text, limit_usd::text
        from public.ai_budget_warnings
        where created_at > ${window.from} and created_at <= ${window.to}
        order by created_at`.execute(trx);
      const reports = await sql<{
        id: string;
        name: string;
        message: string;
        place: string;
        count: number;
        hour: Date;
        total: number;
      }>`
        select id::text, name, message, place, count, hour, count(*) over ()::integer as total
        from public.error_reports
        where last_at > ${window.from} and last_at <= ${window.to}
        order by last_at desc
        limit ${ROWS_PER_KIND}`.execute(trx);
      const jobs = await sql<{ task: string; reason: string; count: number; total: number }>`
        select task_identifier as task,
          left(btrim(regexp_replace(last_error, '\\s+', ' ', 'g')), 300) as reason,
          count(*)::integer as count, count(*) over ()::integer as total
        from graphile_worker.jobs
        where attempts >= max_attempts and last_error is not null
          and updated_at > ${window.from} and updated_at <= ${window.to}
        group by 1, 2
        order by count desc
        limit ${ROWS_PER_KIND}`.execute(trx);
      const runs = await sql<{ reason: string; count: number; total: number }>`
        select left(btrim(regexp_replace(coalesce(error, 'no reason recorded'), '\\s+', ' ', 'g')), 300)
            as reason,
          count(*)::integer as count, count(*) over ()::integer as total
        from public.ai_runs
        where status = 'error' and finished_at > ${window.from} and finished_at <= ${window.to}
        group by 1
        order by count desc
        limit ${ROWS_PER_KIND}`.execute(trx);

      const row = heartbeat.rows[0];
      const errors: ErrorItem[] = [
        ...reports.rows.map((report): ErrorItem => ({
          key: `server:${report.id}`,
          kind: 'server',
          title: `${report.name}: ${report.message} (${report.place})`,
          count: report.count,
          hour: report.hour.toISOString(),
        })),
        ...jobs.rows.map((job): ErrorItem => ({
          key: `job:${job.task}:${job.reason}`,
          kind: 'job',
          title: `${job.task}: ${job.reason}`,
          count: job.count,
        })),
        ...runs.rows.map((run): ErrorItem => ({
          key: `run:${run.reason}`,
          kind: 'run',
          title: run.reason,
          count: run.count,
        })),
      ];
      // `total` counts the groups before the limit; the groups left out are reported as a number.
      const left = (rows: { total: number }[]) => Math.max(0, (rows[0]?.total ?? 0) - rows.length);
      return {
        heartbeat: row
          ? {
              heartbeatAt: row.heartbeat_at,
              aiAvailable: row.ai_available,
              aiRetryAt: row.ai_retry_at,
            }
          : null,
        budget: budget.rows.map((warning) => ({
          month: warning.month,
          committedUsd: warning.committed_usd,
          limitUsd: warning.limit_usd,
        })),
        errors,
        dropped: left(reports.rows) + left(jobs.rows) + left(runs.rows),
      };
    });
}
