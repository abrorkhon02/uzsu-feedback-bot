// All member-facing and reviewer-facing text. Translation later is a change
// to this module only.
//
// Messages are sent in Telegram's HTML parse mode. Static strings here are
// HTML-safe; every function escapes the values it is given, so member and
// reviewer input is never interpreted as markup. Callback toasts
// (answerCallbackQuery) are plain text and must not contain markup.

import type { CaseStatus, CaseType, Sentiment } from './domain/types';
import { bold, caseLink, caseRef, code, escapeHtml as esc, quote, type RefTarget } from './text';

export const MAX_MEMBER_TEXT = 1200;
export const MAX_REVIEWER_TEXT = 800;
export const DAILY_CASE_LIMIT = 5;
export const SIGNATURE = 'UzSU Germany team';

/** Type names on reviewer cards. */
export const typeLabel: Record<CaseType, string> = {
  IDEA: 'Idea',
  FEEDBACK: 'Feedback',
  PERSON: 'A situation involving someone',
  COMPLIANCE: 'Compliance concern',
};

/** Type names as members see them, on the buttons and in /status. */
export const memberTypeLabel: Record<CaseType, string> = {
  IDEA: 'Idea',
  FEEDBACK: 'Feedback',
  PERSON: 'Working with someone',
  COMPLIANCE: 'Compliance concern',
};

export const statusLabel: Record<CaseStatus, string> = {
  RECEIVED: 'Received',
  SEEN: 'Seen',
  IN_PROGRESS: 'In progress',
  IMPLEMENTED: 'Implemented',
  DECLINED: 'Declined',
  WITHDRAWN: 'Withdrawn',
};

/** The emoji shown before each status label. */
export const statusEmoji: Record<CaseStatus, string> = {
  RECEIVED: '📥',
  SEEN: '👀',
  IN_PROGRESS: '🛠',
  IMPLEMENTED: '✅',
  DECLINED: '❌',
  WITHDRAWN: '↩️',
};

/**
 * A status as the bot shows it: its emoji, then its label, for example
 * "✅ Implemented". `statusLabel` alone stays for text that must carry no
 * emoji.
 */
export const statusText = (status: CaseStatus) => `${statusEmoji[status]} ${statusLabel[status]}`;

export const sentimentLabel: Record<Sentiment, string> = {
  POSITIVE: 'Positive',
  NEGATIVE: 'Negative',
};

/** "Idea", or "Feedback (negative)" for feedback with a sentiment. */
export function caseKindLabel(
  type: CaseType,
  sentiment: Sentiment | null | undefined,
  names: Record<CaseType, string> = typeLabel,
): string {
  return type === 'FEEDBACK' && sentiment
    ? `${names.FEEDBACK} (${sentimentLabel[sentiment].toLowerCase()})`
    : names[type];
}

/** A bold field label followed by an HTML value. */
export const field = (label: string, valueHtml: string) => `${bold(`${label}:`)} ${valueHtml}`;

/** Field labels in the preview and the /status view. */
export const labels = {
  type: 'Type',
  to: 'To',
  sentAs: 'Sent as',
  seenBy: 'Seen by',
  sent: 'Sent',
  status: 'Status',
  history: 'History',
  proposedSolution: 'Proposed solution',
  anonymous: 'Anonymous',
  withYourName: 'With your name',
  anonymousSuffix: '(anonymous)',
};

/** Who sees a case on each route, as stated to members. */
export const audience = {
  // HTML: every use is in an HTML message.
  team: esc('the UzSU Executives & Leadership Team'),
  sensitive: 'the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson',
  /** With a confidential group configured (routing.sensitive). */
  sensitiveGroup: 'a private group of the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson',
  global: 'the UzSU Global Chairperson',
};

/** How a confidential case reaches its readers when the group cannot be used. */
const groupFallback = 'by private message if that group is not available';

/**
 * "Seen by" in the preview. With `group` (a confidential group is
 * configured), confidential cases go to that group, and "UzSU Global
 * only" is said to go by private message.
 */
export const seenBy = (group: boolean) => ({
  team: audience.team,
  sensitive: group ? `only ${audience.sensitiveGroup} (${groupFallback})` : `only ${audience.sensitive}`,
  global: group ? `only ${audience.global}, by private message` : `only ${audience.global}`,
});

export const routeLabel = {
  sensitive: 'UzSU Germany’s Leadership Team + UzSU Global Chairperson',
  /** The sensitive route as members see it; the "Seen by" line names the people. */
  sensitiveMember: 'Confidential team',
  global: 'UzSU Global Chairperson',
};

/** The persistent menu under the private chat (reply keyboard). */
export const menu = {
  newCase: '📝 New case',
  checkCase: '🔍 Check a case',
  privacy: '🔒 Privacy',
  myCases: '📂 My cases',
};

/**
 * How members see the departments: an emoji, a short name and what belongs
 * there, keyed by the department key in config/routing.json. Reviewer cards
 * keep the config labels. A department without an entry here is shown to
 * members by its config label.
 */
export const memberDepartments: Record<string, { emoji: string; name: string; description: string }> = {
  OPERATIONS: { emoji: '🎉', name: 'Events and regions', description: 'events, meetups and the regional teams.' },
  INFOCOM: { emoji: '📣', name: 'Content and social media', description: 'posts, videos, announcements, our channels.' },
  FINANCE: { emoji: '💶', name: 'Finance and partners', description: 'membership fees, sponsors, partner discounts.' },
  IT: { emoji: '💻', name: 'IT and apps', description: 'website, Verify, the member card, this bot.' },
  GENERAL: {
    emoji: '🏛',
    name: 'Leadership and general',
    description: 'organisation, decisions, anything else, or if you are not sure.',
  },
};

/** A department as members see it: its name, its button and its line in the department step. */
export function memberDepartment(key: string, configLabel: string): { name: string; button: string; line: string } {
  const entry = memberDepartments[key];
  if (!entry) return { name: configLabel, button: configLabel, line: bold(esc(configLabel)) };
  return {
    name: entry.name,
    button: `${entry.emoji} ${entry.name}`,
    line: `${entry.emoji} ${bold(entry.name)}: ${entry.description}`,
  };
}

export const buttons = {
  typeIdea: '💡 Idea',
  typeFeedback: '💬 Feedback',
  typePerson: '🤝 Working with someone',
  typeCompliance: '🛡 Compliance concern',
  routeSensitive: '🔒 Confidential team',
  routeGlobal: '🌐 UzSU Global only',
  anonymous: '🕶 Anonymously',
  named: '👤 With my name',
  understood: 'I understand, continue',
  positive: '👍 Positive',
  negative: '👎 Negative',
  send: 'Send',
  cancel: 'Cancel',
  back: '« Back',
  addDetail: 'Add detail',
  withdraw: 'Withdraw case',
  checkAnother: 'Check another case',
  mainMenu: 'Main menu',
  confirmWithdraw: 'Yes, withdraw',
  keepCase: 'No, keep it',
  // Reviewer card
  seen: 'Seen',
  inProgress: 'In progress',
  implemented: 'Implemented',
  declined: 'Declined',
  reply: 'Reply',
  note: 'Note',
  // The "case sent" message
  copyKey: '📋 Copy key',
  // My cases
  myCase: (status: CaseStatus, reference: string, kind: string) =>
    `${statusEmoji[status]} ${reference} · ${kind} · ${statusLabel[status]}`,
  useKey: '🔑 Use an access key',
  previous: '◀ Prev',
  next: 'Next ▶',
};

/** Commands shown in the private chat's command menu. */
export const memberCommands = [
  { command: 'new', description: 'Send a new case' },
  { command: 'status', description: 'Check a case with your access key' },
  { command: 'mycases', description: 'List the cases you sent with your name' },
  { command: 'privacy', description: 'What is stored and who reads it' },
  { command: 'myid', description: 'Show your Telegram id' },
  { command: 'cancel', description: 'Cancel what you are doing' },
];

/**
 * The per-chat switches. Each acts on the chat it is sent in: in the team
 * topic (managers only) on the team chat, in a private chat on that chat
 * alone (managers, sensitive reviewers and global reviewers).
 */
export const switchCommands = [
  { command: 'takeanap', description: 'hold new cases and updates in this chat' },
  { command: 'wakeup', description: 'post what this chat held' },
  { command: 'shutup', description: 'silent mode in this chat' },
  { command: 'speak', description: 'notifications back on in this chat' },
  { command: 'vibecheck', description: 'settings of this chat' },
];

/** The switch command names, as typed (aliases map onto them). */
export const switchCommandNames = switchCommands.map((c) => c.command);

/**
 * Manager commands, as the menu in each manager's private chat shows them
 * (followed there by the member commands). Only the ids in `managers` may
 * use them. Each also answers to hidden aliases that are not in the menu.
 */
/** /case, answered in the chat it is sent in. */
const caseCommand = { command: 'case', description: 'show a case card here: /case UZ-XXXX' };

export const managerCommands = [
  { command: 'whatsup', description: 'open cases' },
  ...switchCommands,
  caseCommand,
  { command: 'help', description: 'list the commands' },
];

/**
 * The menu in the private chat of each sensitive or global reviewer who is
 * not a manager (followed there by the member commands).
 */
export const reviewerCommands = [...switchCommands, caseCommand];

/** The team chat's menu for every member of the chat. */
export const groupCommands = [
  { command: 'whatsup', description: 'refresh the pinned open-cases board' },
  { command: 'help', description: 'list the commands' },
];

/** The team chat's menu for its admins (the switches and /case still need `managers`). */
export const groupAdminCommands = [
  { command: 'whatsup', description: 'refresh the pinned open-cases board' },
  ...switchCommands,
  caseCommand,
  { command: 'help', description: 'list the commands' },
];

/** Commands usable in the team topic. */
export const groupCommandNames = ['whatsup', ...switchCommandNames, 'case', 'help'];

/** Hidden aliases of the manager commands, mapped to the menu names. */
export const teamCommandAliases: Record<string, string> = {
  pause: 'takeanap',
  resume: 'wakeup',
  quiet: 'shutup',
  loud: 'speak',
  cases: 'whatsup',
  settings: 'vibecheck',
  nap: 'takeanap',
  shh: 'shutup',
  megaphone: 'speak',
  halp: 'help',
  takeawalk: 'takeanap',
  gmvietnam: 'wakeup',
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** Answers to manager commands, and the open-cases board in the team topic. */
export const team = {
  /** Said once in a group the bot was just added to without being configured for it, before it leaves. */
  notAuthorizedGroup: 'Hello, you’re not authorized to add this bot to this group. Bye!',
  /** Said once when the bot joins the team chat, in its topic. */
  welcomeTeam: '🍞 Toaster online! Every idea and piece of feedback lands in this topic, warm and fresh. Send /help to see what works here.',
  /** Said once when the bot joins the confidential group, in its topic. */
  welcomeSensitive: '🍞 Toaster reporting for very quiet duty. Confidential cases land here, for the three of you only. Send /help to see what works here.',
  /** Said once when the bot joins a standby group, the only thing it ever says there. */
  welcomeStandby: (username: string) =>
    `🍞 *ding* A fresh toaster just popped up in the chat. I don’t do bread, I do ideas and feedback. Find me at @${username}. I’ll stay quiet in here, promise.`,
  paused: 'Taking a nap. New cases in the team topic wait until /wakeup. Private-chat cases are not affected.',
  /** /takeanap in the confidential group's topic. */
  pausedConfidential: 'Taking a nap. New cases in this topic wait until /wakeup. Private-chat cases are not affected.',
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
  loud: 'Speaking again: new cases notify. Everything else stays silent.',
  casesTitle: (n: number) => bold(`Open cases (${n})`),
  noCases: 'No open cases.',
  caseLine: (reference: string, kind: string, department: string, status: CaseStatus, age: string) =>
    `${caseLink(reference)} | ${esc(kind)} | ${esc(department)} | ${statusText(status)} | ${age}`,
  age: (days: number) => (days <= 0 ? 'today' : days === 1 ? '1 day' : `${days} days`),
  more: (n: number) => `and ${n} more`,
  boardTitle: (n: number) => bold(`📋 Open cases (${n})`),
  boardUpdated: (when: string) => `Updated ${when}`,
  /** The author on the board: the submitter's display name, or "anonymous". */
  boardAuthor: (displayName: string | null) =>
    displayName === null ? 'anonymous' : esc(displayName.length > 32 ? `${displayName.slice(0, 32)}…` : displayName),
  /** One open case on a board; a case without a department (a confidential case) has no department column. */
  boardOpenLine: (reference: string, kind: string, department: string, status: CaseStatus, age: string, author: string, target?: RefTarget) =>
    [caseRef(reference, target), esc(kind), ...(department ? [esc(department)] : []), statusText(status), age, author].join(' | '),
  boardClosedTitle: bold('Closed in the last 30 days'),
  boardNoClosed: 'No cases closed in the last 30 days.',
  boardClosedLine: (reference: string, kind: string, department: string, status: CaseStatus, author: string, target?: RefTarget) =>
    [caseRef(reference, target), esc(kind), ...(department ? [esc(department)] : []), statusText(status), author].join(' | '),
  boardMoreClosed: (n: number) => `+${n} more closed in the last 30 days`,
  boardTotals: (implemented: number, declined: number, withdrawn: number) =>
    `Last 12 months: ${statusEmoji.IMPLEMENTED} ${implemented} implemented · ${statusEmoji.DECLINED} ${declined} declined · ` +
    `${statusEmoji.WITHDRAWN} ${withdrawn} withdrawn`,
  /**
   * /case in a private chat for a case whose card lives in a group topic
   * (a team case for a manager, a confidential case for a sensitive
   * reviewer): under the read-only card.
   */
  caseLiveLink: (url: string, where = 'the team topic') => `<a href="${esc(url)}">Open the live card in ${esc(where)}</a>`,
  caseNotLive: (where = 'the team topic') =>
    `This card is not posted in ${esc(where)} yet: it waits for /wakeup there or for a delivery retry.`,
  /** Where a confidential case's group card is, for caseLiveLink and caseNotLive. */
  confidentialGroup: 'the confidential group',
  /** /vibecheck in the team topic. */
  settings: (paused: boolean, quiet: boolean, open: number) =>
    `${bold('Vibe check')}\n` +
    `${field('Napping (new cases held)', paused ? 'yes' : 'no')}\n` +
    `${field('Silent mode (no sounds)', quiet ? 'yes' : 'no')}\n` +
    `${field('Open cases', String(open))}`,
  /** /vibecheck in a private chat: this chat, and for a manager the team topic too. */
  chatSettings: (here: { paused: boolean; quiet: boolean }, teamTopic?: { paused: boolean; quiet: boolean; open: number }) =>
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
  /** /help in a manager's private chat. */
  help: () =>
    `${bold('Manager commands')}\n` +
    'Send them here, in your private chat with the bot.\n\n' +
    managerCommands.map((c) => `/${c.command}: ${esc(c.description)}`).join('\n\n') +
    '\n\nThe switches (/takeanap, /wakeup, /shutup, /speak, /vibecheck) act on the chat they are sent in: ' +
    'here on this chat, in the team topic on the team chat. /case answers where it is sent: here it shows a team ' +
    'card read-only with a link to the live card, in the team topic it posts the card again there. In the team ' +
    'topic /whatsup refreshes the pinned board and /help lists what works there.',
  /** /help in the team topic: only what works there. */
  /** After /whatsup in the topic: a reply to the pinned board, so a tap on the quote jumps to it. */
  boardPointer: '📋 The pinned board is updated. Tap here to see it.',
  /** In the team topic `who` is "managers"; in the confidential group, "reviewers" and their cards. */
  groupHelp: (who = 'managers', card = 'a team card') =>
    `${bold('Commands here')}\n` +
    '/whatsup: refresh the pinned open-cases board\n\n' +
    `/takeanap: hold new cases and updates here (${who})\n\n` +
    `/wakeup: post what was held (${who})\n\n` +
    `/shutup: silent mode (${who})\n\n` +
    `/speak: notifications back on (${who})\n\n` +
    `/vibecheck: settings of this chat (${who})\n\n` +
    `/case UZ-XXXX: post ${card} here again (${who})\n\n` +
    '/help: this list',
};

/** The bot's profile texts (plain text, set through the Bot API). */
export const profile = {
  shortDescription: 'Ideas, praise, complaints, hot takes: this toaster takes them all 🍞 Named or anonymous.',
  description:
    'Ideas, praise, complaints, hot takes: this toaster takes them all. 🍞\n' +
    'Send with your name or anonymously. Anonymous means the team is never told who sent it.\n' +
    '/privacy explains what is stored and who reads what.',
};

export const member = {
  intro:
    'Send ideas, feedback and concerns to UzSU Germany, with your name or anonymously.\n' +
    'Each case gets a private key, so you can follow it and read the team’s replies.',
  step: (n: number, total: number) => `<i>Step ${n} of ${total}</i>`,
  /** The type step; with `group`, confidential cases are said to go to the confidential group. */
  chooseType: (group: boolean) =>
    'What would you like to send?\n\n' +
    `💡 ${bold('Idea')}: a problem you noticed and how you would fix it.\n\n` +
    `💬 ${bold('Feedback')}: what went well or badly, for example an event, a process or a team.\n\n` +
    `🤝 ${bold('Working with someone')}: a conflict or concern involving a specific person. Confidential.\n\n` +
    `🛡 ${bold('Compliance concern')}: money, data protection, safety, unfair advantages, rules or elections. Confidential.\n\n` +
    `Ideas and feedback are read by ${audience.team}. Working with someone and Compliance concerns are confidential: ` +
    (group ? `they go only to ${audience.sensitiveGroup} (${groupFallback}).` : `they go only to ${audience.sensitive}.`),
  chooseDepartment: 'Which part of UzSU Germany is it about?',
  teamHint: esc('Seen by the UzSU Executives & Leadership Team. About a specific person? Go Back and choose Working with someone.'),
  chooseRegion: 'Which region? Choose Other if it is about all of Germany or online.',
  /** The reviewer choice for confidential cases; with `group`, the confidential group and the private-message routes are named. */
  chooseRoute: (group: boolean) =>
    'Who should receive it?\n\n' +
    (group
      ? `🔒 ${bold('Confidential team')}: ${audience.sensitiveGroup} (${groupFallback}).\n\n` +
        `🌐 ${bold('UzSU Global only')}: only ${audience.global}, by private message. `
      : `🔒 ${bold('Confidential team')}: ${audience.sensitive}.\n\n` + `🌐 ${bold('UzSU Global only')}: only ${audience.global}. `) +
    'Choose this if it involves the Secretary-General or the Deputy Secretary-General.',
  myId: (id: number) =>
    `Your Telegram id is ${code(String(id))}.\nIf you are to review cases, send it to the bot administrator. The bot does not store it.`,
  chooseIdentity:
    'How do you want to send it?\n\n' +
    `👤 ${bold('With your name')}: the team sees who you are and your updates arrive here automatically.\n\n` +
    `🕶 ${bold('Anonymously')}: the team never learns who you are. You check updates yourself with your private key.`,
  anonymityNotice:
    `${bold('Anonymous case: what this means')}\n\n` +
    '• Your Telegram account, name, username and the time you send are not stored with the case. It is stored with the date only.\n\n' +
    '• The team receives your case as soon as you send it. Your writing style, small details in your text, a very small department, or the moment your message arrives can still identify you. Leave out details you do not want to share.\n\n' +
    '• The people who operate the server are trusted not to change the bot to record more.\n\n' +
    '• You will not receive messages about this case. Check it yourself with /status and the private key you get after sending.',
  chooseSentiment: 'Is it mostly positive or negative?',
  promptProblem: 'What problem did you notice?',
  promptSolution: 'How would you fix it?',
  promptFeedback: 'Tell us what happened and what you think.',
  promptPerson:
    'Describe the situation: what happened, when, and how it affects you or the team. Stick to facts.',
  promptCompliance:
    'Describe the concern: for example money, data protection, safety, a conflict of interest, statute or election rules, or misuse of the UzSU name.',
  lengthHint: `Text only, up to ${MAX_MEMBER_TEXT} characters.`,
  textTooLong: (max: number) => `That is too long. Please keep it under ${max} characters and send it again.`,
  textEmpty: 'Please send some text.',
  previewTitle: bold('Please check your case before sending:'),
  sentAnonymous: (reference: string, key: string) =>
    `Your anonymous case ${caseLink(reference)} was sent.\n\n` +
    `${bold('Your private access key:')}\n${code(key)}\n\n` +
    'Save this key now. It is shown only once and only you know it. The team cannot recover it.\n\n' +
    'You will not receive updates for an anonymous case. Send the key here, or use /status, to read the status and the team’s replies.',
  sentNamed: (reference: string, key: string) =>
    `Your case ${caseLink(reference)} was sent.\n\n` +
    `${bold('Your private access key:')}\n${code(key)}\n\n` +
    'Save this key. It is shown only once. You will receive updates here, and you can also send the key to check the case.',
  cancelled: 'Cancelled. Nothing was sent.',
  rateLimited: `You have reached the limit of ${DAILY_CASE_LIMIT} new cases per day. Please try again tomorrow.`,
  sendFailed: 'Sorry, the case could not be saved. Please try again in a few minutes.',
  askKey: `Send your private access key, for example ${code('K7QF-2M9X-H4TR-8WPD')}.`,
  keyNotFound: 'No case matches this key. Check it and send it again.',
  /** The section after History in the status view: every public reply, quoted. */
  repliesTitle: bold(`💬 Replies from the ${SIGNATURE}`),
  /** One reply: a blockquote holding the text and, on its last line, the date in italics. */
  replyEntry: (date: string, text: string) => `<blockquote>${esc(text)}\n<i>${esc(date)}</i></blockquote>`,
  statusHeader: (reference: string) => `${bold('Case')} ${caseLink(reference)}`,
  promptAddition: 'Write the detail you want to add.',
  additionSaved: 'Your detail was added to the case.',
  history: {
    /** The status line; a result or reason follows on its own line, then quoted. */
    statusChanged: (date: string, status: CaseStatus, text: string | null) => {
      const head = `${date}: ${statusText(status)}`;
      if (!text) return head;
      return `${head}\n\n${closingLabel(status)}:\n${quote(text)}`;
    },
    addition: (date: string, text: string) => `${date}: You added: ${esc(oneLine(text))}`,
    withdrawn: (date: string) => `${date}: You withdrew the case`,
  },
  confirmWithdraw: 'Withdraw this case? The team will stop working on it. This cannot be undone.',
  withdrawn: 'The case was withdrawn.',
  keptCase: 'The case was not withdrawn.',
  caseClosed: 'This case is closed, so it can no longer be changed.',
  nonText:
    'Only text messages are accepted. Photos, files, voice messages and stickers can carry information that identifies you, so they are not accepted.',
  idleHint: 'Use the menu below to send a new case or check one. You can also paste your access key here.',
  menuPrompt: 'What would you like to do? Use the menu below.',
  /** /mycases: the member's own named cases, one button each. */
  myCasesTitle: (total: number, page: number, pages: number) =>
    `${bold(`Your named cases (${total})`)}${pages > 1 ? ` · page ${page} of ${pages}` : ''}\n\nTap a case to see its status and history.`,
  myCasesEmpty:
    'You have no cases sent with your name. Anonymous cases are never listed here: check them with their access key.',
  /** After the "case sent" message, carrying the menu under the chat. */
  menuAfterSent: 'Use the menu below for a new case or to check one.',
  privacy: (contact: string, group = false) =>
    `${bold('Privacy notice')}\n\n` +
    `${bold('Named cases:')} the bot stores your Telegram id, chat id, username and display name with the time you sent the case, so the team can see who wrote and the bot can send you updates.\n\n` +
    `${bold('Anonymous cases:')} the bot stores only the case itself and the date. No Telegram id, chat id, username, name or time of day is stored or logged for an anonymous case or anything you add to it. The team receives an anonymous case, and anything you add to it, as soon as you send it. Your writing style, small details, a very small department or the moment a message arrives can still identify you.\n\n` +
    `${bold('Who reads what:')} ideas and feedback go to ${audience.team}, in its team chat. ` +
    (group
      ? `Cases about working with someone and compliance concerns go only to ${audience.sensitiveGroup}, or to each of them by private message if that group is not available; nothing of them appears in the team chat. If you choose "UzSU Global only", the case goes only to ${audience.global}, by private message.\n\n`
      : `Cases about working with someone and compliance concerns go only to ${audience.sensitive}, each by private message; nothing of them appears in the team chat. If you choose "UzSU Global only", the case goes only to ${audience.global}.\n\n`) +
    'Your access key is stored only as a one-way hash. Daily limits are counted in memory and never saved.\n\n' +
    `${bold('Retention:')} closed cases (implemented, declined or withdrawn) are deleted 12 months after closing, with their history. Messages in Telegram, such as the case cards and notices in the team chat${group ? ', in the confidential group' : ''} and in the reviewers’ private chats, are generally not removed by the bot; the team chat admins and the reviewers clear them.\n\n` +
    `${bold('Deletion requests and questions:')} ${esc(contact)}`,
};

/** Short answers to a tapped button (plain text). */
export const toast = {
  staleStep: 'That step expired, starting fresh',
  staleView: 'That view expired. Please send your key again',
  nothingToCancel: 'Nothing to cancel',
  caseNotFound: 'Case not found',
};

/** "Result" for an implemented case, "Reason" for a declined one. */
const closingLabel = (status: CaseStatus) => (status === 'IMPLEMENTED' ? 'Result' : 'Reason');

/** One line of history: line breaks in member or reviewer text become spaces. */
function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ');
}

export const push = {
  statusChanged: (reference: string, status: CaseStatus, text: string | null) => {
    let out = `Update on your case ${caseLink(reference)}: the status is now ${bold(statusText(status))}.`;
    if (text) out += `\n\n${bold(`${closingLabel(status)}:`)}\n${quote(text)}`;
    return `${out}\n\n${SIGNATURE}`;
  },
  publicReply: (reference: string, text: string) =>
    `Reply on your case ${caseLink(reference)}:\n\n${quote(text)}\n\n${SIGNATURE}`,
  /** Several updates on one case in one message: a header, one block per update, the signature. */
  updates: (reference: string, blocks: string[]) =>
    [`Updates on your case ${caseLink(reference)}:`, ...blocks, SIGNATURE].join('\n\n'),
  statusBlock: (status: CaseStatus, text: string | null) =>
    `• Status: ${statusText(status)}` + (text ? `\n\n${closingLabel(status)}:\n${quote(text)}` : ''),
  replyBlock: (text: string) => `• Reply:\n${quote(text)}`,
};

/** Shared by every forced-reply prompt; used to recognise a stale prompt. */
export const PROMPT_MARKER = 'reply to this message with';


export const reviewer = {
  fallbackName: 'Reviewer',
  notAuthorized: 'You are not authorized to act on this case.',
  staleCard: 'This card was posted again. Use the newest card.',
  caseClosed: 'This case is closed.',
  notForward: 'The case is already at or past that status.',
  caseMissing: 'Case not found.',
  statusSet: (status: CaseStatus) => `Status set to ${statusText(status)}.`,
  promptResult: (reference: string, target?: RefTarget) =>
    `${PROMPT_MARKER} the result for ${caseRef(reference, target)}. The submitter will see it.`,
  promptReason: (reference: string, target?: RefTarget) =>
    `${PROMPT_MARKER} the reason for declining ${caseRef(reference, target)}. The submitter will see it.`,
  promptReply: (reference: string, target?: RefTarget) =>
    `${PROMPT_MARKER} the public reply for ${caseRef(reference, target)}. The submitter will see it, signed "${SIGNATURE}".`,
  promptNote: (reference: string, target?: RefTarget) =>
    `${PROMPT_MARKER} the internal note for ${caseRef(reference, target)}. The submitter never sees it.`,
  /** A prompt on its own, in a reviewer's private chat. */
  capitalized: (prompt: string) => prompt.charAt(0).toUpperCase() + prompt.slice(1),
  relayStatus: (name: string, reference: string, status: CaseStatus, target?: RefTarget) =>
    `${esc(name)} set ${caseRef(reference, target)} to ${bold(statusText(status))}.`,
  relayReply: (name: string, reference: string, text: string, target?: RefTarget) =>
    `${esc(name)} posted a public reply on ${caseRef(reference, target)}:\n\n${esc(text)}`,
  relayNote: (name: string, reference: string, text: string, target?: RefTarget) =>
    `${esc(name)} added an internal note on ${caseRef(reference, target)}:\n\n${esc(text)}`,
  promptSent: 'Reply to the bot’s message to continue.',
  /** Toast on a team card's text button: the prompt is under the card in the topic (plain text). */
  promptInTopic: 'Reply to the bot’s message in the topic.',
  /** Toast when the prompt could not be posted in the topic (plain text). */
  promptFailed: 'The prompt could not be posted. Press the button again.',
  /** A prompt in the team topic: a text mention of the manager who pressed the button, then the prompt. */
  topicPrompt: (userId: number, name: string, prompt: string) => `<a href="tg://user?id=${userId}">${esc(name)}</a>, ${prompt}`,
  /** Alert when the bot cannot write to a manager who never started it (plain text). */
  startBotFirst: (username: string) => `Open @${username} and press Start first`,
  /** Saved, but Telegram refused the card edit; the batch retries it (plain text, also a toast). */
  cardBehind: 'Saved. The card will update shortly.',
  saved: 'Saved. The card shows it.',
  /** Shown for a few seconds after an answer to a prompt is saved and the card shows it. */
  answerSaved: (action: 'impl' | 'decl' | 'reply' | 'note', reference: string, target?: RefTarget) =>
    action === 'reply'
      ? `Public reply saved on ${caseRef(reference, target)}.`
      : action === 'note'
        ? `Internal note saved on ${caseRef(reference, target)}.`
        : `Marked ${statusText(action === 'impl' ? 'IMPLEMENTED' : 'DECLINED')} on ${caseRef(reference, target)}.`,
  /** The same reply or note was just saved by the same reviewer; the repeat is dropped. */
  alreadySaved: 'Already saved.',
  promptExpired: 'This prompt has expired. Press the button on the case card again.',
  textRequired: 'Please reply with text.',
  textTooLong: `Please keep it under ${MAX_REVIEWER_TEXT} characters and reply again.`,
  useButtons: 'Use the buttons under the case to reply or add a note.',
  caseUsage: 'Usage: /case UZ-XXXX',
  /** A bare /case in the topic: after the mention of the manager who sent it. */
  casePromptTopic: 'reply with the case reference, for example UZ-XXXX.',
  /** A bare /case in a reviewer's private chat. */
  casePromptDm: 'Send the case reference, for example UZ-XXXX.',
  casePromptExpired: 'This prompt has expired. Send /case again.',
  caseNotHere: 'No case with that reference is available here.',
  /**
   * Sent by private message to each sensitive reviewer once per episode in
   * which the confidential group fails its membership check.
   */
  groupGuardWarning:
    'The confidential group has members other than the three reviewers; confidential cases go by private message until this is fixed.',
  /** Toast on a text action in the confidential group while it fails its membership check (plain text). */
  groupUnsafe: 'The confidential group has other members right now. The case was sent to your private chat with the bot.',
  additionNamed: (reference: string, when: string, text: string, target?: RefTarget) =>
    `Added detail on ${caseRef(reference, target)} (${when}):\n\n${esc(text)}`,
  additionAnonymous: (reference: string, date: string, text: string, target?: RefTarget) =>
    `Added detail on ${caseRef(reference, target)} (anonymous, ${date}):\n\n${esc(text)}`,
  withdrawnNotice: (reference: string, target?: RefTarget) => `${caseRef(reference, target)} was withdrawn by the submitter.`,
  card: {
    header: (reference: string, kind: string, target?: RefTarget) => `${caseRef(reference, target)} | ${bold(esc(kind))}`,
    department: 'Department',
    region: 'Region',
    sentTo: 'Sent to',
    status: 'Status',
    from: 'From',
    anonymous: (date: string) => `Anonymous, submitted on ${date}`,
    named: (name: string, username: string | null, when: string) =>
      `${esc(name)}${username ? ` (@${esc(username)})` : ''}, submitted ${when} (Berlin time)`,
    problem: 'Problem',
    solution: 'Proposed solution',
    message: 'Message',
    situation: 'Situation',
    concern: 'Concern',
    result: 'Result',
    reason: 'Reason',
    publicReplies: 'Public replies',
    internalNotes: 'Internal notes',
    entry: (date: string, name: string, text: string) => `<i>${date}, ${esc(name)}:</i> ${esc(text)}`,
    earlierNotes: (n: number) => `<i>(${n} earlier ${n === 1 ? 'note' : 'notes'})</i>`,
    earlierReplies: (n: number) => `<i>(${n} earlier ${n === 1 ? 'reply' : 'replies'})</i>`,
    shortened: '<i>(shortened)</i>',
    lastAction: (action: string, by: string) => `<i>Last action: ${esc(action)} by ${esc(by)}</i>`,
    actionReply: 'Public reply',
    actionNote: 'Internal note',
    actionAddition: 'Detail added',
    bySubmitter: 'the submitter',
  },
};
