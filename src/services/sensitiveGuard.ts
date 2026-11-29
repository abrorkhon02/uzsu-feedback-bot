import type { Api } from 'grammy';
import type { RoutingConfig } from '../config';
import { reviewer } from '../copy';
import { systemClock, type Clock } from '../domain/dates';
import { logError, type Logger } from '../logger';
import { checkGroupMembers } from './groupMembers';

/** A passing check is reused for at most this long. */
export const GUARD_CACHE_MS = 60 * 1000;
/** A failing check is reused for at most this long: enough for one delivery, short enough to notice a reviewer leaving. */
export const GUARD_FAILURE_CACHE_MS = 5 * 1000;

/** Thrown for a message to the confidential group while its membership check fails. */
export class SensitiveGroupBlockedError extends Error {
  override readonly name = 'SensitiveGroupBlockedError';
}

/** The Telegram calls the guard makes: two reads, and the warning to each reviewer. */
export type GuardApi = Pick<Api, 'getChatMemberCount' | 'getChatMember' | 'sendMessage'>;

/**
 * The membership guard of the confidential group. Before anything about a
 * confidential case is posted or edited there, the group must contain
 * exactly the configured `sensitiveReviewers` plus the bot:
 * getChatMemberCount equals the number of reviewers plus one, and
 * getChatMember finds each reviewer as member, administrator or creator.
 * Since the bot is itself a member, an equal count with every reviewer
 * present leaves room for nobody else.
 *
 * A pass is reused for at most GUARD_CACHE_MS, a failure for at most
 * GUARD_FAILURE_CACHE_MS. A failed or
 * erroring check starts a failure episode: each sensitive reviewer is
 * warned once by private message, and the episode ends with the next check
 * that passes. A failure is logged as `sensitive_group_guard_failed` with
 * counts only, never ids or names. Without a configured group the guard
 * never allows anything.
 */
export class SensitiveGroupGuard {
  private cached: { ok: boolean; at: number } | null = null;
  private running: Promise<boolean> | null = null;
  /** Inside a failure episode: the reviewers were warned already. */
  private failing = false;
  /** Reviewers the last check found outside the group. */
  private absent: ReadonlySet<number> = new Set();

  constructor(
    private readonly api: GuardApi,
    private readonly routing: RoutingConfig,
    private readonly logger: Logger,
    private readonly clock: Clock = systemClock,
  ) {}

  /** The confidential group's chat id, or null when none is configured. */
  get chatId(): number | null {
    return this.routing.sensitive?.chatId ?? null;
  }

  /**
   * Reviewers the last completed check found outside the group. They get
   * no confidential case by private message: leaving the group is how a
   * reviewer stops seeing cases. A check Telegram refused keeps the
   * previous answer.
   */
  absentReviewers(): ReadonlySet<number> {
    return this.absent;
  }

  /** Whether the bot may post or edit in the confidential group now. Never throws. */
  allows(): Promise<boolean> {
    if (!this.routing.sensitive) return Promise.resolve(false);
    const now = this.clock().getTime();
    // A failure is reused only briefly, so a reviewer who leaves a failing group is found within seconds.
    const lifetime = this.cached?.ok ? GUARD_CACHE_MS : GUARD_FAILURE_CACHE_MS;
    if (this.cached && now - this.cached.at < lifetime && now >= this.cached.at) {
      return Promise.resolve(this.cached.ok);
    }
    // Concurrent callers share one check.
    this.running ??= this.check().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async check(): Promise<boolean> {
    let ok = false;
    // A check Telegram refused keeps the reviewers last found outside the group.
    let absent = this.absent;
    try {
      const result = await checkGroupMembers(this.api, this.routing.sensitive!.chatId, this.routing.sensitiveReviewers);
      ok = result.ok;
      absent = new Set(result.absentReviewers);
      if (!ok) {
        const { members, expected, missingReviewers } = result;
        this.logger.warn({ event: 'sensitive_group_guard_failed', members, expected, missingReviewers }, 'sensitive_group_guard_failed');
      }
    } catch (error) {
      ok = false;
      logError(this.logger, error, 'sensitive_group_guard_failed');
    }
    this.cached = { ok, at: this.clock().getTime() };
    this.absent = absent;
    if (ok) {
      if (this.failing) this.logger.info({ event: 'sensitive_group_guard_recovered' }, 'sensitive_group_guard_recovered');
      this.failing = false;
    } else if (!this.failing) {
      this.failing = true;
      await this.warnReviewers();
    }
    return ok;
  }

  /** One private message to each sensitive reviewer; a refusal is logged by name and code. */
  private async warnReviewers(): Promise<void> {
    for (const id of this.routing.sensitiveReviewers) {
      try {
        await this.api.sendMessage(id, reviewer.groupGuardWarning, { disable_notification: true });
      } catch (error) {
        logError(this.logger, error, 'sensitive_group_warning_failed');
      }
    }
  }
}
