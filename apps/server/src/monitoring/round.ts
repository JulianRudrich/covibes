import type { Mailer } from '@server/integrations/mail/mailer';
import { advance, delivered, openAlerts, pendingNotices } from '@server/monitoring/alerts';
import {
  observeAi,
  observeBackups,
  observeDisks,
  observeJobs,
  observeReadiness,
  type BackupReading,
  type DiskReading,
  type ReadyReading,
} from '@server/monitoring/checks';
import type { DatabaseReading } from '@server/monitoring/events';
import { renderNotice, type Instance } from '@server/monitoring/notifications';
import type { MonitorState } from '@server/monitoring/state';

// One round of the monitor (spec 35b): read, observe, take into the state, send what is due and
// call the heartbeat when all is well. Every reading is injected, so tests need no deployment.

/** Events are read up to this long before the round, so rows committed late are not missed. */
export const EVENT_LAG_MS = 60_000;

export type RoundDeps = {
  now: () => Date;
  readReady: () => Promise<ReadyReading>;
  readDatabase: (window: { from: Date; to: Date }) => Promise<DatabaseReading>;
  readBackups: () => Promise<BackupReading>;
  readDisks: () => Promise<DiskReading[]>;
  /** Missing when no mail is configured: the log is then the only way. */
  mail?: { mailer: Mailer; to: string[] };
  /** Calls the heartbeat; returns why it failed, if it did. */
  heartbeat?: () => Promise<string | undefined>;
  instance: Instance;
  log: (event: Record<string, unknown>) => void;
};

export async function runRound(
  state: MonitorState,
  deps: RoundDeps,
  round: number,
): Promise<MonitorState> {
  const started = deps.now();
  const to = new Date(started.getTime() - EVENT_LAG_MS);
  // A first start reads no history; a cursor ahead of the clock reads an empty window.
  const cursor = state.cursor ? new Date(state.cursor) : undefined;
  const from = cursor && cursor < to ? cursor : to;
  const [ready, database, backups, disks] = await Promise.all([
    deps.readReady(),
    deps.readDatabase({ from, to }).catch(() => undefined),
    deps.readBackups(),
    deps.readDisks(),
  ]);

  const advanced = advance(
    state,
    {
      not_ready: observeReadiness(ready),
      ai_failing: observeAi(database?.heartbeat, started),
      jobs_waiting: observeJobs(ready),
      backups_unhealthy: observeBackups(backups, started),
      disk_low: observeDisks(disks),
    },
    database,
    started,
    round,
  );
  let next = advanced.state;
  if (database) next = { ...next, cursor: to.toISOString() };
  for (const change of advanced.changes) deps.log({ ...change });

  for (const notice of pendingNotices(next, started)) {
    if (!deps.mail) {
      next = delivered(next, notice, started);
      continue;
    }
    const mail = renderNotice(notice, deps.instance, started);
    try {
      await deps.mail.mailer.send({ to: deps.mail.to.join(', '), ...mail });
      next = delivered(next, notice, started);
      if (notice.kind === 'reminder') deps.log({ event: 'alert_reminded', alert: notice.alert });
      next = { ...next, delivery: {} };
    } catch (error) {
      const reason = error instanceof Error ? error.message.split('\n', 1)[0] : 'unknown';
      deps.log({ event: 'notification_failed', subject: mail.subject, reason });
      next = {
        ...next,
        delivery: { failingSince: next.delivery.failingSince ?? started.toISOString(), reason },
      };
      // The way is down; the next round tries again, in the same order.
      break;
    }
  }

  if (deps.heartbeat && openAlerts(next).length === 0 && !next.delivery.failingSince) {
    const failure = await deps.heartbeat();
    if (failure) deps.log({ event: 'heartbeat_failed', reason: failure });
  }
  return { ...next, roundAt: deps.now().toISOString() };
}
