import { createHash } from 'node:crypto';

import type { DB } from '@covibes/db';
import { sql, type Kysely } from 'kysely';

// Spec 35b: the server's unexpected errors reach the operator through the monitor. They are
// collected in memory by kind and written every few seconds, one row per kind and hour, so a flood
// of errors costs a few writes and no request waits for the database.
const FLUSH_MS = 15_000;
/** Kinds held between two writes; more are counted and dropped. */
const MAX_KINDS = 100;
const HOUR_MS = 3_600_000;
const KEEP_DAYS = 30;
const MAX_STACK_FRAMES = 10;

export type ErrorReporter = {
  /** Collects an error; never throws and never waits. */
  report: (error: unknown, place: string) => void;
  /** Writes what was collected; failed writes are kept for the next one. */
  flush: () => Promise<void>;
  /** Stops the timer and writes what is left. */
  stop: () => Promise<void>;
};

type Collected = {
  fingerprint: string;
  hour: Date;
  name: string;
  message: string;
  place: string;
  stack: string;
  count: number;
  firstAt: Date;
  lastAt: Date;
};

type Described = { name: string; message: string; stack: string };

/** Name, first line of the message and the top of the stack, in the table's limits. */
export function describeError(error: unknown): Described {
  if (!(error instanceof Error)) {
    return { name: 'Thrown', message: clip(firstLine(String(error)), 500), stack: '' };
  }
  const frames = (error.stack ?? '')
    .split('\n')
    .filter((line) => line.trimStart().startsWith('at '))
    .slice(0, MAX_STACK_FRAMES)
    .map((line) => line.trim());
  return {
    name: clip(error.name || 'Error', 100),
    message: clip(firstLine(error.message), 500),
    stack: clip(frames.join('\n'), 4000),
  };
}

/** Ids and numbers differ between occurrences of the same error, so they do not count. */
export function maskMessage(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>')
    .replace(/\d+/g, '<n>');
}

export function errorFingerprint(described: Described, place: string): string {
  return createHash('sha256')
    .update(['server', described.name, maskMessage(described.message), place].join('\n'))
    .digest('hex');
}

export function createErrorReporter(
  admin: Kysely<DB>,
  options: { flushMs?: number; now?: () => Date; log?: (line: string) => void } = {},
): ErrorReporter {
  const now = options.now ?? (() => new Date());
  const log =
    options.log ??
    ((line: string) => {
      console.error(line);
    });
  let collected = new Map<string, Collected>();
  let dropped = 0;
  let failing = false;
  let prunedAt = 0;
  let flushing: Promise<void> | undefined;

  function report(error: unknown, place: string) {
    try {
      const at = now();
      const described = describeError(error);
      const where = clip(place, 200) || 'unknown';
      const fingerprint = errorFingerprint(described, where);
      const hour = new Date(Math.floor(at.getTime() / HOUR_MS) * HOUR_MS);
      const key = `${fingerprint}:${String(hour.getTime())}`;
      const known = collected.get(key);
      if (known) {
        known.count++;
        known.lastAt = at;
      } else if (collected.size >= MAX_KINDS) {
        dropped++;
      } else {
        collected.set(key, {
          fingerprint,
          hour,
          ...described,
          place: where,
          count: 1,
          firstAt: at,
          lastAt: at,
        });
      }
    } catch {
      // Reporting must never turn one error into another.
    }
  }

  async function write() {
    const batch = collected;
    collected = new Map();
    if (dropped > 0) {
      log(JSON.stringify({ event: 'error_reports_dropped', count: dropped }));
      dropped = 0;
    }
    try {
      if (batch.size > 0) {
        await admin
          .insertInto('error_reports')
          .values(
            [...batch.values()].map((entry) => ({
              source: 'server',
              fingerprint: entry.fingerprint,
              hour: entry.hour,
              name: entry.name,
              message: entry.message,
              place: entry.place,
              stack: entry.stack,
              count: entry.count,
              first_at: entry.firstAt,
              last_at: entry.lastAt,
            })),
          )
          .onConflict((conflict) =>
            conflict.columns(['fingerprint', 'hour']).doUpdateSet({
              count: sql`error_reports.count + excluded.count`,
              last_at: sql`greatest(error_reports.last_at, excluded.last_at)`,
            }),
          )
          .execute();
      }
      if (now().getTime() - prunedAt >= HOUR_MS) {
        await admin
          .deleteFrom('error_reports')
          .where('last_at', '<', sql<Date>`now() - make_interval(days => ${KEEP_DAYS})`)
          .execute();
        prunedAt = now().getTime();
      }
      failing = false;
    } catch (error) {
      // Keep what was not written; newer reports of the same kind add to it.
      for (const [key, entry] of batch) {
        const newer = collected.get(key);
        if (newer) {
          newer.count += entry.count;
          newer.firstAt = entry.firstAt;
        } else if (collected.size < MAX_KINDS) {
          collected.set(key, entry);
        } else {
          dropped += entry.count;
        }
      }
      if (!failing) {
        failing = true;
        log(
          JSON.stringify({
            event: 'error_reports_failed',
            reason: error instanceof Error ? firstLine(error.message) : 'unknown',
          }),
        );
      }
    }
  }

  function flush(): Promise<void> {
    flushing ??= write().finally(() => {
      flushing = undefined;
    });
    return flushing;
  }

  const timer = setInterval(() => void flush(), options.flushMs ?? FLUSH_MS);
  timer.unref();

  return {
    report,
    flush,
    stop: async () => {
      clearInterval(timer);
      await flushing;
      await flush();
    },
  };
}

function firstLine(text: string): string {
  return text.split('\n', 1)[0]?.trim() ?? '';
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
