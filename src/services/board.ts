import { GrammyError, type Api } from 'grammy';
import { findDepartment, TEAM_ROUTE, type RoutingConfig } from '../config';
import { caseKindLabel, team } from '../copy';
import { addDays, berlinDate, daysBetween, readableDateTime, systemClock, type Clock } from '../domain/dates';
import type { CaseRecord } from '../domain/types';
import { KeyedLock } from '../keyedLock';
import { logError, type Logger } from '../logger';
import type { CaseStore } from '../store/types';
import { inTeam, TELEGRAM_MAX_TEXT, visibleLength, type MessagePlace } from '../text';
import type { Settings } from './settings';

/** At most this many case lines on the board, then "and N more". */
export const BOARD_MAX_LINES = 30;
/** At most this many closed cases on the board, then "+N more closed in the last 30 days". */
export const BOARD_MAX_CLOSED_LINES = 10;
/** Closed cases stay on the board while their close date is fewer than this many days ago. */
export const BOARD_CLOSED_DAYS = 30;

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
 * (reference, type, department, status, age in days, author), the team
 * cases closed in the last 30 days (newest close date first), the all-time
 * totals of closed team cases, and when it was last updated. The author is
 * the submitter's display name for a named case and "anonymous" otherwise,
 * as on the team card. It never lists a confidential case.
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

  /** The cases among `records` whose card is in the team topic, in the same order. */
  /**
   * The live team card message of each case among `records`, looked up in
   * one query. A case without one (held by a nap, or pending) is left out of
   * the board.
   */
  private async liveCards(records: CaseRecord[]): Promise<Map<string, MessagePlace>> {
    const places = new Map<string, MessagePlace>();
    for (const c of await this.store.listTeamCards(records.map((r) => r.id))) {
      if (c.chatId !== this.routing.team.chatId || c.messageId === null || c.deliveryPending) continue;
      places.set(c.caseId, { chatId: c.chatId, threadId: c.threadId, messageId: c.messageId });
    }
    return places;
  }

  private department(record: CaseRecord): string {
    const dept = record.department ? findDepartment(this.routing, record.department) : undefined;
    return dept?.label ?? record.department ?? '';
  }

  private author(record: CaseRecord): string {
    return team.boardAuthor(record.anonymous || !record.submitter ? null : record.submitter.displayName);
  }

  /**
   * The board text without its update line. The open list is cut ("and N
   * more") until the whole message, update line included, fits Telegram's limit.
   */
  private async body(): Promise<string> {
    const today = berlinDate(this.clock());
    const since = addDays(today, -(BOARD_CLOSED_DAYS - 1));
    const openCases = await this.store.listOpenCases(TEAM_ROUTE);
    const closedCases = await this.store.listClosedSince(TEAM_ROUTE, since);
    const cards = await this.liveCards([...openCases, ...closedCases]);
    const open = openCases.filter((r) => cards.has(r.id));
    const closed = closedCases.filter((r) => cards.has(r.id));
    const totals = await this.store.countClosed(TEAM_ROUTE);
    // Each reference links to its card message in the topic.
    const ref = (record: CaseRecord) => inTeam(cards.get(record.id) ?? null);

    const openLines = open.map((record) =>
      team.boardOpenLine(
        record.reference,
        caseKindLabel(record.type, record.sentiment),
        this.department(record),
        record.status,
        team.age(daysBetween(record.submittedOn, today)),
        this.author(record),
        ref(record),
      ),
    );
    const closedLines = closed
      .slice(0, BOARD_MAX_CLOSED_LINES)
      .map((record) =>
        team.boardClosedLine(
          record.reference,
          caseKindLabel(record.type, record.sentiment),
          this.department(record),
          record.status,
          this.author(record),
          ref(record),
        ),
      );
    if (closed.length > BOARD_MAX_CLOSED_LINES) closedLines.push(team.boardMoreClosed(closed.length - BOARD_MAX_CLOSED_LINES));
    const rest = [
      '',
      team.boardClosedTitle,
      ...(closedLines.length > 0 ? closedLines : [team.boardNoClosed]),
      '',
      team.boardTotals(totals.IMPLEMENTED, totals.DECLINED, totals.WITHDRAWN),
    ];

    // Room for the blank line and the update line that follow the body.
    const room = TELEGRAM_MAX_TEXT - visibleLength(`\n\n${team.boardUpdated(readableDateTime(this.clock()))}`);
    const compose = (shown: number) => {
      const lines = openLines.slice(0, shown);
      if (openLines.length > shown) lines.push(team.more(openLines.length - shown));
      return [team.boardTitle(open.length), ...(lines.length > 0 ? lines : [team.noCases]), ...rest].join('\n');
    };
    let shown = Math.min(openLines.length, BOARD_MAX_LINES);
    let text = compose(shown);
    while (shown > 0 && visibleLength(text) > room) {
      shown -= 1;
      text = compose(shown);
    }
    return text;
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
   * With `existingOnly` (the hourly refresh, for the closed window and the
   * ages) only a stored board is edited: nothing is posted or pinned.
   * Never throws; failures are logged by name and code and left to the
   * hourly batch.
   */
  update(options: { force?: boolean; existingOnly?: boolean } = {}): Promise<BoardOutcome> {
    return this.lock.run('board', async () => {
      try {
        const stored = await this.settings.board();
        const here = stored && stored.chatId === this.routing.team.chatId ? stored : null;
        if (options.existingOnly && !here) return 'current';
        if (await this.settings.isPaused(this.routing.team.chatId)) {
          // A refresh owes nothing: the next batch after /wakeup repeats it.
          if (!options.existingOnly) this.pending = true;
          return 'held';
        }
        const body = await this.body();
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
        // The stored board is gone: the next change to a team case posts a new one.
        if (options.existingOnly) return 'current';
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
