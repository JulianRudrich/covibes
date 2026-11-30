import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { z } from 'zod';

// What the monitor (spec 35b) keeps between rounds and restarts, so an update of the deployment
// neither sends an alert twice nor loses an event.

export const ALERT_KEYS = [
  'not_ready',
  'ai_failing',
  'jobs_waiting',
  'backups_unhealthy',
  'disk_low',
] as const;
export type AlertKey = (typeof ALERT_KEYS)[number];

const severitySchema = z.enum(['warning', 'critical']);
export type Severity = z.infer<typeof severitySchema>;

const openAlertSchema = z.object({
  /** When the condition started to hold. */
  since: z.iso.datetime(),
  severity: severitySchema,
  summary: z.string(),
  details: z.array(z.string()),
  /** The last opening or worsening that reached the operator. */
  notified: z.object({ at: z.iso.datetime(), severity: severitySchema }).optional(),
  remindedAt: z.iso.datetime().optional(),
});
export type OpenAlert = z.infer<typeof openAlertSchema>;

const alertStateSchema = z.object({
  /** Rounds in a row in which the condition held, and passed. */
  failing: z.number().int().nonnegative(),
  passing: z.number().int().nonnegative(),
  firstFailingAt: z.iso.datetime().optional(),
  open: openAlertSchema.optional(),
  /** A resolution that has yet to reach the operator. */
  resolved: z
    .object({ since: z.iso.datetime(), until: z.iso.datetime(), summary: z.string() })
    .optional(),
});
export type AlertState = z.infer<typeof alertStateSchema>;

const budgetWarningSchema = z.object({
  month: z.string(),
  committedUsd: z.string(),
  limitUsd: z.string(),
});
export type BudgetWarning = z.infer<typeof budgetWarningSchema>;

const errorItemSchema = z.object({
  /** Server errors are one item per kind and hour, jobs and runs one per task or reason. */
  key: z.string(),
  kind: z.enum(['server', 'job', 'run']),
  title: z.string(),
  count: z.number().int().positive(),
  /** Server errors: the hour the count belongs to. */
  hour: z.iso.datetime().optional(),
});
export type ErrorItem = z.infer<typeof errorItemSchema>;

const monitorStateSchema = z.object({
  version: z.literal(1),
  /** When the last round ended. */
  roundAt: z.iso.datetime().optional(),
  alerts: z.partialRecord(z.enum(ALERT_KEYS), alertStateSchema),
  /** Events were read up to this moment. */
  cursor: z.iso.datetime().optional(),
  budget: z.array(budgetWarningSchema),
  errors: z.object({
    items: z.array(errorItemSchema),
    /** Errors that did not fit into the mail. */
    dropped: z.number().int().nonnegative(),
    since: z.iso.datetime().optional(),
    sentAt: z.iso.datetime().optional(),
  }),
  /** Set while alert mails cannot be delivered. */
  delivery: z.object({
    failingSince: z.iso.datetime().optional(),
    reason: z.string().optional(),
  }),
});
export type MonitorState = z.infer<typeof monitorStateSchema>;

export function emptyState(): MonitorState {
  return { version: 1, alerts: {}, budget: [], errors: { items: [], dropped: 0 }, delivery: {} };
}

const FILE_NAME = 'state.json';

/** A missing file is a first start; an unreadable one starts over rather than stopping. */
export async function loadState(dir: string): Promise<MonitorState> {
  let text: string;
  try {
    text = await readFile(join(dir, FILE_NAME), 'utf8');
  } catch {
    return emptyState();
  }
  try {
    return monitorStateSchema.parse(JSON.parse(text));
  } catch {
    return emptyState();
  }
}

/** Written next to the file and renamed, so a crash never leaves half a state behind. */
export async function saveState(dir: string, state: MonitorState): Promise<void> {
  await mkdir(dir, { recursive: true });
  const temporary = join(dir, `.${FILE_NAME}.${randomUUID()}`);
  await writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, join(dir, FILE_NAME));
}
