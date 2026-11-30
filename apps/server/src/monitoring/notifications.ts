import type { Notice } from '@server/monitoring/alerts';
import { formatTime, minutes } from '@server/monitoring/checks';
import type { AlertKey, ErrorItem } from '@server/monitoring/state';

// The mails of the monitor (spec 35b). English, like the guide and the log; the subject names the
// instance, so mails from staging and production are told apart.

export type Instance = { host: string; url: string };
export type AlertMail = { subject: string; text: string };

/** The section of context/runbook.md that helps with each alert. */
const RUNBOOK: Record<AlertKey | 'budget' | 'errors', string> = {
  not_ready: 'The instance is not ready',
  ai_failing: 'AI calls fail',
  jobs_waiting: 'Jobs wait or fail',
  backups_unhealthy: 'The backups are unhealthy',
  disk_low: 'The disk fills up',
  budget: 'The AI budget is nearly used up',
  errors: 'Errors were reported',
};

const SEVERITY = { warning: 'Warning', critical: 'Critical' } as const;

const KIND_TITLES: Record<ErrorItem['kind'], string> = {
  server: 'Server errors',
  job: 'Jobs that failed for good',
  run: 'AI runs that failed for good',
};

export function instanceOf(appUrl: string): Instance {
  return { host: new URL(appUrl).host, url: appUrl };
}

export function renderNotice(notice: Notice, instance: Instance, now: Date): AlertMail {
  const footer = (section: string) =>
    [
      '',
      `What to do: see "${section}" in the runbook (context/runbook.md).`,
      'Open alerts: docker compose exec monitor node dist/monitor.js status',
    ].join('\n');
  switch (notice.kind) {
    case 'opened':
    case 'worsened':
    case 'reminder': {
      const { open } = notice;
      const label =
        notice.kind === 'reminder'
          ? `Still open, ${SEVERITY[open.severity].toLowerCase()}`
          : SEVERITY[open.severity];
      return {
        subject: `[${instance.host}] ${label}: ${open.summary}`,
        text: [
          `${open.summary}.`,
          '',
          `Since: ${formatTime(new Date(open.since))} (${minutes(now.getTime() - new Date(open.since).getTime())} ago)`,
          `Severity: ${open.severity}`,
          `Instance: ${instance.url}`,
          '',
          ...open.details.map((detail) => `- ${detail}`),
          footer(RUNBOOK[notice.alert]),
        ].join('\n'),
      };
    }
    case 'resolved': {
      const { resolved } = notice;
      const since = new Date(resolved.since);
      const until = new Date(resolved.until);
      return {
        subject: `[${instance.host}] Resolved: ${resolved.summary}`,
        text: [
          `Resolved: ${resolved.summary}.`,
          '',
          `From ${formatTime(since)} to ${formatTime(until)} (${minutes(until.getTime() - since.getTime())}).`,
          `Instance: ${instance.url}`,
        ].join('\n'),
      };
    }
    case 'budget': {
      const { warning } = notice;
      const committed = Number(warning.committedUsd).toFixed(2);
      const limit = Number(warning.limitUsd).toFixed(2);
      return {
        subject: `[${instance.host}] Warning: 80 % of the AI budget for ${warning.month} is committed`,
        text: [
          `${committed} of ${limit} USD of the instance's AI budget for ${warning.month} are committed, spent or reserved for running calls.`,
          'When the limit is reached, no model is called until the next month begins (UTC).',
          `Instance: ${instance.url}`,
          footer(RUNBOOK.budget),
        ].join('\n'),
      };
    }
    case 'errors': {
      const kinds = notice.items.length + notice.dropped;
      const sections = (['server', 'job', 'run'] as const).flatMap((kind) => {
        const items = notice.items.filter((item) => item.kind === kind);
        if (items.length === 0) return [];
        return [
          '',
          `${KIND_TITLES[kind]}:`,
          ...items.map(
            (item) =>
              `- ${item.title}: ${String(item.count)} time${item.count === 1 ? '' : 's'}` +
              (item.hour ? ` in the hour from ${formatTime(new Date(item.hour))}` : ''),
          ),
        ];
      });
      return {
        subject: `[${instance.host}] Errors: ${String(kinds)} kind${kinds === 1 ? '' : 's'} since ${formatTime(new Date(notice.since))}`,
        text: [
          `Errors since ${formatTime(new Date(notice.since))}.`,
          `Instance: ${instance.url}`,
          ...sections,
          ...(notice.dropped > 0
            ? [
                '',
                `${String(notice.dropped)} more kind${notice.dropped === 1 ? '' : 's'} did not fit into this mail.`,
              ]
            : []),
          '',
          'Details: docker compose logs app worker',
          footer(RUNBOOK.errors),
        ].join('\n'),
      };
    }
  }
}

export function testMail(instance: Instance, now: Date): AlertMail {
  return {
    subject: `[${instance.host}] Test: alerts reach you`,
    text: [
      'This is a test alert of the Covibes monitor.',
      '',
      `Sent: ${formatTime(now)}`,
      `Instance: ${instance.url}`,
    ].join('\n'),
  };
}

/** Calls the heartbeat; returns why it failed, if it did. */
export async function callHeartbeat(
  url: string,
  fetcher: typeof fetch = fetch,
): Promise<string | undefined> {
  try {
    const response = await fetcher(url, { signal: AbortSignal.timeout(10_000) });
    return response.ok ? undefined : `the heartbeat URL answered HTTP ${String(response.status)}`;
  } catch {
    return 'the heartbeat URL could not be reached';
  }
}
