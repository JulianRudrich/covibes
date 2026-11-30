import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EnvValidationError } from '@covibes/shared';
import { afterAll, describe, expect, it } from 'vitest';

import { loadMonitorEnv } from '@server/monitoring/monitor-env';
import { emptyState, loadState, saveState, type MonitorState } from '@server/monitoring/state';

const dir = mkdtempSync(join(tmpdir(), 'covibes-monitor-state-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the monitor state (spec 35b)', () => {
  it('survives a restart and starts empty on the first start', async () => {
    expect(await loadState(join(dir, 'first'))).toEqual(emptyState());
    const state: MonitorState = {
      ...emptyState(),
      cursor: '2026-11-30T12:00:00.000Z',
      alerts: {
        not_ready: {
          failing: 3,
          passing: 0,
          open: {
            since: '2026-11-30T11:57:00.000Z',
            severity: 'critical',
            summary: 'The instance is not ready',
            details: ['worker'],
            notified: { at: '2026-11-30T12:00:00.000Z', severity: 'critical' },
          },
        },
      },
    };
    await saveState(join(dir, 'saved'), state);
    expect(await loadState(join(dir, 'saved'))).toEqual(state);
    expect(readFileSync(join(dir, 'saved', 'state.json'), 'utf8')).toContain('"cursor"');
  });

  it('starts over instead of stopping when the file cannot be read', async () => {
    await saveState(join(dir, 'broken'), emptyState());
    writeFileSync(join(dir, 'broken', 'state.json'), '{"version": 2}');
    expect(await loadState(join(dir, 'broken'))).toEqual(emptyState());
  });
});

describe('the monitor settings (spec 35b)', () => {
  const base = {
    APP_URL: 'https://covibes.example.org',
    DATABASE_ADMIN_URL: 'postgres://covibes_admin:secret@db:5432/covibes',
  };

  it('has defaults for the deployment and reads several recipients', () => {
    const env = loadMonitorEnv({
      ...base,
      OPERATOR_EMAIL: 'ops@example.org, oncall@example.org',
      MONITOR_HEARTBEAT_URL: '',
    });
    expect(env).toMatchObject({
      MONITOR_READY_URL: 'http://app:3000/ready',
      MONITOR_STATE_DIR: '/var/lib/covibes-monitor',
      MONITOR_INTERVAL_SECONDS: 60,
      OPERATOR_EMAIL: ['ops@example.org', 'oncall@example.org'],
    });
    expect(env.MONITOR_HEARTBEAT_URL).toBeUndefined();
  });

  it('refuses a wrong address, an SMTP access without sender and a too short interval', () => {
    expect(() => loadMonitorEnv({ ...base, OPERATOR_EMAIL: 'ops@example.org, nobody' })).toThrow(
      EnvValidationError,
    );
    expect(() => loadMonitorEnv({ ...base, SMTP_URL: 'smtp://mail.example.org:587' })).toThrow(
      /MAIL_FROM/,
    );
    expect(() => loadMonitorEnv({ ...base, MONITOR_INTERVAL_SECONDS: '1' })).toThrow(
      /MONITOR_INTERVAL_SECONDS/,
    );
  });
});
