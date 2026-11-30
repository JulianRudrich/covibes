import { describe, expect, it } from 'vitest';

import {
  callHeartbeat,
  instanceOf,
  renderNotice,
  testMail,
} from '@server/monitoring/notifications';

const instance = instanceOf('https://covibes.example.org');
const now = new Date('2026-11-30T12:30:00Z');
const open = {
  since: '2026-11-30T12:05:00.000Z',
  severity: 'critical' as const,
  summary: 'The instance is not ready',
  details: ['worker: the worker has not reported for more than 45 seconds'],
};

describe('alert mails (spec 35b)', () => {
  it('names the instance, the time, the details and the runbook section', () => {
    const mail = renderNotice({ kind: 'opened', alert: 'not_ready', open }, instance, now);
    expect(mail.subject).toBe('[covibes.example.org] Critical: The instance is not ready');
    expect(mail.text).toBe(
      [
        'The instance is not ready.',
        '',
        'Since: 2026-11-30 12:05 UTC (25 minutes ago)',
        'Severity: critical',
        'Instance: https://covibes.example.org',
        '',
        '- worker: the worker has not reported for more than 45 seconds',
        '',
        'What to do: see "The instance is not ready" in the runbook (context/runbook.md).',
        'Open alerts: docker compose exec monitor node dist/monitor.js status',
      ].join('\n'),
    );
  });

  it('says when an alert is still open and when it resolved', () => {
    expect(
      renderNotice(
        { kind: 'reminder', alert: 'disk_low', open: { ...open, severity: 'warning' } },
        instance,
        now,
      ).subject,
    ).toBe('[covibes.example.org] Still open, warning: The instance is not ready');
    const resolved = renderNotice(
      {
        kind: 'resolved',
        alert: 'not_ready',
        resolved: { since: open.since, until: '2026-11-30T12:31:00.000Z', summary: open.summary },
      },
      instance,
      now,
    );
    expect(resolved.subject).toBe('[covibes.example.org] Resolved: The instance is not ready');
    expect(resolved.text).toContain(
      'From 2026-11-30 12:05 UTC to 2026-11-30 12:31 UTC (26 minutes).',
    );
  });

  it('writes the budget warning with its amounts', () => {
    const mail = renderNotice(
      {
        kind: 'budget',
        warning: { month: '2026-11', committedUsd: '16.200000', limitUsd: '20.000000' },
      },
      instance,
      now,
    );
    expect(mail.subject).toBe(
      '[covibes.example.org] Warning: 80 % of the AI budget for 2026-11 is committed',
    );
    expect(mail.text).toContain('16.20 of 20.00 USD');
    expect(mail.text).toContain('"The AI budget is nearly used up"');
  });

  it('groups the errors by where they come from', () => {
    const mail = renderNotice(
      {
        kind: 'errors',
        since: '2026-11-30T12:00:00.000Z',
        dropped: 2,
        items: [
          { key: 'job:a', kind: 'job', title: 'notification_mail: invalid payload', count: 1 },
          {
            key: 'server:1',
            kind: 'server',
            title: "TypeError: Cannot read properties of undefined (reading 'id') (POST /api/x)",
            count: 3,
            hour: '2026-11-30T12:00:00.000Z',
          },
          { key: 'run:a', kind: 'run', title: 'AI access is temporarily unavailable', count: 7 },
        ],
      },
      instance,
      now,
    );
    expect(mail.subject).toBe('[covibes.example.org] Errors: 5 kinds since 2026-11-30 12:00 UTC');
    expect(mail.text).toContain(
      [
        'Server errors:',
        "- TypeError: Cannot read properties of undefined (reading 'id') (POST /api/x): 3 times in the hour from 2026-11-30 12:00 UTC",
        '',
        'Jobs that failed for good:',
        '- notification_mail: invalid payload: 1 time',
        '',
        'AI runs that failed for good:',
        '- AI access is temporarily unavailable: 7 times',
        '',
        '2 more kinds did not fit into this mail.',
      ].join('\n'),
    );
  });

  it('sends a recognizable test mail', () => {
    expect(testMail(instance, now)).toEqual({
      subject: '[covibes.example.org] Test: alerts reach you',
      text: [
        'This is a test alert of the Covibes monitor.',
        '',
        'Sent: 2026-11-30 12:30 UTC',
        'Instance: https://covibes.example.org',
      ].join('\n'),
    });
  });
});

describe('heartbeat (spec 35b)', () => {
  it('reports why a heartbeat failed', async () => {
    expect(
      await callHeartbeat('https://hc.example/ping', () => Promise.resolve(new Response('ok'))),
    ).toBe(undefined);
    expect(
      await callHeartbeat('https://hc.example/ping', () =>
        Promise.resolve(new Response('gone', { status: 404 })),
      ),
    ).toBe('the heartbeat URL answered HTTP 404');
    expect(
      await callHeartbeat('https://hc.example/ping', () => Promise.reject(new Error('dns'))),
    ).toBe('the heartbeat URL could not be reached');
  });
});
