import type { Api } from 'grammy';
import { memberCommands, profile, teamCommands } from '../copy';
import { logError, type Logger } from '../logger';

export interface ProfileSyncResult {
  commands: boolean;
  /** Manager commands, shown to the team chat's admins. */
  teamCommands: boolean;
  shortDescription: boolean;
  description: boolean;
}

type CommandScope = { type: 'all_private_chats' } | { type: 'chat_administrators'; chat_id: number };

/** Sets one command menu when it differs. Returns true when it was written. */
async function syncCommands(
  api: Api,
  commands: readonly { command: string; description: string }[],
  scope: CommandScope,
): Promise<boolean> {
  const current = await api.getMyCommands({ scope });
  const same =
    current.length === commands.length &&
    current.every((c, i) => c.command === commands[i]!.command && c.description === commands[i]!.description);
  if (same) return false;
  await api.setMyCommands(commands, { scope });
  return true;
}

/**
 * Brings the bot's command menus (members in private chats, managers among
 * the team chat's admins) and profile texts in line with copy.ts. The
 * manager menu is visible to the chat's admins only; who may use the
 * commands is still decided by the `managers` list. Each value is read first and written only when it differs,
 * so a restart does not repeat the writes. A failure is logged by name and
 * code and does not stop the bot.
 */
export async function syncProfile(api: Api, logger: Logger, teamChatId: number): Promise<ProfileSyncResult> {
  const result: ProfileSyncResult = { commands: false, teamCommands: false, shortDescription: false, description: false };

  try {
    result.commands = await syncCommands(api, memberCommands, { type: 'all_private_chats' });
  } catch (error) {
    logError(logger, error, 'commands_sync_failed');
  }

  try {
    result.teamCommands = await syncCommands(api, teamCommands, { type: 'chat_administrators', chat_id: teamChatId });
  } catch (error) {
    logError(logger, error, 'team_commands_sync_failed');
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
