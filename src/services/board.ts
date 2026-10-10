import { GrammyError, type Api } from 'grammy';
import { findDepartment, TEAM_ROUTE } from '../config';
import { caseKindLabel, team } from '../copy';
import { addDays, berlinDate, daysBetween, readableDateTime, systemClock } from '../domain/dates';
import type { CaseRecord, Clock } from '../domain/domain.types';
import { KeyedLock } from '../keyedLock';
import { logError } from '../logger';
import type { CaseStore } from '../store/store.types';
import { TELEGRAM_MAX_TEXT, visibleLength } from '../text';
import type { Settings } from './settings';
import type { BoardOutcome, BoardUpdateOptions } from './board.types';
import type { RoutingConfig } from '../config.types';
import type { Logger } from '../logger.types';

const BOARD_MAX_LINES = 30;
const BOARD_MAX_CLOSED_LINES = 10;
const BOARD_CLOSED_DAYS = 30;

function isNotModified(error: unknown): boolean {
  return error instanceof GrammyError && /not modified/i.test(error.description);
}

function isGone(error: unknown): boolean {
  return (
    error instanceof GrammyError &&
    error.error_code === 400 &&
    /message to edit not found|message can't be edited/i.test(error.description)
  );
}

// Lists team-route cases only: a confidential case never appears on the board.
export class Board {
  private readonly lock = new KeyedLock();
  private pending = false;
  private shown: string | null = null;

  public constructor(
    private readonly api: Api,
    private readonly routing: RoutingConfig,
    private readonly store: CaseStore,
    private readonly settings: Settings,
    private readonly logger: Logger,
    private readonly clock: Clock = systemClock,
  ) {}

  public get isPending(): boolean {
    return this.pending;
  }

  public async text(): Promise<string> {
    return `${await this.body()}\n\n${team.boardUpdated(readableDateTime(this.clock()))}`;
  }

  public update(options: BoardUpdateOptions = {}): Promise<BoardOutcome> {
    return this.lock.run('board', async () => {
      try {
        const stored = await this.settings.board();
        const here = stored && stored.chatId === this.routing.team.chatId ? stored : null;
        if (options.existingOnly && !here) return 'current';
        if (await this.settings.isPaused(this.routing.team.chatId)) {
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

  public async pin(): Promise<boolean> {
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

  private async posted(records: CaseRecord[]): Promise<CaseRecord[]> {
    const posted: CaseRecord[] = [];
    for (const record of records) {
      const cards = await this.store.listCards(record.id);
      if (cards.some((c) => c.kind === 'TEAM_CARD' && c.messageId !== null && !c.deliveryPending)) posted.push(record);
    }
    return posted;
  }

  private department(record: CaseRecord): string {
    const dept = record.department ? findDepartment(this.routing, record.department) : undefined;
    return dept?.label ?? record.department ?? '';
  }

  private author(record: CaseRecord): string {
    return team.boardAuthor(record.anonymous || !record.submitter ? null : record.submitter.displayName);
  }

  private async body(): Promise<string> {
    const today = berlinDate(this.clock());
    const open = await this.posted(await this.store.listOpenCases(TEAM_ROUTE));
    const since = addDays(today, -(BOARD_CLOSED_DAYS - 1));
    const closed = await this.posted(await this.store.listClosedSince(TEAM_ROUTE, since));
    const totals = await this.store.countClosed(TEAM_ROUTE);

    const openLines = open.map((record) =>
      team.boardOpenLine(
        record.reference,
        caseKindLabel(record.type, record.sentiment),
        this.department(record),
        record.status,
        team.age(daysBetween(record.submittedOn, today)),
        this.author(record),
      ),
    );
    const closedLines = closed
      .slice(0, BOARD_MAX_CLOSED_LINES)
      .map((record) =>
        team.boardClosedLine(record.reference, caseKindLabel(record.type, record.sentiment), this.department(record), record.status, this.author(record)),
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

  private async post(text: string): Promise<void> {
    const sent = await this.api.sendMessage(this.routing.team.chatId, text, {
      message_thread_id: this.routing.team.topicId,
      disable_notification: true,
    });
    await this.settings.setBoard({ chatId: this.routing.team.chatId, messageId: sent.message_id });
    await this.pin();
  }
}
