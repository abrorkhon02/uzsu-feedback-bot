import type { Api } from 'grammy';

/** The Telegram calls the guard makes: two reads, and the warning to each reviewer. */
export type GuardApi = Pick<Api, 'getChatMemberCount' | 'getChatMember' | 'sendMessage'>;
