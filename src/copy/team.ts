import type { CaseStatus } from '../domain/domain.types';
import type { ChatSwitches, TeamSwitches } from './copy.types';
import { bold, caseLink, escapeHtml as esc } from '../text';
import { field, statusEmoji, statusText } from './common';
import { managerCommands } from './commands';

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const team = {
  notAuthorizedGroup: 'Hello, you’re not authorized to add this bot to this group. Bye!',
  paused: 'Taking a nap. New cases in the team topic wait until /wakeup. Private-chat cases are not affected.',
  pausedHere: 'Taking a nap. New cases and updates in this chat wait until /wakeup. Other reviewers still receive theirs.',
  alreadyPaused: 'Already napping. Send /wakeup to post what is waiting.',
  resumed: (cards: number, notices: number) => {
    if (cards + notices === 0) return 'Awake. Nothing was waiting.';
    const parts = [
      ...(cards > 0 ? [plural(cards, 'held case', 'held cases')] : []),
      ...(notices > 0 ? [plural(notices, 'held update', 'held updates')] : []),
    ];
    return `Awake. ${parts.join(' and ')} posted.`;
  },
  notPaused: 'Already awake. Nothing is waiting.',
  quiet: 'Silent mode on: no notification sounds in the team chat.',
  quietHere: 'Silent mode on: no notification sounds in this chat.',
  loud: 'Speaking again: new cases and updates notify. Edits, prompts and hints stay silent.',
  casesTitle: (n: number) => bold(`Open cases (${n})`),
  noCases: 'No open cases.',
  caseLine: (reference: string, kind: string, department: string, status: CaseStatus, age: string) =>
    `${caseLink(reference)} | ${esc(kind)} | ${esc(department)} | ${statusText(status)} | ${age}`,
  age: (days: number) => (days <= 0 ? 'today' : days === 1 ? '1 day' : `${days} days`),
  more: (n: number) => `and ${n} more`,
  boardTitle: (n: number) => bold(`📋 Open cases (${n})`),
  boardUpdated: (when: string) => `Updated ${when}`,
  boardAuthor: (displayName: string | null) =>
    displayName === null ? 'anonymous' : esc(displayName.length > 32 ? `${displayName.slice(0, 32)}…` : displayName),
  boardOpenLine: (reference: string, kind: string, department: string, status: CaseStatus, age: string, author: string) =>
    `${caseLink(reference)} | ${esc(kind)} | ${esc(department)} | ${statusText(status)} | ${age} | ${author}`,
  boardClosedTitle: bold('Closed in the last 30 days'),
  boardNoClosed: 'No cases closed in the last 30 days.',
  boardClosedLine: (reference: string, kind: string, department: string, status: CaseStatus, author: string) =>
    `${caseLink(reference)} | ${esc(kind)} | ${esc(department)} | ${statusText(status)} | ${author}`,
  boardMoreClosed: (n: number) => `+${n} more closed in the last 30 days`,
  boardTotals: (implemented: number, declined: number, withdrawn: number) =>
    `Last 12 months: ${statusEmoji.IMPLEMENTED} ${implemented} implemented · ${statusEmoji.DECLINED} ${declined} declined · ` +
    `${statusEmoji.WITHDRAWN} ${withdrawn} withdrawn`,
  caseLiveLink: (url: string) => `<a href="${esc(url)}">Open the live card in the team topic</a>`,
  caseNotLive: 'This card is not posted in the team topic yet: it waits for /wakeup there or for a delivery retry.',
  settings: (paused: boolean, quiet: boolean, open: number) =>
    `${bold('Vibe check')}\n` +
    `${field('Napping (new cases held)', paused ? 'yes' : 'no')}\n` +
    `${field('Silent mode (no sounds)', quiet ? 'yes' : 'no')}\n` +
    `${field('Open cases', String(open))}`,
  chatSettings: (here: ChatSwitches, teamTopic?: TeamSwitches) =>
    `${bold('Vibe check')}\n` +
    `${bold('This chat')}\n` +
    `${field('Napping (new cases held)', here.paused ? 'yes' : 'no')}\n` +
    `${field('Silent mode (no sounds)', here.quiet ? 'yes' : 'no')}` +
    (teamTopic
      ? `\n\n${bold('Team topic')}\n` +
        `${field('Napping (new cases held)', teamTopic.paused ? 'yes' : 'no')}\n` +
        `${field('Silent mode (no sounds)', teamTopic.quiet ? 'yes' : 'no')}\n` +
        `${field('Open cases', String(teamTopic.open))}`
      : ''),
  help: () =>
    `${bold('Manager commands')}\n` +
    'Send them here, in your private chat with the bot.\n\n' +
    managerCommands.map((c) => `/${c.command}: ${esc(c.description)}`).join('\n\n') +
    '\n\nThe switches (/takeanap, /wakeup, /shutup, /speak, /vibecheck) act on the chat they are sent in: ' +
    'here on this chat, in the team topic on the team chat. /case answers where it is sent: here it shows a team ' +
    'card read-only with a link to the live card, in the team topic it posts the card again there. In the team ' +
    'topic /whatsup refreshes the pinned board and /help lists what works there.',
  groupHelp: () =>
    `${bold('Commands here')}\n` +
    '/whatsup: refresh the pinned open-cases board\n\n' +
    '/takeanap: hold new cases and updates here (managers)\n\n' +
    '/wakeup: post what was held (managers)\n\n' +
    '/shutup: silent mode (managers)\n\n' +
    '/speak: notifications back on (managers)\n\n' +
    '/vibecheck: settings of this chat (managers)\n\n' +
    '/case UZ-XXXX: post a team card here again (managers)\n\n' +
    '/help: this list',
};
