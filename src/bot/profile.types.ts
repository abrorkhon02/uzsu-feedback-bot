
export interface ProfileSyncResult {
  commands: boolean;
  groupCommands: boolean;
  adminCommands: boolean;
  confidentialGroupCommands: boolean;
  confidentialAdminCommands: boolean;
  managerMenus: number;
  reviewerMenus: number;
  shortDescription: boolean;
  description: boolean;
}

export type CommandScope =
  | { type: 'all_private_chats' }
  | { type: 'chat'; chat_id: number }
  | { type: 'chat_administrators'; chat_id: number };

export interface Command {
  command: string;
  description: string;
}

export interface PrivateMenu {
  role: 'manager' | 'reviewer';
  chatId: number;
  commands: Command[];
}
