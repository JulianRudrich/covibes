import { describe, expect, it } from 'vitest';

import {
  advance,
  delivered,
  GRACE_ROUNDS,
  openAlerts,
  pendingNotices,
  type Notice,
} from '@server/monitoring/alerts';
import type { Observation } from '@server/monitoring/checks';
import { ALERT_KEYS, emptyState, type AlertKey, type MonitorState } from '@server/monitoring/state';

const OK: Observation = { status: 'ok' };
const UNKNOWN: Observation = { status: 'unknown', reason: 'not read' };
const start = new Date('2026-11-30T12:00:00Z');
const at = (minute: number) => new Date(start.getTime() + minute * 60_000);

function problem(severity: 'warning' | 'critical' = 'critical', detail = 'worker'): Observation {
  return { status: 'problem', severity, summary: 'The instance is not ready', details: [detail] };
}

function observe(overrides: Partial<Record<AlertKey, Observation>> = {}) {
  return Object.fromEntries(ALERT_KEYS.map((key) => [key, overrides[key] ?? OK])) as Record<
    AlertKey,
    Observation
  >;
}

/** Runs rounds one minute apart, each round sending everything due. */
function rounds(
  state: MonitorState,
  from: number,
  count: number,
  observations: Partial<Record<AlertKey, Observation>>,
  sent: Notice[] = [],
): MonitorState {
  for (let index = 0; index < count; index++) {
    const minute = from + index;
    state = advance(state, observe(observations), undefined, at(minute), minute + 1).state;
    for (const notice of pendingNotices(state, at(minute))) {
      sent.push(notice);
      state = delivered(state, notice, at(minute));
    }
  }
  return state;
}

describe('alerts (spec 35b)', () => {
  it('opens a condition only after its rounds and never during the grace after a start', () => {
    const sent: Notice[] = [];
    let state = rounds(emptyState(), 0, GRACE_ROUNDS, { not_ready: problem() }, sent);
    expect(openAlerts(state)).toEqual([]);
    state = rounds(state, GRACE_ROUNDS, 1, { not_ready: problem() }, sent);
    expect(sent).toMatchObject([{ kind: 'opened', alert: 'not_ready' }]);
    // Since the first failing round, not since the opening.
    expect(openAlerts(state)[0]?.[1].since).toBe(at(0).toISOString());
  });

  it('opens after three failing rounds in a row and ignores a single hiccup', () => {
    const sent: Notice[] = [];
    let state = rounds(emptyState(), 20, 2, { not_ready: problem() }, sent);
    state = rounds(state, 22, 1, {}, sent);
    state = rounds(state, 23, 2, { not_ready: problem() }, sent);
    expect(sent).toEqual([]);
    rounds(state, 25, 1, { not_ready: problem() }, sent);
    expect(sent).toMatchObject([{ kind: 'opened', alert: 'not_ready' }]);
  });

  it('resolves after passing rounds and mails the resolution of a notified alert', () => {
    const sent: Notice[] = [];
    let state = rounds(emptyState(), 20, 3, { not_ready: problem() }, sent);
    state = rounds(state, 23, 1, {}, sent);
    expect(openAlerts(state)).toHaveLength(1);
    state = rounds(state, 24, 1, {}, sent);
    expect(openAlerts(state)).toEqual([]);
    expect(sent.map((notice) => notice.kind)).toEqual(['opened', 'resolved']);
    expect(sent[1]).toMatchObject({
      resolved: { since: at(20).toISOString(), until: at(24).toISOString() },
    });
  });

  it('keeps everything as it is while a condition cannot be read', () => {
    let state = rounds(emptyState(), 20, 3, { not_ready: problem() }, []);
    state = rounds(state, 23, 5, { not_ready: UNKNOWN }, []);
    expect(openAlerts(state)).toHaveLength(1);
    expect(state.alerts.not_ready?.failing).toBe(3);
  });

  it('mails a worsening, reminds once a day and logs the changes', () => {
    const sent: Notice[] = [];
    let state = rounds(emptyState(), 20, 3, { disk_low: problem('warning') }, sent);
    const worse = advance(state, observe({ disk_low: problem('critical') }), undefined, at(23), 24);
    expect(worse.changes).toMatchObject([{ event: 'alert_worsened', alert: 'disk_low' }]);
    state = rounds(state, 23, 1, { disk_low: problem('critical') }, sent);
    expect(sent.map((notice) => notice.kind)).toEqual(['opened', 'worsened']);
    // A lower severity changes the text but sends nothing.
    state = rounds(state, 24, 1, { disk_low: problem('warning') }, sent);
    expect(sent).toHaveLength(2);
    expect(pendingNotices(state, at(23 + 24 * 60 - 1))).toEqual([]);
    expect(pendingNotices(state, at(23 + 24 * 60))).toMatchObject([{ kind: 'reminder' }]);
  });

  it('keeps an alert pending until its mail is delivered', () => {
    let state = emptyState();
    for (let minute = 20; minute < 23; minute++) {
      state = advance(
        state,
        observe({ not_ready: problem() }),
        undefined,
        at(minute),
        minute,
      ).state;
    }
    expect(pendingNotices(state, at(23))).toMatchObject([{ kind: 'opened' }]);
    expect(pendingNotices(state, at(30))).toMatchObject([{ kind: 'opened' }]);
    // Resolved before anyone heard of it: no resolution mail either.
    for (let minute = 31; minute < 33; minute++) {
      state = advance(state, observe(), undefined, at(minute), minute).state;
    }
    expect(pendingNotices(state, at(33))).toEqual([]);
  });

  it('mails a budget warning once and collects errors into one mail at most every 15 minutes', () => {
    const events = {
      budget: [{ month: '2026-11', committedUsd: '16.2', limitUsd: '20' }],
      errors: [
        { key: 'server:1', kind: 'server' as const, title: 'TypeError: x (GET /api/a)', count: 2 },
        { key: 'job:mail:boom', kind: 'job' as const, title: 'notification_mail: boom', count: 1 },
      ],
      dropped: 0,
    };
    let state = advance(emptyState(), observe(), events, at(0), 1).state;
    const due = pendingNotices(state, at(0));
    expect(due.map((notice) => notice.kind)).toEqual(['budget', 'errors']);
    for (const notice of due) state = delivered(state, notice, at(0));

    const again = {
      budget: [],
      errors: [
        { key: 'server:1', kind: 'server' as const, title: 'TypeError: x (GET /api/a)', count: 5 },
        { key: 'job:mail:boom', kind: 'job' as const, title: 'notification_mail: boom', count: 2 },
      ],
      dropped: 1,
    };
    state = advance(state, observe(), again, at(5), 2).state;
    state = advance(
      state,
      observe(),
      { budget: [], errors: again.errors.slice(1), dropped: 0 },
      at(6),
      3,
    ).state;
    expect(pendingNotices(state, at(14))).toEqual([]);
    expect(pendingNotices(state, at(15))).toMatchObject([
      {
        kind: 'errors',
        dropped: 1,
        since: at(5).toISOString(),
        // The server row repeats its hour's count; jobs add up.
        items: [
          { key: 'server:1', count: 5 },
          { key: 'job:mail:boom', count: 4 },
        ],
      },
    ]);
  });
});
