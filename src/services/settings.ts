import type { CaseStore } from '../store/types';

/** Before switches were kept per chat, these keys held the team chat's switches. */
const LEGACY_TEAM_PAUSED = 'team_paused';
const LEGACY_TEAM_QUIET = 'team_quiet';
/** The team chat's board; the board of any other group is kept as `board:<chat id>`. */
const TEAM_BOARD = 'team_board';

const pausedKey = (chatId: number) => `paused:${chatId}`;
const quietKey = (chatId: number) => `quiet:${chatId}`;

/** Where the open-cases board lives: its chat and message. */
export interface BoardMessage {
  chatId: number;
  messageId: number;
}

/**
 * The per-chat switches (nap and silent mode) and the open-cases boards'
 * messages. Each switch is kept per chat: the team chat is one chat, the
 * confidential group another, and each reviewer's private chat with the bot
 * is its own. Each group has its own board. Stored in the
 * bot_settings table, so they survive a restart; read once per process and
 * then served from memory, since this process is the only writer.
 *
 * The team chat's switches were once stored under `team_paused` and
 * `team_quiet`. Those rows are read as the team chat's value for as long as
 * the per-chat key has never been written, so the state carries over.
 */
export class Settings {
  private readonly cache = new Map<string, string | null>();

  constructor(
    private readonly store: CaseStore,
    private readonly teamChatId: number,
  ) {}

  private async read(key: string): Promise<string | null> {
    if (!this.cache.has(key)) this.cache.set(key, await this.store.getSetting(key));
    return this.cache.get(key) ?? null;
  }

  private async write(key: string, value: string): Promise<void> {
    await this.store.setSetting(key, value);
    this.cache.set(key, value);
  }

  /** A switch of one chat; the team chat falls back to its legacy key. */
  private async flag(key: string, chatId: number, legacyTeamKey: string): Promise<boolean> {
    const value = await this.read(key);
    if (value !== null) return value === 'true';
    if (chatId !== this.teamChatId) return false;
    return (await this.read(legacyTeamKey)) === 'true';
  }

  /** While a chat naps, new cards and notices to that chat are held. */
  isPaused(chatId: number): Promise<boolean> {
    return this.flag(pausedKey(chatId), chatId, LEGACY_TEAM_PAUSED);
  }

  setPaused(chatId: number, paused: boolean): Promise<void> {
    return this.write(pausedKey(chatId), String(paused));
  }

  /** While a chat is quiet, every bot message to it is sent without a notification. */
  isQuiet(chatId: number): Promise<boolean> {
    return this.flag(quietKey(chatId), chatId, LEGACY_TEAM_QUIET);
  }

  setQuiet(chatId: number, quiet: boolean): Promise<void> {
    return this.write(quietKey(chatId), String(quiet));
  }

  private boardKey(chatId: number): string {
    return chatId === this.teamChatId ? TEAM_BOARD : `board:${chatId}`;
  }

  /**
   * The board message of a group (the team chat when omitted), or null when
   * none was posted (or the value is unreadable).
   */
  async board(chatId: number = this.teamChatId): Promise<BoardMessage | null> {
    const match = /^(-?\d+):(\d+)$/.exec((await this.read(this.boardKey(chatId))) ?? '');
    return match ? { chatId: Number(match[1]), messageId: Number(match[2]) } : null;
  }

  setBoard(board: BoardMessage): Promise<void> {
    return this.write(this.boardKey(board.chatId), `${board.chatId}:${board.messageId}`);
  }
}
