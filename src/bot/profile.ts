import type { Api } from 'grammy';
import { memberCommands, profile } from '../copy';
import { logError, type Logger } from '../logger';

const PRIVATE_SCOPE = { scope: { type: 'all_private_chats' as const } };

export interface ProfileSyncResult {
  commands: boolean;
  shortDescription: boolean;
  description: boolean;
}

/**
 * Brings the bot's command menu (private chats) and profile texts in line
 * with copy.ts. Each value is read first and written only when it differs,
 * so a restart does not repeat the writes. A failure is logged by name and
 * code and does not stop the bot.
 */
export async function syncProfile(api: Api, logger: Logger): Promise<ProfileSyncResult> {
  const result: ProfileSyncResult = { commands: false, shortDescription: false, description: false };

  try {
    const current = await api.getMyCommands(PRIVATE_SCOPE);
    const same =
      current.length === memberCommands.length &&
      current.every((c, i) => c.command === memberCommands[i]!.command && c.description === memberCommands[i]!.description);
    if (!same) {
      await api.setMyCommands(memberCommands, PRIVATE_SCOPE);
      result.commands = true;
    }
  } catch (error) {
    logError(logger, error, 'commands_sync_failed');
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
