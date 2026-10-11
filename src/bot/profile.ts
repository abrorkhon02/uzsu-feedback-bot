import type { Api } from 'grammy';
import type { RoutingConfig } from '../config';
import { groupAdminCommands, groupCommands, managerCommands, memberCommands, profile, reviewerCommands } from '../copy';
import { logError, type Logger } from '../logger';

export interface ProfileSyncResult {
  /** Member commands, in every private chat. */
  commands: boolean;
  /** The team chat's menu for everyone in it. */
  groupCommands: boolean;
  /** The team chat's menu for its admins. */
  adminCommands: boolean;
  /** The confidential group's menu for everyone in it (false when none is configured). */
  confidentialGroupCommands: boolean;
  /** The confidential group's menu for its admins (false when none is configured). */
  confidentialAdminCommands: boolean;
  /** How many managers' private-chat menus were written. */
  managerMenus: number;
  /** How many private-chat menus of reviewers who are not managers were written. */
  reviewerMenus: number;
  shortDescription: boolean;
  description: boolean;
}

type CommandScope =
  | { type: 'all_private_chats' }
  | { type: 'chat'; chat_id: number }
  | { type: 'chat_administrators'; chat_id: number };

type Command = { command: string; description: string };

/** A menu of one person's private chat with the bot. */
export interface PrivateMenu {
  role: 'manager' | 'reviewer';
  /** A private chat id is its user's id. */
  chatId: number;
  commands: Command[];
}

/**
 * The per-person private-chat menus: each manager gets the manager commands,
 * and each sensitive or global reviewer who is not a manager gets the
 * switches, both followed by the member commands. A reviewer in both
 * reviewer lists gets one menu.
 */
export function privateMenus(routing: RoutingConfig): PrivateMenu[] {
  const reviewers = [...new Set([...routing.sensitiveReviewers, ...routing.globalReviewers])].filter(
    (id) => !routing.managers.includes(id),
  );
  return [
    ...routing.managers.map((chatId): PrivateMenu => ({
      role: 'manager',
      chatId,
      commands: [...managerCommands, ...memberCommands],
    })),
    ...reviewers.map((chatId): PrivateMenu => ({
      role: 'reviewer',
      chatId,
      commands: [...reviewerCommands, ...memberCommands],
    })),
  ];
}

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
 * - each sensitive or global reviewer's private chat (not a manager): the
 *   switches, then the member commands;
 * - the team chat: /whatsup and /help for everyone, plus the switches for
 *   its admins;
 * - the confidential group, when configured: the same two menus as the
 *   team chat.
 * A menu only shows commands; who may use them is still decided by the
 * routing lists. Each value is read first and written only when it
 * differs, so a restart does not repeat the writes. A failure is logged by
 * name and code (never an id) and does not stop the bot.
 */
export async function syncProfile(api: Api, logger: Logger, routing: RoutingConfig): Promise<ProfileSyncResult> {
  const result: ProfileSyncResult = {
    commands: false,
    groupCommands: false,
    adminCommands: false,
    confidentialGroupCommands: false,
    confidentialAdminCommands: false,
    managerMenus: 0,
    reviewerMenus: 0,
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

  const confidential = routing.sensitive?.chatId;
  if (confidential !== undefined) {
    try {
      result.confidentialGroupCommands = await syncCommands(api, groupCommands, { type: 'chat', chat_id: confidential });
    } catch (error) {
      logError(logger, error, 'confidential_group_commands_sync_failed');
    }
    try {
      result.confidentialAdminCommands = await syncCommands(api, groupAdminCommands, {
        type: 'chat_administrators',
        chat_id: confidential,
      });
    } catch (error) {
      logError(logger, error, 'confidential_admin_commands_sync_failed');
    }
  }

  for (const menu of privateMenus(routing)) {
    try {
      if (await syncCommands(api, menu.commands, { type: 'chat', chat_id: menu.chatId })) {
        if (menu.role === 'manager') result.managerMenus += 1;
        else result.reviewerMenus += 1;
      }
    } catch (error) {
      logError(logger, error, menu.role === 'manager' ? 'manager_commands_sync_failed' : 'reviewer_commands_sync_failed');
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
