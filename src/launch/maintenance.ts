// go-v2.54 (#164): a scheduled maintenance window, in the contract's own words and the reader's own clock.
import { type MaintenanceWindow, maintenancePhase, maintenanceWords } from '@coldharvest/contracts/go-v2';
import { sanitizeTerminalText } from '../text.ts';
import { LaunchServiceError, serviceWords } from './service.ts';

/** An instant as the reader's local wall-clock time ("14:00"). */
export const clockTime = (iso: string) =>
  new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });

/** The window with its operator note made safe for the terminal (it is the service's text). */
const shown = (window: MaintenanceWindow): MaintenanceWindow => ({
  ...window,
  message: window.message === null ? null : sanitizeTerminalText(window.message, { maxLength: 300 }).trim() || null,
});

export const maintenanceCodes: ReadonlySet<string> = new Set(['MAINTENANCE_SCHEDULED', 'IN_MAINTENANCE']);

/**
 * The line for a refusal because of maintenance (null for any other error): the window's own words when the service
 * sent it, otherwise its message, otherwise this client's.
 */
export function maintenanceRefusal(error: unknown, now: number = Date.now()): string | null {
  if (!(error instanceof LaunchServiceError) || !maintenanceCodes.has(error.code)) return null;
  const window = error.maintenance && shown(error.maintenance);
  if (window)
    return error.code === 'IN_MAINTENANCE'
      ? maintenanceWords.active(window, clockTime)
      : maintenanceWords.notice(window, now, clockTime);
  return (
    serviceWords(error) ??
    (error.code === 'IN_MAINTENANCE'
      ? 'ColdHarvest is down for maintenance. Try again later.'
      : 'Maintenance is scheduled soon, so new runs are paused until it is over. Try again later.')
  );
}

/** The line for work already under way when a window is announced; null once the window is not ahead or current. */
export function maintenanceUnderWay(window: MaintenanceWindow, now: number = Date.now()): string | null {
  const phase = maintenancePhase(window, now);
  if (phase === 'none') return null;
  const safe = shown(window);
  return phase === 'active'
    ? maintenanceWords.active(safe, clockTime)
    : maintenanceWords.underWay(safe, now, clockTime);
}
