import type { Api } from 'grammy';
import { findDepartment, SENSITIVE_ROUTE, TEAM_ROUTE, workGroupFor } from '../config';
import { addDays, berlinDate, daysBetween, readableDateTime, systemClock } from '../domain/dates';
import type { CardKind, CaseRecord, Clock, MessagePlace } from '../domain/domain.types';
import { KeyedLock } from '../keyedLock';
import { logError } from '../logger';
import type { CaseStore } from '../store/store.types';
import { inGroup, TELEGRAM_MAX_TEXT, visibleLength } from '../text';
import type { Settings } from './settings';
import { isMessageGone, isNotModified } from './telegramErrors';
import type { BoardOutcome, BoardUpdateOptions } from './board.types';
import type { RoutingConfig, WorkGroup } from '../config.types';
import type { Logger } from '../logger.types';
import { caseKindLabel } from '../copy/common';
import { team } from '../copy/team';

const BOARD_MAX_LINES = 30;
const BOARD_MAX_CLOSED_LINES = 10;
const BOARD_CLOSED_DAYS = 30;

const CARD_KIND: Record<WorkGroup['routeKey'], CardKind> = {
  [TEAM_ROUTE]: 'TEAM_CARD',
  [SENSITIVE_ROUTE]: 'SENSITIVE_CARD',
};

/**
 * The open-cases board of one group topic. The team topic's board never
 * lists a confidential case; the confidential group's board lists
 * confidential cases only. In the confidential group updates wait while the
 * group fails its membership check (`allowed`), as they do during a nap.
 */
export class Board {
  private readonly lock = new KeyedLock();
  private pending = false;
  private shown: string | null = null;

  public constructor(
    private readonly api: Api,
    public readonly routeKey: WorkGroup['routeKey'],
    private readonly routing: RoutingConfig,
    private readonly store: CaseStore,
    private readonly settings: Settings,
    private readonly logger: Logger,
    private readonly clock: Clock = systemClock,
    private readonly allowed: () => Promise<boolean> = () => Promise.resolve(true),
  ) {}

  public get isPending(): boolean {
    return this.pending;
  }

  /** The board's chat under the current config, or null when the route has no group topic. */
  public get chatId(): number | null {
    return this.group?.chatId ?? null;
  }

  public async text(): Promise<string> {
    const group = this.group;
    if (!group) return team.noCases;
    return `${await this.body(group)}\n\n${team.boardUpdated(readableDateTime(this.clock()))}`;
  }

  public update(options: BoardUpdateOptions = {}): Promise<BoardOutcome> {
    return this.lock.run('board', async () => {
      try {
        const group = this.group;
        if (!group) return 'current';
        const stored = await this.settings.board(group.chatId);
        const here = stored && stored.chatId === group.chatId ? stored : null;
        if (options.existingOnly && !here) return 'current';
        if ((await this.settings.isPaused(group.chatId)) || !(await this.allowed())) {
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

  public async pin(): Promise<boolean> {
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

  private get group(): WorkGroup | undefined {
    return workGroupFor(this.routing, this.routeKey);
  }

  /**
   * The live card message in this group of each case among `records`, in
   * one query. A case without one (held by a nap, pending, or a confidential
   * case delivered by private message only) is left out of the board.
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

  private async body(group: WorkGroup): Promise<string> {
    const today = berlinDate(this.clock());
    const since = addDays(today, -(BOARD_CLOSED_DAYS - 1));
    const openCases = await this.store.listOpenCases(group.routeKey);
    const closedCases = await this.store.listClosedSince(group.routeKey, since);
    const cards = await this.liveCards(group, [...openCases, ...closedCases]);
    const open = openCases.filter((r) => cards.has(r.id));
    const closed = closedCases.filter((r) => cards.has(r.id));
    const totals = await this.store.countClosed(group.routeKey);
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

  private async edit(chatId: number, messageId: number, text: string): Promise<boolean> {
    try {
      await this.api.editMessageText(chatId, messageId, text);
      return true;
    } catch (error) {
      if (isNotModified(error)) return true;
      if (isMessageGone(error)) return false;
      throw error;
    }
  }

  private async post(group: WorkGroup, text: string): Promise<void> {
    const sent = await this.api.sendMessage(group.chatId, text, {
      message_thread_id: group.topicId,
      disable_notification: true,
    });
    await this.settings.setBoard({ chatId: group.chatId, messageId: sent.message_id });
    await this.pin();
  }
}
