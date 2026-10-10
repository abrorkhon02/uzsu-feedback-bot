import type { CaseStore } from '../store/types';

const LEGACY_TEAM_PAUSED = 'team_paused';
const LEGACY_TEAM_QUIET = 'team_quiet';
const BOARD = 'team_board';

const pausedKey = (chatId: number) => `paused:${chatId}`;
const quietKey = (chatId: number) => `quiet:${chatId}`;

export interface BoardMessage {
  chatId: number;
  messageId: number;
}

// The team chat's switches were once stored under team_paused and team_quiet. Those rows still
// apply to the team chat until its per-chat key is first written, so a live state carries over.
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

  private async flag(key: string, chatId: number, legacyTeamKey: string): Promise<boolean> {
    const value = await this.read(key);
    if (value !== null) return value === 'true';
    if (chatId !== this.teamChatId) return false;
    return (await this.read(legacyTeamKey)) === 'true';
  }

  isPaused(chatId: number): Promise<boolean> {
    return this.flag(pausedKey(chatId), chatId, LEGACY_TEAM_PAUSED);
  }

  setPaused(chatId: number, paused: boolean): Promise<void> {
    return this.write(pausedKey(chatId), String(paused));
  }

  isQuiet(chatId: number): Promise<boolean> {
    return this.flag(quietKey(chatId), chatId, LEGACY_TEAM_QUIET);
  }

  setQuiet(chatId: number, quiet: boolean): Promise<void> {
    return this.write(quietKey(chatId), String(quiet));
  }

  async board(): Promise<BoardMessage | null> {
    const match = /^(-?\d+):(\d+)$/.exec((await this.read(BOARD)) ?? '');
    return match ? { chatId: Number(match[1]), messageId: Number(match[2]) } : null;
  }

  setBoard(board: BoardMessage): Promise<void> {
    return this.write(BOARD, `${board.chatId}:${board.messageId}`);
  }
}
