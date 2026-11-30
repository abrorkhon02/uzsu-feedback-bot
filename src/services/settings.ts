import type { CaseStore } from '../store/store.types';
import type { BoardMessage } from './settings.types';

const LEGACY_TEAM_PAUSED = 'team_paused';
const LEGACY_TEAM_QUIET = 'team_quiet';
/** The team chat's board; the board of any other group is kept as `board:<chat id>`. */
const TEAM_BOARD = 'team_board';

const pausedKey = (chatId: number) => `paused:${chatId}`;
const quietKey = (chatId: number) => `quiet:${chatId}`;

// The team chat's switches were once stored under team_paused and team_quiet. Those rows still
// apply to the team chat until its per-chat key is first written, so a live state carries over.
export class Settings {
  private readonly cache = new Map<string, string | null>();

  public constructor(
    private readonly store: CaseStore,
    private readonly teamChatId: number,
  ) {}

  public isPaused(chatId: number): Promise<boolean> {
    return this.flag(pausedKey(chatId), chatId, LEGACY_TEAM_PAUSED);
  }

  public setPaused(chatId: number, paused: boolean): Promise<void> {
    return this.write(pausedKey(chatId), String(paused));
  }

  public isQuiet(chatId: number): Promise<boolean> {
    return this.flag(quietKey(chatId), chatId, LEGACY_TEAM_QUIET);
  }

  public setQuiet(chatId: number, quiet: boolean): Promise<void> {
    return this.write(quietKey(chatId), String(quiet));
  }

  /** The board message of a group (the team chat when omitted), or null when none was posted. */
  public async board(chatId: number = this.teamChatId): Promise<BoardMessage | null> {
    const match = /^(-?\d+):(\d+)$/.exec((await this.read(this.boardKey(chatId))) ?? '');
    return match ? { chatId: Number(match[1]), messageId: Number(match[2]) } : null;
  }

  public setBoard(board: BoardMessage): Promise<void> {
    return this.write(this.boardKey(board.chatId), `${board.chatId}:${board.messageId}`);
  }

  private boardKey(chatId: number): string {
    return chatId === this.teamChatId ? TEAM_BOARD : `board:${chatId}`;
  }

  private async read(key: string): Promise<string | null> {
    if (!this.cache.has(key)) this.cache.set(key, await this.store.getSetting(key));
    return this.cache.get(key) ?? null;
  }

  private async write(key: string, value: string): Promise<void> {
    await this.store.setSetting(key, value);
    this.cache.set(key, value);
  }

  private async flag(key: string, chatId: number, legacyTeamKey: string): Promise<boolean> {
    const value = await this.read(key);
    if (value !== null) return value === 'true';
    if (chatId !== this.teamChatId) return false;
    return (await this.read(legacyTeamKey)) === 'true';
  }
}
