import { defineEnv } from '@covibes/shared';
import { z } from 'zod';

/** Environment of the monitor (spec 35b); deploy/compose.yaml sets it. */
export const monitorEnvSchema = z
  .object({
    /** The instance's address; its host names the instance in every alert. */
    APP_URL: z.url(),
    /** Role covibes_admin, used in read-only transactions only. */
    DATABASE_ADMIN_URL: z.url(),
    /** The app's readiness (spec 41), reached over the deployment's own network. */
    MONITOR_READY_URL: z.url({ protocol: /^https?$/ }).default('http://app:3000/ready'),
    /** Who receives the alerts: one address, or several separated by commas. */
    OPERATOR_EMAIL: z
      .string()
      .transform((value) =>
        value
          .split(',')
          .map((address) => address.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.email()).min(1).max(10))
      .optional(),
    /** The instance's SMTP access, the same as the login mails'. */
    SMTP_URL: z.url({ protocol: /^smtps?$/ }).optional(),
    MAIL_FROM: z.string().min(3).optional(),
    /** Called after every round in which all is well; an outside monitor waits for it. */
    MONITOR_HEARTBEAT_URL: z.url({ protocol: /^https?$/ }).optional(),
    /** Where the monitor keeps its state between rounds and restarts. */
    MONITOR_STATE_DIR: z.string().min(1).default('/var/lib/covibes-monitor'),
    /** Seconds between two rounds; the end-to-end test shortens it. */
    MONITOR_INTERVAL_SECONDS: z.coerce.number().int().min(5).max(3600).default(60),
  })
  .refine((env) => !env.SMTP_URL || Boolean(env.MAIL_FROM), {
    message: 'MAIL_FROM is required when SMTP_URL is set',
    path: ['MAIL_FROM'],
  });

export type MonitorEnv = z.output<typeof monitorEnvSchema>;

export function loadMonitorEnv(source: Record<string, unknown> = process.env): MonitorEnv {
  return defineEnv(monitorEnvSchema, source);
}
