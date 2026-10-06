import type { Api } from 'grammy';
import type { RoutingConfig } from '../config';
import { groupAdminCommands, groupCommands, managerCommands, memberCommands, profile } from '../copy';
import { logError, type Logger } from '../logger';

export interface ProfileSyncResult {
  /** Member commands, in every private chat. */
  commands: boolean;
  /** The team chat's menu for everyone in it. */
  groupCommands: boolean;
  /** The team chat's menu for its admins. */
  adminCommands: boolean;
  /** How many managers' private-chat menus were written. */
  managerMenus: number;
  shortDescription: boolean;
  description: boolean;
}

type CommandScope =
  | { type: 'all_private_chats' }
  | { type: 'chat'; chat_id: number }
  | { type: 'chat_administrators'; chat_id: number };

type Command = { command: string; description: string };

/** Sets one command menu when it differs. Returns true when it was written. */
async function syncCommands(api: Api, commands: readonly Command[], scope: CommandScope): Promise<boolean> {
  const current = await api.getMyCommands({ scope });
  const same =
    current.length === commands.length &&
    current.every((c, i) => c.command === commands[i]!.command && c.description === commands[i]!.description);
  if (same) return false;
  await api.setMyCommands(commands, { scope });
  return true;
}

/**
 * Brings the bot's command menus and profile texts in line with copy.ts:
 * - every private chat: the member commands;
 * - each manager's private chat: the manager commands, then the member
 *   commands;
 * - the team chat: /whatsup and /help for everyone, plus /shutup and
 *   /speak for its admins.
 * A menu only shows commands; who may use them is still decided by the
 * `managers` list. Each value is read first and written only when it
 * differs, so a restart does not repeat the writes. A failure is logged by
 * name and code (never an id) and does not stop the bot.
 */
export async function syncProfile(api: Api, logger: Logger, routing: RoutingConfig): Promise<ProfileSyncResult> {
  const result: ProfileSyncResult = {
    commands: false,
    groupCommands: false,
    adminCommands: false,
    managerMenus: 0,
    shortDescription: false,
    description: false,
  };
  const teamChat = routing.team.chatId;

  try {
    result.commands = await syncCommands(api, memberCommands, { type: 'all_private_chats' });
  } catch (error) {
    logError(logger, error, 'commands_sync_failed');
  }

  try {
    result.groupCommands = await syncCommands(api, groupCommands, { type: 'chat', chat_id: teamChat });
  } catch (error) {
    logError(logger, error, 'group_commands_sync_failed');
  }

  try {
    result.adminCommands = await syncCommands(api, groupAdminCommands, { type: 'chat_administrators', chat_id: teamChat });
  } catch (error) {
    logError(logger, error, 'admin_commands_sync_failed');
  }

  // A manager's private chat id is their user id.
  for (const managerId of routing.managers) {
    try {
      if (await syncCommands(api, [...managerCommands, ...memberCommands], { type: 'chat', chat_id: managerId })) {
        result.managerMenus += 1;
      }
    } catch (error) {
      logError(logger, error, 'manager_commands_sync_failed');
    }
  }

  try {
    const current = await api.getMyShortDescription();
    if (current.short_description !== profile.shortDescription) {
      await api.setMyShortDescription(profile.shortDescription);
      result.shortDescription = true;
    }
  } catch (error) {
    logError(logger, error, 'short_description_sync_failed');
  }

  try {
    const current = await api.getMyDescription();
    if (current.description !== profile.description) {
      await api.setMyDescription(profile.description);
      result.description = true;
    }
  } catch (error) {
    logError(logger, error, 'description_sync_failed');
  }

  return result;
}
