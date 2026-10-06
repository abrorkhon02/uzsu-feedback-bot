import type { CaseStore } from '../store/types';

const PAUSED = 'team_paused';
const QUIET = 'team_quiet';
const BOARD = 'team_board';

/** Where the open-cases board lives: its chat and message. */
export interface BoardMessage {
  chatId: number;
  messageId: number;
}

/**
 * Bot-wide settings that managers change, and the open-cases board's
 * message. Stored in the bot_settings table, so they survive a restart;
 * read once per process and then served from memory, since this process is
 * the only writer.
 */
export class Settings {
  private readonly cache = new Map<string, string | null>();

  constructor(private readonly store: CaseStore) {}

  private async read(key: string): Promise<string | null> {
    if (!this.cache.has(key)) this.cache.set(key, await this.store.getSetting(key));
    return this.cache.get(key) ?? null;
  }

  private async write(key: string, value: string): Promise<void> {
    await this.store.setSetting(key, value);
    this.cache.set(key, value);
  }

  /** While paused, new team cards and team notices are held. */
  async isPaused(): Promise<boolean> {
    return (await this.read(PAUSED)) === 'true';
  }

  setPaused(paused: boolean): Promise<void> {
    return this.write(PAUSED, String(paused));
  }

  /** While quiet, every bot message in the team chat is sent without a notification. */
  async isQuiet(): Promise<boolean> {
    return (await this.read(QUIET)) === 'true';
  }

  setQuiet(quiet: boolean): Promise<void> {
    return this.write(QUIET, String(quiet));
  }

  /** The board message, or null when none was posted (or the value is unreadable). */
  async board(): Promise<BoardMessage | null> {
    const match = /^(-?\d+):(\d+)$/.exec((await this.read(BOARD)) ?? '');
    return match ? { chatId: Number(match[1]), messageId: Number(match[2]) } : null;
  }

  setBoard(board: BoardMessage): Promise<void> {
    return this.write(BOARD, `${board.chatId}:${board.messageId}`);
  }
}
