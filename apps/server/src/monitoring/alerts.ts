import type { Observation } from '@server/monitoring/checks';
import type { DatabaseReading } from '@server/monitoring/events';
import {
  ALERT_KEYS,
  type AlertKey,
  type AlertState,
  type BudgetWarning,
  type ErrorItem,
  type MonitorState,
  type OpenAlert,
} from '@server/monitoring/state';

// When alerts open, worsen, remind and resolve, and what is to be sent (spec 35b). Pure functions
// of the state, the observations and the time; the round reads and sends.

/** Rounds in a row before an alert opens, and before it resolves. */
export const RULES: Record<AlertKey, { openAfter: number; resolveAfter: number }> = {
  not_ready: { openAfter: 3, resolveAfter: 2 },
  ai_failing: { openAfter: 5, resolveAfter: 1 },
  jobs_waiting: { openAfter: 3, resolveAfter: 2 },
  backups_unhealthy: { openAfter: 30, resolveAfter: 1 },
  disk_low: { openAfter: 3, resolveAfter: 30 },
};
/** No alert opens in the first rounds after a start, while the deployment comes up. */
export const GRACE_ROUNDS = 10;
const REMIND_AFTER_MS = 24 * 3_600_000;
const ERRORS_EVERY_MS = 15 * 60_000;
const MAX_ERROR_ITEMS = 50;

export type Notice =
  | { kind: 'opened' | 'worsened' | 'reminder'; alert: AlertKey; open: OpenAlert }
  | {
      kind: 'resolved';
      alert: AlertKey;
      resolved: NonNullable<AlertState['resolved']>;
    }
  | { kind: 'budget'; warning: BudgetWarning }
  | { kind: 'errors'; items: ErrorItem[]; dropped: number; since: string };

/** What changed in a round, for the log. */
export type Change =
  | { event: 'alert_opened' | 'alert_worsened'; alert: AlertKey; open: OpenAlert }
  | { event: 'alert_resolved'; alert: AlertKey; summary: string }
  | { event: 'budget_warning'; warning: BudgetWarning }
  | { event: 'errors_reported'; items: ErrorItem[] };

const RANK = { warning: 1, critical: 2 } as const;

/**
 * Takes one round's observations and events into the state. `round` counts the rounds since the
 * monitor started; `events` is missing when the database could not be read.
 */
export function advance(
  state: MonitorState,
  observations: Record<AlertKey, Observation>,
  events: Pick<DatabaseReading, 'budget' | 'errors' | 'dropped'> | undefined,
  now: Date,
  round: number,
): { state: MonitorState; changes: Change[] } {
  const at = now.toISOString();
  const changes: Change[] = [];
  const alerts: MonitorState['alerts'] = { ...state.alerts };
  for (const key of ALERT_KEYS) {
    const previous = alerts[key] ?? { failing: 0, passing: 0 };
    const observation = observations[key];
    if (observation.status === 'unknown') continue;
    if (observation.status === 'problem') {
      const failing = previous.failing + 1;
      const firstFailingAt = previous.firstFailingAt ?? at;
      let open = previous.open;
      if (open) {
        const worse = RANK[observation.severity] > RANK[open.severity];
        open = {
          ...open,
          severity: observation.severity,
          summary: observation.summary,
          details: observation.details,
        };
        if (worse) changes.push({ event: 'alert_worsened', alert: key, open });
      } else if (failing >= RULES[key].openAfter && round > GRACE_ROUNDS) {
        open = {
          since: firstFailingAt,
          severity: observation.severity,
          summary: observation.summary,
          details: observation.details,
        };
        changes.push({ event: 'alert_opened', alert: key, open });
      }
      alerts[key] = { ...previous, failing, passing: 0, firstFailingAt, open };
      continue;
    }
    const passing = previous.passing + 1;
    const next: AlertState = { failing: 0, passing };
    if (previous.resolved) next.resolved = previous.resolved;
    if (previous.open && passing < RULES[key].resolveAfter) next.open = previous.open;
    else if (previous.open) {
      changes.push({ event: 'alert_resolved', alert: key, summary: previous.open.summary });
      // Only a resolution of an alert the operator heard of is worth a mail.
      if (previous.open.notified) {
        next.resolved = { since: previous.open.since, until: at, summary: previous.open.summary };
      }
    }
    alerts[key] = next;
  }

  let { budget, errors } = state;
  if (events) {
    for (const warning of events.budget) {
      changes.push({ event: 'budget_warning', warning });
      if (!budget.some((pending) => pending.month === warning.month)) budget = [...budget, warning];
    }
    if (events.errors.length > 0 || events.dropped > 0) {
      if (events.errors.length > 0)
        changes.push({ event: 'errors_reported', items: events.errors });
      errors = collectErrors(errors, events.errors, events.dropped, at);
    }
  }
  return { state: { ...state, alerts, budget, errors }, changes };
}

/** Server errors repeat their row's count for the hour; jobs and runs add up. */
function collectErrors(
  pending: MonitorState['errors'],
  items: ErrorItem[],
  dropped: number,
  at: string,
): MonitorState['errors'] {
  const merged = new Map(pending.items.map((item) => [item.key, item]));
  let left = pending.dropped + dropped;
  for (const item of items) {
    const known = merged.get(item.key);
    if (known) {
      merged.set(item.key, {
        ...known,
        count: item.kind === 'server' ? item.count : known.count + item.count,
      });
    } else if (merged.size < MAX_ERROR_ITEMS) {
      merged.set(item.key, item);
    } else {
      left++;
    }
  }
  return { ...pending, items: [...merged.values()], dropped: left, since: pending.since ?? at };
}

/** What is due to be sent now, in the order it should arrive. */
export function pendingNotices(state: MonitorState, now: Date): Notice[] {
  const notices: Notice[] = [];
  for (const key of ALERT_KEYS) {
    const resolved = state.alerts[key]?.resolved;
    if (resolved) notices.push({ kind: 'resolved', alert: key, resolved });
  }
  for (const key of ALERT_KEYS) {
    const open = state.alerts[key]?.open;
    if (!open) continue;
    if (!open.notified) notices.push({ kind: 'opened', alert: key, open });
    else if (RANK[open.severity] > RANK[open.notified.severity]) {
      notices.push({ kind: 'worsened', alert: key, open });
    } else if (
      now.getTime() - new Date(open.remindedAt ?? open.notified.at).getTime() >=
      REMIND_AFTER_MS
    ) {
      notices.push({ kind: 'reminder', alert: key, open });
    }
  }
  for (const warning of state.budget) notices.push({ kind: 'budget', warning });
  const { errors } = state;
  if (
    (errors.items.length > 0 || errors.dropped > 0) &&
    (!errors.sentAt || now.getTime() - new Date(errors.sentAt).getTime() >= ERRORS_EVERY_MS)
  ) {
    notices.push({
      kind: 'errors',
      items: errors.items,
      dropped: errors.dropped,
      since: errors.since ?? now.toISOString(),
    });
  }
  return notices;
}

/** Records that a notice reached the operator. */
export function delivered(state: MonitorState, notice: Notice, now: Date): MonitorState {
  const at = now.toISOString();
  switch (notice.kind) {
    case 'resolved': {
      const alert = state.alerts[notice.alert];
      if (!alert) return state;
      const rest: AlertState = { ...alert };
      delete rest.resolved;
      return { ...state, alerts: { ...state.alerts, [notice.alert]: rest } };
    }
    case 'opened':
    case 'worsened':
    case 'reminder': {
      const alert = state.alerts[notice.alert];
      if (!alert?.open) return state;
      const open: OpenAlert =
        notice.kind === 'reminder'
          ? { ...alert.open, remindedAt: at }
          : { ...alert.open, notified: { at, severity: alert.open.severity } };
      return { ...state, alerts: { ...state.alerts, [notice.alert]: { ...alert, open } } };
    }
    case 'budget':
      return {
        ...state,
        budget: state.budget.filter((warning) => warning.month !== notice.warning.month),
      };
    case 'errors':
      return { ...state, errors: { items: [], dropped: 0, sentAt: at } };
  }
}

export function openAlerts(state: MonitorState): [AlertKey, OpenAlert][] {
  return ALERT_KEYS.flatMap((key) => {
    const open = state.alerts[key]?.open;
    return open ? [[key, open] as [AlertKey, OpenAlert]] : [];
  });
}
