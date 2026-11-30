import { describe, expect, it, vi } from 'vitest';

import type { Mail } from '@server/integrations/mail/mailer';
import { GRACE_ROUNDS } from '@server/monitoring/alerts';
import type { ReadinessReport, ReadyReading } from '@server/monitoring/checks';
import type { DatabaseReading } from '@server/monitoring/events';
import { instanceOf } from '@server/monitoring/notifications';
import { EVENT_LAG_MS, runRound, type RoundDeps } from '@server/monitoring/round';
import { emptyState, type MonitorState } from '@server/monitoring/state';

const ready: ReadinessReport = {
  status: 'ready',
  checks: { database: true, migrations: true, worker: true, collaboration: true },
  queue: { pending: 0, oldestAgeSeconds: 0 },
};
const notReady: ReadinessReport = {
  ...ready,
  status: 'not_ready',
  checks: { ...ready.checks, worker: false },
};

function setup(options: { mail?: boolean } = {}) {
  let clock = new Date('2026-11-30T12:00:00Z');
  let readiness: ReadyReading = { report: ready };
  let database: DatabaseReading | Error = {
    heartbeat: { heartbeatAt: clock, aiAvailable: true, aiRetryAt: null },
    budget: [],
    errors: [],
    dropped: 0,
  };
  const sent: Mail[] = [];
  let mailFails = false;
  const heartbeats: Date[] = [];
  const logged: Record<string, unknown>[] = [];
  const windows: { from: Date; to: Date }[] = [];
  const deps: RoundDeps = {
    now: () => clock,
    readReady: () => Promise.resolve(readiness),
    readDatabase: (window) => {
      windows.push(window);
      return database instanceof Error ? Promise.reject(database) : Promise.resolve(database);
    },
    readBackups: () =>
      Promise.resolve({ text: JSON.stringify({ at: clock.toISOString(), problems: [] }) }),
    readDisks: () =>
      Promise.resolve([
        {
          label: 'database',
          stats: { type: 1, bsize: 4096, blocks: 1000, bavail: 500, files: 0, ffree: 0 },
        },
      ]),
    ...(options.mail === false
      ? {}
      : {
          mail: {
            to: ['ops@example.org', 'oncall@example.org'],
            mailer: {
              send: vi.fn((mail: Mail) => {
                if (mailFails) return Promise.reject(new Error('connect ECONNREFUSED 10.0.0.5:25'));
                sent.push(mail);
                return Promise.resolve();
              }),
            },
          },
        }),
    heartbeat: () => {
      heartbeats.push(clock);
      return Promise.resolve(undefined);
    },
    instance: instanceOf('https://covibes.example.org'),
    log: (event) => logged.push(event),
  };
  let state: MonitorState = emptyState();
  let round = GRACE_ROUNDS;
  return {
    sent,
    heartbeats,
    logged,
    windows,
    set readiness(value: ReadyReading) {
      readiness = value;
    },
    set database(value: DatabaseReading | Error) {
      database = value;
    },
    set mailFails(value: boolean) {
      mailFails = value;
    },
    get state() {
      return state;
    },
    async rounds(count: number) {
      for (let index = 0; index < count; index++) {
        clock = new Date(clock.getTime() + 60_000);
        if (!(database instanceof Error) && database.heartbeat) {
          database = { ...database, heartbeat: { ...database.heartbeat, heartbeatAt: clock } };
        }
        round++;
        state = await runRound(state, deps, round);
      }
    },
  };
}

describe('a round of the monitor (spec 35b)', () => {
  it('calls the heartbeat while all is well and stops it while an alert is open', async () => {
    const monitor = setup();
    await monitor.rounds(2);
    expect(monitor.heartbeats).toHaveLength(2);
    monitor.readiness = { report: notReady };
    await monitor.rounds(3);
    expect(monitor.sent.map((mail) => mail.subject)).toEqual([
      '[covibes.example.org] Critical: The instance is not ready',
    ]);
    expect(monitor.sent[0]?.to).toBe('ops@example.org, oncall@example.org');
    // Two rounds before the alert opened still called it.
    expect(monitor.heartbeats).toHaveLength(4);
    expect(monitor.logged).toMatchObject([{ event: 'alert_opened', alert: 'not_ready' }]);
    monitor.readiness = { report: ready };
    await monitor.rounds(2);
    expect(monitor.sent.at(-1)?.subject).toBe(
      '[covibes.example.org] Resolved: The instance is not ready',
    );
    expect(monitor.heartbeats).toHaveLength(5);
  });

  it('keeps a mail that failed, stops the heartbeat and delivers it once the way works', async () => {
    const monitor = setup();
    monitor.mailFails = true;
    await monitor.rounds(1);
    monitor.database = {
      heartbeat: null,
      budget: [{ month: '2026-11', committedUsd: '16', limitUsd: '20' }],
      errors: [],
      dropped: 0,
    };
    await monitor.rounds(2);
    expect(monitor.state.delivery).toMatchObject({ reason: 'connect ECONNREFUSED 10.0.0.5:25' });
    expect(monitor.logged).toContainEqual(
      expect.objectContaining({
        event: 'notification_failed',
        reason: 'connect ECONNREFUSED 10.0.0.5:25',
      }),
    );
    expect(monitor.heartbeats).toHaveLength(1);
    monitor.mailFails = false;
    monitor.database = { heartbeat: null, budget: [], errors: [], dropped: 0 };
    await monitor.rounds(1);
    expect(monitor.sent.map((mail) => mail.subject)).toEqual([
      '[covibes.example.org] Warning: 80 % of the AI budget for 2026-11 is committed',
    ]);
    expect(monitor.state.delivery).toEqual({});
    expect(monitor.heartbeats).toHaveLength(2);
  });

  it('reads events in gapless windows that end a minute before the round', async () => {
    const monitor = setup();
    await monitor.rounds(3);
    const [first, second, third] = monitor.windows;
    expect(first?.from).toEqual(first?.to);
    expect(second?.from).toEqual(first?.to);
    expect(third?.from).toEqual(second?.to);
    expect(new Date('2026-11-30T12:03:00Z').getTime() - (third?.to.getTime() ?? 0)).toBe(
      EVENT_LAG_MS,
    );
  });

  it('does not move on while the database cannot be read', async () => {
    const monitor = setup();
    await monitor.rounds(1);
    const cursor = monitor.state.cursor;
    monitor.database = new Error('connection refused');
    await monitor.rounds(2);
    expect(monitor.state.cursor).toBe(cursor);
    expect(monitor.windows.at(-1)?.from.toISOString()).toBe(cursor);
  });

  it('logs alerts without mail and still calls the heartbeat', async () => {
    const monitor = setup({ mail: false });
    monitor.readiness = { failure: 'the app could not be reached' };
    await monitor.rounds(3);
    expect(monitor.logged).toMatchObject([
      {
        event: 'alert_opened',
        alert: 'not_ready',
        open: { summary: 'The instance does not answer' },
      },
    ]);
    expect(monitor.state.alerts.not_ready?.open?.notified).toBeDefined();
    expect(monitor.heartbeats).toHaveLength(2);
  });
});
