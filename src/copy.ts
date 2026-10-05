// All member-facing and reviewer-facing text. Translation later is a change
// to this module only. Messages are sent as plain text (no parse mode), so
// member input never needs escaping.

import type { CaseStatus, CaseType, Sentiment } from './domain/types';

export const MAX_MEMBER_TEXT = 1200;
export const MAX_REVIEWER_TEXT = 800;
export const DAILY_CASE_LIMIT = 5;
export const SIGNATURE = 'UzSU Germany team';

export const typeLabel: Record<CaseType, string> = {
  IDEA: 'Idea',
  FEEDBACK: 'Feedback',
  PERSON: 'A situation involving someone',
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
export function caseKindLabel(type: CaseType, sentiment: Sentiment | null | undefined): string {
  return type === 'FEEDBACK' && sentiment
    ? `${typeLabel.FEEDBACK} (${sentimentLabel[sentiment].toLowerCase()})`
    : typeLabel[type];
}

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
  sensitive: 'only the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson',
  global: 'only the UzSU Global Chairperson',
};

export const routeLabel = {
  sensitive: 'Secretary-General, Deputy Secretary-General and UzSU Global Chairperson',
  global: 'UzSU Global Chairperson',
};

export const buttons = {
  newCase: 'New case',
  checkCase: 'Check a case',
  privacy: 'Privacy',
  typeIdea: 'Idea',
  typeFeedback: 'Feedback',
  typePerson: 'A situation involving someone',
  typeCompliance: 'Compliance concern',
  routeSensitive: 'Send to the designated reviewers',
  routeGlobal: 'Send to UzSU Global instead',
  anonymous: 'Anonymous',
  named: 'With my name',
  understood: 'I understand, continue',
  positive: 'Positive',
  negative: 'Negative',
  send: 'Send',
  cancel: 'Cancel',
  addDetail: 'Add detail',
  withdraw: 'Withdraw case',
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

export const member = {
  start:
    'This bot sends your feedback, ideas and concerns to the UzSU Germany team, with your name or anonymously.\n' +
    'Each case gets a private key so you can follow it and read the team’s replies.',
  chooseType: 'What would you like to send?',
  chooseDepartment: `Which department is it about? Ideas and feedback are read by ${audience.team}.`,
  chooseRegion: 'Which region?',
  chooseRoute:
    `Cases like this go ${audience.sensitive}, each by private message. Nothing of them appears in the team chat.\n\n` +
    `If the case involves the Secretary-General or the Deputy Secretary-General, send it to UzSU Global instead: then it goes ${audience.global}.`,
  myId: (id: number) =>
    `Your Telegram id is ${id}.\nIf you are to review cases, send it to the bot administrator. The bot does not store it.`,
  chooseIdentity: 'Send it with your name, or anonymously?',
  anonymityNotice:
    'Anonymous case: what this means\n\n' +
    '• Your Telegram account, name, username and the time you send are not stored with the case. It is stored with the date only and reaches the team in an hourly batch.\n' +
    '• Your writing style, small details in your text, or a very small department can still identify you. Leave out details you do not want to share.\n' +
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
  previewTitle: 'Please check your case before sending:',
  sentAnonymous: (reference: string, key: string) =>
    `Your anonymous case ${reference} was sent.\n\n` +
    `Your private access key:\n${key}\n\n` +
    'Save this key now. It is shown only once and only you know it. The team cannot recover it.\n\n' +
    'You will not receive updates for an anonymous case. Use /status followed by your key to read the status and the team’s replies.',
  sentNamed: (reference: string, key: string) =>
    `Your case ${reference} was sent.\n\n` +
    `Your private access key:\n${key}\n\n` +
    'Save this key. It is shown only once. You will receive updates here, and you can also use /status followed by your key.',
  cancelled: 'Cancelled. Nothing was sent.',
  rateLimited: `You have reached the limit of ${DAILY_CASE_LIMIT} new cases per day. Please try again tomorrow.`,
  sendFailed: 'Sorry, the case could not be saved. Please try again in a few minutes.',
  askKey: 'Send your private access key, for example K7QF-2M9X-H4TR-8WPD.',
  keyNotFound: 'No case matches this key. Check the key and try again.',
  statusHeader: (reference: string) => `Case ${reference}`,
  promptAddition: 'Write the detail you want to add.',
  additionSaved: 'Your detail was added to the case.',
  additionSavedAnonymous: 'Your detail was added. It reaches the team in the next hourly batch.',
  statusExpired: 'This status view has expired. Send /status followed by your key again.',
  history: {
    statusChanged: (date: string, status: CaseStatus) =>
      `${date}: status changed to ${statusLabel[status]}.`,
    publicReply: (date: string) => `${date}: reply from the ${SIGNATURE}:`,
    addition: (date: string) => `${date}: you added:`,
    withdrawn: (date: string) => `${date}: you withdrew the case.`,
    withdrawalSuperseded: (date: string) =>
      `${date}: you asked to withdraw the case, but it had already been closed.`,
  },
  confirmWithdraw: 'Withdraw this case? The team will stop working on it. This cannot be undone.',
  withdrawn: 'The case was withdrawn.',
  withdrawalRequested:
    'Your withdrawal was recorded. It reaches the team in the next hourly batch.',
  withdrawalPendingLine: 'Withdrawal requested. It reaches the team in the next hourly batch.',
  caseClosed: 'This case is closed, so it can no longer be changed.',
  nonText:
    'Only text messages are accepted. Photos, files, voice messages and stickers can carry information that identifies you, so they are not accepted.',
  useButtons: 'Please use the buttons above, or send /start to begin again.',
  expiredButton: 'This button has expired. Send /start to begin again.',
  idleHint: 'Send /start to send a new case, or /status followed by your key to check one.',
  privacy: (contact: string) =>
    'Privacy notice\n\n' +
    'Named cases: the bot stores your Telegram id, chat id, username and display name with the time you sent the case, so the team can see who wrote and the bot can send you updates.\n\n' +
    'Anonymous cases: the bot stores only the case itself and the date. No Telegram id, chat id, username, name or time of day is stored or logged for an anonymous case or anything you add to it. The team receives anonymous cases in an hourly batch. Your writing style and small details can still identify you.\n\n' +
    `Who reads what: ideas and feedback go to ${audience.team}, in its team chat. Cases about a situation involving someone and compliance concerns go ${audience.sensitive}, each by private message; nothing of them appears in the team chat. If you choose "Send to UzSU Global instead", the case goes ${audience.global}.\n\n` +
    'Your access key is stored only as a one-way hash. Daily limits are counted in memory and never saved.\n\n' +
    'Retention: closed cases (implemented, declined or withdrawn) are deleted 12 months after closing, with their history. Messages in Telegram, such as the case cards, prompts and notices in the team chat and in the reviewers’ private chats, are generally not removed by the bot; the team chat admins and the reviewers clear them.\n\n' +
    `Deletion requests and questions: ${contact}`,
};

export const push = {
  statusChanged: (reference: string, status: CaseStatus, text: string | null) => {
    let out = `Update on your case ${reference}: the status is now ${statusLabel[status]}.`;
    if (text) {
      const label = status === 'IMPLEMENTED' ? 'Result' : 'Reason';
      out += `\n\n${label}:\n${text}`;
    }
    return `${out}\n\n${SIGNATURE}`;
  },
  publicReply: (reference: string, text: string) =>
    `Reply on your case ${reference}:\n\n${text}\n\n${SIGNATURE}`,
};

/** Shared by every forced-reply prompt; used to recognise a stale prompt. */
export const PROMPT_MARKER = 'reply to this message with';

export const reviewer = {
  fallbackName: 'Reviewer',
  notAuthorized: 'You are not authorized to act on this case.',
  caseClosed: 'This case is closed.',
  notForward: 'The case is already at or past that status.',
  caseMissing: 'Case not found.',
  statusSet: (status: CaseStatus) => `Status set to ${statusLabel[status]}.`,
  promptResult: (reference: string) =>
    `${PROMPT_MARKER} the result for ${reference}. The submitter will see it.`,
  promptReason: (reference: string) =>
    `${PROMPT_MARKER} the reason for declining ${reference}. The submitter will see it.`,
  promptReply: (reference: string) =>
    `${PROMPT_MARKER} the public reply for ${reference}. The submitter will see it, signed "${SIGNATURE}".`,
  promptNote: (reference: string) =>
    `${PROMPT_MARKER} the internal note for ${reference}. The submitter never sees it.`,
  /** Puts the presser's name in front of a prompt. */
  addressed: (name: string, prompt: string) => `${name}, ${prompt}`,
  /** A prompt on its own, in a reviewer's private chat. */
  capitalized: (prompt: string) => prompt.charAt(0).toUpperCase() + prompt.slice(1),
  relayStatus: (name: string, reference: string, status: CaseStatus) =>
    `${name} set ${reference} to ${statusLabel[status]}.`,
  relayReply: (name: string, reference: string, text: string) =>
    `${name} posted a public reply on ${reference}:\n\n${text}`,
  relayNote: (name: string, reference: string, text: string) =>
    `${name} added an internal note on ${reference}:\n\n${text}`,
  promptSent: 'Reply to the bot message in the chat.',
  promptExpired: 'This prompt has expired. Press the button on the case card again.',
  textRequired: 'Please reply with text.',
  textTooLong: `Please keep it under ${MAX_REVIEWER_TEXT} characters and reply again.`,
  replySent: (reference: string) => `Public reply saved for ${reference}.`,
  noteSaved: (reference: string) => `Internal note saved for ${reference}.`,
  statusDone: (reference: string, status: CaseStatus) =>
    `${reference} is now ${statusLabel[status]}.`,
  anonymousSender: 'Please act from your own account, not as an anonymous admin.',
  caseUsage: 'Usage: /case UZ-XXXX',
  caseNotHere: 'No case with that reference is available here.',
  additionNamed: (reference: string, when: string, text: string) =>
    `Added detail on ${reference} (${when}):\n\n${text}`,
  additionAnonymous: (reference: string, date: string, text: string) =>
    `Added detail on ${reference} (anonymous, ${date}):\n\n${text}`,
  withdrawnNotice: (reference: string) => `${reference} was withdrawn by the submitter.`,
  card: {
    header: (reference: string, kind: string) => `${reference} | ${kind}`,
    route: 'Route',
    anonymous: (date: string) => `Anonymous, submitted on ${date}`,
    named: (name: string, username: string | null, when: string) =>
      `From: ${name}${username ? ` (@${username})` : ''}, submitted ${when} (Berlin time)`,
    status: 'Status',
    problem: 'Problem',
    solution: 'Proposed solution',
    message: 'Message',
    situation: 'Situation',
    concern: 'Concern',
    result: 'Result',
    reason: 'Reason',
  },
};
