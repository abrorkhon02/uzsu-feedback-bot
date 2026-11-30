import type { Api } from 'grammy';
import { logError } from '../logger';
import type { ProfileSyncResult, CommandScope, Command, PrivateMenu } from './profile.types';
import type { RoutingConfig } from '../config.types';
import type { Logger } from '../logger.types';
import {
  groupAdminCommands,
  groupCommands,
  managerCommands,
  memberCommands,
  profile,
  reviewerCommands,
} from '../copy/commands';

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

async function syncCommands(api: Api, commands: readonly Command[], scope: CommandScope): Promise<boolean> {
  const current = await api.getMyCommands({ scope });
  const same =
    current.length === commands.length &&
    current.every((c, i) => c.command === commands[i]!.command && c.description === commands[i]!.description);
  if (same) return false;
  await api.setMyCommands(commands, { scope });
  return true;
}

// A menu only shows commands; who may use them is still decided by the
// routing lists. A failure is logged by name and code (never an id) and does
// not stop the bot.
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
