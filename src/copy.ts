// All member-facing and reviewer-facing text. Translation later is a change
// to this module only.
//
// Messages are sent in Telegram's HTML parse mode. Static strings here are
// HTML-safe; every function escapes the values it is given, so member and
// reviewer input is never interpreted as markup. Callback toasts
// (answerCallbackQuery) are plain text and must not contain markup.

import type { CaseStatus, CaseType, Sentiment } from './domain/types';
import { bold, code, escapeHtml as esc } from './text';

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
  team: 'the UzSU Germany leadership team',
  sensitive: 'the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson',
  global: 'the UzSU Global Chairperson',
};

/** "Seen by" in the preview. */
export const seenBy = {
  team: audience.team,
  sensitive: `only ${audience.sensitive}`,
  global: `only ${audience.global}`,
};

export const routeLabel = {
  sensitive: 'Secretary-General, Deputy Secretary-General and UzSU Global Chairperson',
  global: 'UzSU Global Chairperson',
};

/** The persistent menu under the private chat (reply keyboard). */
export const menu = {
  newCase: '📝 New case',
  checkCase: '🔍 Check a case',
  privacy: '🔒 Privacy',
};

export const buttons = {
  typeIdea: memberTypeLabel.IDEA,
  typeFeedback: memberTypeLabel.FEEDBACK,
  typePerson: memberTypeLabel.PERSON,
  typeCompliance: memberTypeLabel.COMPLIANCE,
  routeSensitive: 'Send to the designated reviewers',
  routeGlobal: 'Send to UzSU Global instead',
  anonymous: 'Anonymous',
  named: 'With my name',
  understood: 'I understand, continue',
  positive: 'Positive',
  negative: 'Negative',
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
};

/** Commands shown in the private chat's command menu. */
export const memberCommands = [
  { command: 'new', description: 'Send a new case' },
  { command: 'status', description: 'Check a case with your access key' },
  { command: 'privacy', description: 'What is stored and who reads it' },
  { command: 'myid', description: 'Show your Telegram id' },
  { command: 'cancel', description: 'Cancel what you are doing' },
];

/** The bot's profile texts (plain text, set through the Bot API). */
export const profile = {
  shortDescription: 'Send ideas, feedback and concerns to UzSU Germany, named or anonymous.',
  description:
    'Send ideas, feedback and concerns to UzSU Germany, with your name or anonymously.\n' +
    'Anonymous means the team is never told who sent it.\n' +
    '/privacy explains what is stored and who reads what.',
};

export const member = {
  intro:
    'Send ideas, feedback and concerns to UzSU Germany, with your name or anonymously.\n' +
    'Each case gets a private key, so you can follow it and read the team’s replies.',
  step: (n: number, total: number) => `<i>Step ${n} of ${total}</i>`,
  chooseType: 'What would you like to send?',
  chooseDepartment: 'Which department is it about?',
  teamHint:
    'Visible to the UzSU Germany leadership team. For something about a specific person, choose Working with someone instead.',
  chooseRegion: 'Which region?',
  chooseRoute:
    `Cases like this go only to ${audience.sensitive}, each by private message. Nothing of them appears in the team chat.\n\n` +
    `If the case involves the Secretary-General or the Deputy Secretary-General, choose "Send to UzSU Global instead": then it goes only to ${audience.global}.`,
  myId: (id: number) =>
    `Your Telegram id is ${code(String(id))}.\nIf you are to review cases, send it to the bot administrator. The bot does not store it.`,
  chooseIdentity: 'Send it with your name, or anonymously?',
  anonymityNotice:
    `${bold('Anonymous case: what this means')}\n\n` +
    '• Your Telegram account, name, username and the time you send are not stored with the case. It is stored with the date only.\n' +
    '• The team receives your case as soon as you send it. Your writing style, small details in your text, a very small department, or the moment your message arrives can still identify you. Leave out details you do not want to share.\n' +
    '• The people who operate the server are trusted not to change the bot to record more.\n' +
    '• You will not receive messages about this case. Check it yourself with /status and the private key you get after sending.',
  chooseSentiment: 'Is your feedback positive or negative?',
  promptProblem: 'Describe the problem your idea solves.',
  promptSolution: 'Now describe your proposed solution.',
  promptFeedback: 'Write your feedback.',
  promptPerson:
    'Describe the situation: what happened and what you would like to change. Describe the situation, not the person.',
  promptCompliance:
    'Describe the concern: for example money, data protection, safety, a conflict of interest, statute or election rules, or misuse of the UzSU name.',
  lengthHint: `Text only, up to ${MAX_MEMBER_TEXT} characters.`,
  textTooLong: (max: number) => `That is too long. Please keep it under ${max} characters and send it again.`,
  textEmpty: 'Please send some text.',
  previewTitle: bold('Please check your case before sending:'),
  sentAnonymous: (reference: string, key: string) =>
    `Your anonymous case ${code(reference)} was sent.\n\n` +
    `${bold('Your private access key:')}\n${code(key)}\n\n` +
    'Save this key now. It is shown only once and only you know it. The team cannot recover it.\n\n' +
    'You will not receive updates for an anonymous case. Send the key here, or use /status, to read the status and the team’s replies.',
  sentNamed: (reference: string, key: string) =>
    `Your case ${code(reference)} was sent.\n\n` +
    `${bold('Your private access key:')}\n${code(key)}\n\n` +
    'Save this key. It is shown only once. You will receive updates here, and you can also send the key to check the case.',
  cancelled: 'Cancelled. Nothing was sent.',
  rateLimited: `You have reached the limit of ${DAILY_CASE_LIMIT} new cases per day. Please try again tomorrow.`,
  sendFailed: 'Sorry, the case could not be saved. Please try again in a few minutes.',
  askKey: `Send your private access key, for example ${code('K7QF-2M9X-H4TR-8WPD')}.`,
  keyNotFound: 'No case matches this key. Check it and send it again.',
  statusHeader: (reference: string) => `${bold('Case')} ${code(reference)}`,
  promptAddition: 'Write the detail you want to add.',
  additionSaved: 'Your detail was added to the case.',
  history: {
    statusChanged: (date: string, status: CaseStatus, text: string | null) => {
      const head = `${date}: ${statusLabel[status]}`;
      if (!text) return head;
      return `${head}, ${status === 'IMPLEMENTED' ? 'result' : 'reason'}: ${esc(oneLine(text))}`;
    },
    publicReply: (date: string, text: string) => `${date}: Reply from the ${SIGNATURE}: ${esc(oneLine(text))}`,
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
  privacy: (contact: string) =>
    `${bold('Privacy notice')}\n\n` +
    `${bold('Named cases:')} the bot stores your Telegram id, chat id, username and display name with the time you sent the case, so the team can see who wrote and the bot can send you updates.\n\n` +
    `${bold('Anonymous cases:')} the bot stores only the case itself and the date. No Telegram id, chat id, username, name or time of day is stored or logged for an anonymous case or anything you add to it. The team receives an anonymous case, and anything you add to it, as soon as you send it. Your writing style, small details, a very small department or the moment a message arrives can still identify you.\n\n` +
    `${bold('Who reads what:')} ideas and feedback go to ${audience.team}, in its team chat. Cases about working with someone and compliance concerns go only to ${audience.sensitive}, each by private message; nothing of them appears in the team chat. If you choose "Send to UzSU Global instead", the case goes only to ${audience.global}.\n\n` +
    'Your access key is stored only as a one-way hash. Daily limits are counted in memory and never saved.\n\n' +
    `${bold('Retention:')} closed cases (implemented, declined or withdrawn) are deleted 12 months after closing, with their history. Messages in Telegram, such as the case cards and notices in the team chat and in the reviewers’ private chats, are generally not removed by the bot; the team chat admins and the reviewers clear them.\n\n` +
    `${bold('Deletion requests and questions:')} ${esc(contact)}`,
};

/** Short answers to a tapped button (plain text). */
export const toast = {
  staleStep: 'That step expired, starting fresh',
  staleView: 'That view expired. Please send your key again',
  nothingToCancel: 'Nothing to cancel',
};

/** One line of history: line breaks in member or reviewer text become spaces. */
function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, ' ');
}

export const push = {
  statusChanged: (reference: string, status: CaseStatus, text: string | null) => {
    let out = `Update on your case ${code(reference)}: the status is now ${bold(statusLabel[status])}.`;
    if (text) {
      const label = status === 'IMPLEMENTED' ? 'Result' : 'Reason';
      out += `\n\n${bold(`${label}:`)}\n${esc(text)}`;
    }
    return `${out}\n\n${SIGNATURE}`;
  },
  publicReply: (reference: string, text: string) =>
    `Reply on your case ${code(reference)}:\n\n${esc(text)}\n\n${SIGNATURE}`,
};

/** Shared by every forced-reply prompt; used to recognise a stale prompt. */
export const PROMPT_MARKER = 'reply to this message with';

/** A mention that opens the selective forced reply for one user. */
export const mention = (userId: number, name: string) => `<a href="tg://user?id=${userId}">${esc(name)}</a>`;

export const reviewer = {
  fallbackName: 'Reviewer',
  notAuthorized: 'You are not authorized to act on this case.',
  caseClosed: 'This case is closed.',
  notForward: 'The case is already at or past that status.',
  caseMissing: 'Case not found.',
  statusSet: (status: CaseStatus) => `Status set to ${statusLabel[status]}.`,
  promptResult: (reference: string) =>
    `${PROMPT_MARKER} the result for ${code(reference)}. The submitter will see it.`,
  promptReason: (reference: string) =>
    `${PROMPT_MARKER} the reason for declining ${code(reference)}. The submitter will see it.`,
  promptReply: (reference: string) =>
    `${PROMPT_MARKER} the public reply for ${code(reference)}. The submitter will see it, signed "${SIGNATURE}".`,
  promptNote: (reference: string) =>
    `${PROMPT_MARKER} the internal note for ${code(reference)}. The submitter never sees it.`,
  /** Puts a mention of the presser in front of a prompt. */
  addressed: (mentionHtml: string, prompt: string) => `${mentionHtml}, ${prompt}`,
  /** A prompt on its own, in a reviewer's private chat. */
  capitalized: (prompt: string) => prompt.charAt(0).toUpperCase() + prompt.slice(1),
  relayStatus: (name: string, reference: string, status: CaseStatus) =>
    `${esc(name)} set ${code(reference)} to ${bold(statusLabel[status])}.`,
  relayReply: (name: string, reference: string, text: string) =>
    `${esc(name)} posted a public reply on ${code(reference)}:\n\n${esc(text)}`,
  relayNote: (name: string, reference: string, text: string) =>
    `${esc(name)} added an internal note on ${code(reference)}:\n\n${esc(text)}`,
  promptSent: 'Reply to the bot’s message to continue.',
  saved: 'Saved. The card shows it.',
  promptExpired: 'This prompt has expired. Press the button on the case card again.',
  textRequired: 'Please reply with text.',
  textTooLong: `Please keep it under ${MAX_REVIEWER_TEXT} characters and reply again.`,
  useButtons: 'Use the buttons under the case to reply or add a note.',
  anonymousSender: 'Please act from your own account, not as an anonymous admin.',
  caseUsage: 'Usage: /case UZ-XXXX',
  caseNotHere: 'No case with that reference is available here.',
  additionNamed: (reference: string, when: string, text: string) =>
    `Added detail on ${code(reference)} (${when}):\n\n${esc(text)}`,
  additionAnonymous: (reference: string, date: string, text: string) =>
    `Added detail on ${code(reference)} (anonymous, ${date}):\n\n${esc(text)}`,
  withdrawnNotice: (reference: string) => `${code(reference)} was withdrawn by the submitter.`,
  card: {
    header: (reference: string, kind: string) => `${code(reference)} | ${bold(esc(kind))}`,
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
