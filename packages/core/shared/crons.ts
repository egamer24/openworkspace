/**
 * Core's hourly Cron Trigger: identity sync, cleanups, backups, and every
 * module's `scheduled`. Off the hour, away from everyone else's jobs.
 */
export const CORE_CRON = "17 * * * *";

/**
 * Whether `cron` is a Cron Trigger's five fields, single-spaced. The
 * Worker gets back exactly the string configured (`controller.cron`) and
 * dispatches by it, so it must be written one way only; Cloudflare checks
 * the fields themselves when it deploys.
 */
export function isCronSchedule(cron: string) {
  const fields = cron.split(" ");

  return (
    fields.length === 5 && fields.every((field) => /^[^\s]+$/u.test(field))
  );
}
