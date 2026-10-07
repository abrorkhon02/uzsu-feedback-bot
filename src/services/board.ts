import { GrammyError, type Api } from 'grammy';
import { findDepartment, TEAM_ROUTE, type RoutingConfig } from '../config';
import { caseKindLabel, team } from '../copy';
import { berlinDate, daysBetween, readableDateTime, systemClock, type Clock } from '../domain/dates';
import type { CaseRecord } from '../domain/types';
import { KeyedLock } from '../keyedLock';
import { logError, type Logger } from '../logger';
import type { CaseStore } from '../store/types';
import type { Settings } from './settings';

/** At most this many case lines on the board, then "and N more". */
export const BOARD_MAX_LINES = 30;

/** What an update did: edited or posted the board, found it current, held it (napping), or failed. */
export type BoardOutcome = 'updated' | 'current' | 'held' | 'failed';

function isNotModified(error: unknown): boolean {
  return error instanceof GrammyError && /not modified/i.test(error.description);
}

/** The board message is gone (deleted by an admin) or can never be edited again. */
function isGone(error: unknown): boolean {
  return (
    error instanceof GrammyError &&
    error.error_code === 400 &&
    /message to edit not found|message can't be edited/i.test(error.description)
  );
}

/**
 * The open-cases board: one bot message in the team topic, pinned silently,
 * listing the open team cases whose card is in the topic, one line each
 * (reference, type, department, status, age in days), and when it was last
 * updated. It never names a submitter and never lists a confidential case.
 *
 * The same message is edited whenever a team case is released or changes;
 * a new board is posted only when none is stored or the stored one is gone.
 * The message is kept in bot_settings. While the team chat naps, updates
 * wait and are applied on /wakeup there, like the team card edits. A failed
 * edit is retried by the hourly batch.
 */
export class Board {
  private readonly lock = new KeyedLock();
  /** An update is owed: held while napping, or refused by Telegram. */
  private pending = false;
  /** The case lines last shown, so an unchanged list is not edited again. */
  private shown: string | null = null;

  constructor(
    private readonly api: Api,
    private readonly routing: RoutingConfig,
    private readonly store: CaseStore,
    private readonly settings: Settings,
    private readonly logger: Logger,
    private readonly clock: Clock = systemClock,
  ) {}

  /** Whether an update is owed (held while napping, or refused). */
  get isPending(): boolean {
    return this.pending;
  }

  /** Open team cases whose card is in the team topic, oldest first. */
  private async listed(): Promise<CaseRecord[]> {
    const open = await this.store.listOpenCases(TEAM_ROUTE);
    const posted: CaseRecord[] = [];
    for (const record of open) {
      const cards = await this.store.listCards(record.id);
      if (cards.some((c) => c.kind === 'TEAM_CARD' && c.messageId !== null && !c.deliveryPending)) posted.push(record);
    }
    return posted;
  }

  /** The board text without its update line. */
  private async body(): Promise<string> {
    const records = await this.listed();
    const today = berlinDate(this.clock());
    const lines = records.slice(0, BOARD_MAX_LINES).map((record) => {
      const dept = record.department ? findDepartment(this.routing, record.department) : undefined;
      return team.caseLine(
        record.reference,
        caseKindLabel(record.type, record.sentiment),
        dept?.label ?? record.department ?? '',
        record.status,
        team.age(daysBetween(record.submittedOn, today)),
      );
    });
    if (records.length > BOARD_MAX_LINES) lines.push(team.more(records.length - BOARD_MAX_LINES));
    return [team.boardTitle(records.length), ...(lines.length > 0 ? lines : [team.noCases])].join('\n');
  }

  /** The current list as a plain message, for when the board cannot be pinned. */
  async text(): Promise<string> {
    return `${await this.body()}\n\n${team.boardUpdated(readableDateTime(this.clock()))}`;
  }

  /**
   * Brings the board up to date: edits the stored message, or posts and
   * pins a new one when none is stored or the stored one is gone. With
   * `force`, an unchanged list is edited too (its update time moves).
   * While napping nothing is sent and the update is owed until /wakeup.
   * Never throws; failures are logged by name and code and left to the
   * hourly batch.
   */
  update(options: { force?: boolean } = {}): Promise<BoardOutcome> {
    return this.lock.run('board', async () => {
      try {
        if (await this.settings.isPaused(this.routing.team.chatId)) {
          this.pending = true;
          return 'held';
        }
        const body = await this.body();
        const stored = await this.settings.board();
        const here = stored && stored.chatId === this.routing.team.chatId ? stored : null;
        if (here && body === this.shown && !options.force) {
          this.pending = false;
          return 'current';
        }
        const text = `${body}\n\n${team.boardUpdated(readableDateTime(this.clock()))}`;
        if (here && (await this.edit(here.messageId, text))) {
          this.shown = body;
          this.pending = false;
          return 'updated';
        }
        await this.post(text);
        this.shown = body;
        this.pending = false;
        return 'updated';
      } catch (error) {
        logError(this.logger, error, 'board_update_failed');
        this.pending = true;
        return 'failed';
      }
    });
  }

  /** Edits the board. False when the message is gone; throws on any other refusal. */
  private async edit(messageId: number, text: string): Promise<boolean> {
    try {
      await this.api.editMessageText(this.routing.team.chatId, messageId, text);
      return true;
    } catch (error) {
      if (isNotModified(error)) return true;
      if (isGone(error)) return false;
      throw error;
    }
  }

  /** Posts a new board, stores it, and pins it silently (a refused pin is logged). */
  private async post(text: string): Promise<void> {
    const sent = await this.api.sendMessage(this.routing.team.chatId, text, {
      message_thread_id: this.routing.team.topicId,
      disable_notification: true,
    });
    await this.settings.setBoard({ chatId: this.routing.team.chatId, messageId: sent.message_id });
    await this.pin();
  }

  /**
   * Pins the stored board silently. Returns false when Telegram refuses,
   * most often because the bot lacks the "Pin messages" right.
   */
  async pin(): Promise<boolean> {
    const stored = await this.settings.board();
    if (!stored || stored.chatId !== this.routing.team.chatId) return false;
    try {
      await this.api.pinChatMessage(stored.chatId, stored.messageId, { disable_notification: true });
      return true;
    } catch (error) {
      logError(this.logger, error, 'board_pin_failed');
      return false;
    }
  }
}
