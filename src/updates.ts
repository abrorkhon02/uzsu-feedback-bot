/** chat_member and my_chat_member let the confidential-group guard drop a cached pass the moment membership changes. */
export const ALLOWED_UPDATES = ['message', 'callback_query', 'my_chat_member', 'chat_member'] as const;
