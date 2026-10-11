import { afterEach, describe, expect, it } from 'vitest';
import { caseRef, IN_PRIVATE, inTeam, ON_CARD, setBotUsername, topicMessageLink } from '../../src/text';

// The one place a case reference's link is chosen, by destination.

afterEach(() => setBotUsername(() => undefined));

describe('caseRef', () => {
  const place = { chatId: -1001234567890, threadId: 7, messageId: 42 };

  it('links to the bot in a private chat, once the username is known', () => {
    expect(caseRef('UZ-7KQ2', IN_PRIVATE)).toBe('UZ-7KQ2');
    setBotUsername(() => 'uzsu_bot');
    expect(caseRef('UZ-7KQ2', IN_PRIVATE)).toBe('<a href="https://t.me/uzsu_bot?start=case_UZ-7KQ2">UZ-7KQ2</a>');
    expect(caseRef('UZ-7KQ2')).toBe(caseRef('UZ-7KQ2', IN_PRIVATE));
  });

  it('links to the live team card in the team chat, and is plain without one', () => {
    setBotUsername(() => 'uzsu_bot');
    expect(caseRef('UZ-7KQ2', inTeam(place))).toBe('<a href="https://t.me/c/1234567890/7/42">UZ-7KQ2</a>');
    expect(caseRef('UZ-7KQ2', inTeam(null))).toBe('UZ-7KQ2');
  });

  it('is plain on the card itself', () => {
    setBotUsername(() => 'uzsu_bot');
    expect(caseRef('UZ-7KQ2', ON_CARD)).toBe('UZ-7KQ2');
  });

  it('builds message links with and without a topic', () => {
    expect(topicMessageLink(place)).toBe('https://t.me/c/1234567890/7/42');
    expect(topicMessageLink({ ...place, threadId: null })).toBe('https://t.me/c/1234567890/42');
  });
});
