// 0.1.34: at its plan's usage limit Codex does not stop when the ChatGPT account holds credits: it goes on and spends
// them. `ch` spends them only after a yes. Without one a Codex step ends before it starts, or is stopped as soon as the
// limit is reported while it runs, as at any other usage limit.
import { codexUsageReset } from './types.ts';

/** One command's answer about paid credits, shared by every Codex step it runs. */
export interface PaidCredits {
  /** The participant said yes, for this command only. */
  allowed: boolean;
  /**
   * A step was held at the plan's limit; `resetsAt` is when Codex says the plan can be used again. `unread`: Codex
   * could not say how much of the plan is left, so the step was held in case nothing is.
   */
  hold(resetsAt: string | null, unread?: boolean): void;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/**
 * Whether a further request of one session would be paid with credits, from Codex's own reports: the reply to
 * `account/rateLimits/read` before the turn, and each `account/rateLimits/updated` during it.
 */
export class CodexCredits {
  /** Whether the account has credits; null until a report says. An update may leave it out. */
  private credits: boolean | null = null;
  private readonly modelId: string;
  constructor(modelId: string) {
    this.modelId = modelId;
  }
  /** The limits this session's model counts against: the plan's own (`codex`), or one named for the model. */
  private applies(limits: Record<string, unknown>) {
    return (
      limits.limitId === undefined ||
      limits.limitId === null ||
      limits.limitId === 'codex' ||
      limits.normalModelSlug === this.modelId
    );
  }
  /** Notes one report; true when it shows a used-up window of this model's. */
  private usedUp(limits: Record<string, unknown>): boolean {
    if (!this.applies(limits)) return false;
    const { hasCredits, unlimited } = record(limits.credits);
    if (typeof hasCredits === 'boolean') this.credits = hasCredits || unlimited === true;
    return [limits.primary, limits.secondary].some((window) => {
      const { usedPercent } = record(window);
      return typeof usedPercent === 'number' && usedPercent >= 100;
    });
  }
  /** An account that never said whether it has credits is taken to have them: being wrong costs one step, not money. */
  private paid(usedUp: boolean, limits: unknown): { resetsAt: string | null } | null {
    return usedUp && this.credits !== false ? { resetsAt: codexUsageReset({ rateLimits: limits }) } : null;
  }
  /**
   * The reply to `account/rateLimits/read`, or null from a Codex without it. Its own word on included usage outranks the
   * percentages. A reply that states no window of this model's leaves unsaid what is left of the plan (`unread`).
   */
  before(reply: unknown): { resetsAt: string | null; unread?: true } | null {
    if (reply === null) return null;
    const { rateLimits, rateLimitsByLimitId, ordinaryUsageAllowed } = record(reply);
    const reports = [record(rateLimits), ...Object.values(record(rateLimitsByLimitId)).map(record)];
    const full = reports.filter((limits) => this.usedUp(limits));
    if (ordinaryUsageAllowed === true) return null;
    const stated = reports.some(
      (limits) =>
        this.applies(limits) &&
        [limits.primary, limits.secondary].some((window) => typeof record(window).usedPercent === 'number')
    );
    if (!stated && ordinaryUsageAllowed !== false && this.credits !== false) return { resetsAt: null, unread: true };
    return this.paid(ordinaryUsageAllowed === false || full.length > 0, full[0]);
  }
  /** The parameters of `account/rateLimits/updated`. */
  during(params: unknown): { resetsAt: string | null } | null {
    const limits = record(record(params).rateLimits);
    return this.paid(this.usedUp(limits), limits);
  }
}
