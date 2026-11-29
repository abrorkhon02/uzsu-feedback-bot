import { GrammyError, type Api } from 'grammy';
import { findDepartment, SENSITIVE_ROUTE, TEAM_ROUTE, workGroupFor, type RoutingConfig, type WorkGroup } from '../config';
import { caseKindLabel, team } from '../copy';
import { addDays, berlinDate, daysBetween, readableDateTime, systemClock, type Clock } from '../domain/dates';
import type { CardKind, CaseRecord } from '../domain/types';
import { KeyedLock } from '../keyedLock';
import { logError, type Logger } from '../logger';
import type { CaseStore } from '../store/types';
import { inGroup, TELEGRAM_MAX_TEXT, visibleLength, type MessagePlace } from '../text';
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

/** The group card kind of each route that has a group topic. */
const CARD_KIND: Record<WorkGroup['routeKey'], CardKind> = {
  [TEAM_ROUTE]: 'TEAM_CARD',
  [SENSITIVE_ROUTE]: 'SENSITIVE_CARD',
};

/**
 * The open-cases board of one group topic: one bot message, pinned
 * silently, listing the open cases of the group's route whose card is in
 * the topic, one line each (reference, type, department when the case has
 * one, status, age in days, author), the cases closed in the last 30 days
 * (newest close date first), the totals of closed cases of the route, and
 * when it was last updated. The author is the submitter's display name for
 * a named case and "anonymous" otherwise, as on the card. The team topic's
 * board never lists a confidential case; the confidential group's board
 * lists confidential cases only.
 *
 * The same message is edited whenever a case of the route is released or
 * changes; a new board is posted only when none is stored or the stored one
 * is gone. The message is kept in bot_settings. While the group naps,
 * updates wait and are applied on /wakeup there, like the card edits. In
 * the confidential group they wait the same way while the group fails its
 * membership check (`allowed`). A failed edit is retried by the hourly
 * batch.
 */
export class Board {
  private readonly lock = new KeyedLock();
  /** An update is owed: held while napping, or refused by Telegram. */
  private pending = false;
  /** The case lines last shown, so an unchanged list is not edited again. */
  private shown: string | null = null;

  constructor(
    private readonly api: Api,
    /** The route whose group topic holds this board: the team topic, or the confidential group. */
    readonly routeKey: WorkGroup['routeKey'],
    private readonly routing: RoutingConfig,
    private readonly store: CaseStore,
    private readonly settings: Settings,
    private readonly logger: Logger,
    private readonly clock: Clock = systemClock,
    /** Whether the bot may post in the group now (the confidential group's membership check). */
    private readonly allowed: () => Promise<boolean> = () => Promise.resolve(true),
  ) {}

  /** Whether an update is owed (held while napping, or refused). */
  get isPending(): boolean {
    return this.pending;
  }

  /** The group topic under the current config; undefined when the route has none configured. */
  private get group(): WorkGroup | undefined {
    return workGroupFor(this.routing, this.routeKey);
  }

  /** The board's chat under the current config, or null when the route has no group topic. */
  get chatId(): number | null {
    return this.group?.chatId ?? null;
  }

  /**
   * The live card message in this group of each case among `records`,
   * looked up in one query. A case without one (held by a nap, pending, or
   * a confidential case delivered by private message only) is left out of
   * the board.
   */
  private async liveCards(group: WorkGroup, records: CaseRecord[]): Promise<Map<string, MessagePlace>> {
    const places = new Map<string, MessagePlace>();
    for (const c of await this.store.listGroupCards(CARD_KIND[group.routeKey], records.map((r) => r.id))) {
      if (c.chatId !== group.chatId || c.messageId === null || c.deliveryPending) continue;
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
  private async body(group: WorkGroup): Promise<string> {
    const today = berlinDate(this.clock());
    const since = addDays(today, -(BOARD_CLOSED_DAYS - 1));
    const openCases = await this.store.listOpenCases(group.routeKey);
    const closedCases = await this.store.listClosedSince(group.routeKey, since);
    const cards = await this.liveCards(group, [...openCases, ...closedCases]);
    const open = openCases.filter((r) => cards.has(r.id));
    const closed = closedCases.filter((r) => cards.has(r.id));
    const totals = await this.store.countClosed(group.routeKey);
    // Each reference links to its card message in this group's topic.
    const ref = (record: CaseRecord) => inGroup(group.chatId, cards.get(record.id) ?? null);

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
    const group = this.group;
    if (!group) return team.noCases;
    return `${await this.body(group)}\n\n${team.boardUpdated(readableDateTime(this.clock()))}`;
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
        const group = this.group;
        if (!group) return 'current';
        const stored = await this.settings.board(group.chatId);
        const here = stored && stored.chatId === group.chatId ? stored : null;
        if (options.existingOnly && !here) return 'current';
        if ((await this.settings.isPaused(group.chatId)) || !(await this.allowed())) {
          // A refresh owes nothing: the next batch after /wakeup (or once the
          // group passes its membership check again) repeats it.
          if (!options.existingOnly) this.pending = true;
          return 'held';
        }
        const body = await this.body(group);
        if (here && body === this.shown && !options.force) {
          this.pending = false;
          return 'current';
        }
        const text = `${body}\n\n${team.boardUpdated(readableDateTime(this.clock()))}`;
        if (here && (await this.edit(group.chatId, here.messageId, text))) {
          this.shown = body;
          this.pending = false;
          return 'updated';
        }
        // The stored board is gone: the next change to a team case posts a new one.
        if (options.existingOnly) return 'current';
        await this.post(group, text);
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
  private async edit(chatId: number, messageId: number, text: string): Promise<boolean> {
    try {
      await this.api.editMessageText(chatId, messageId, text);
      return true;
    } catch (error) {
      if (isNotModified(error)) return true;
      if (isGone(error)) return false;
      throw error;
    }
  }

  /** Posts a new board, stores it, and pins it silently (a refused pin is logged). */
  private async post(group: WorkGroup, text: string): Promise<void> {
    const sent = await this.api.sendMessage(group.chatId, text, {
      message_thread_id: group.topicId,
      disable_notification: true,
    });
    await this.settings.setBoard({ chatId: group.chatId, messageId: sent.message_id });
    await this.pin();
  }

  /**
   * Pins the stored board silently. Returns false when Telegram refuses,
   * most often because the bot lacks the "Pin messages" right.
   */
  async pin(): Promise<boolean> {
    const chatId = this.chatId;
    if (chatId === null) return false;
    const stored = await this.settings.board(chatId);
    if (!stored || stored.chatId !== chatId) return false;
    try {
      await this.api.pinChatMessage(stored.chatId, stored.messageId, { disable_notification: true });
      return true;
    } catch (error) {
      logError(this.logger, error, 'board_pin_failed');
      return false;
    }
  }
}
