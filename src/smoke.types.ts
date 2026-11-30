import type { Command, CommandScope } from './bot/profile.types';
import type { RoutingConfig } from './config.types';

export interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

export interface SmokeApi {
  getMe(): Promise<{ id: number; username?: string }>;
  getChatMember(
    chatId: number,
    userId: number,
  ): Promise<{ status: string; can_pin_messages?: boolean; can_delete_messages?: boolean }>;
  getChatMemberCount(chatId: number): Promise<number>;
  getMyCommands(other: { scope: CommandScope }): Promise<Command[]>;
}

export interface AppliedMigration {
  name: string;
  finishedAt: Date | null;
  rolledBackAt: Date | null;
}

export interface SmokeDeps {
  api: SmokeApi;
  routing: RoutingConfig;
  ping: () => Promise<void>;
  readApplied: () => Promise<AppliedMigration[]>;
  migrationsOnDisk: () => string[];
  secrets: readonly string[];
}

export interface ExpectedMenu {
  label: string;
  scope: CommandScope;
  commands: Command[];
}

export interface MigrationRow {
  migration_name: string;
  finished_at: Date | null;
  rolled_back_at: Date | null;
}
