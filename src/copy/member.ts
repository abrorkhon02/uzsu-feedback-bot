import type { CaseStatus } from '../domain/domain.types';
import { bold, caseLink, code, escapeHtml as esc, quote } from '../text';
import { DAILY_CASE_LIMIT, MAX_MEMBER_TEXT } from '../domain/limits';
import { audience, closingLabel, groupFallback, SIGNATURE, statusText } from './common';

export const member = {
  intro:
    'Send ideas, feedback and concerns to UzSU Germany, with your name or anonymously.\n' +
    'Each case gets a private key, so you can follow it and read the team’s replies.',
  step: (n: number, total: number) => `<i>Step ${n} of ${total}</i>`,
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
  dailyCapReached: 'The bot has reached its limit of submissions for today. Please try again tomorrow.',
  sendFailed: 'Sorry, the case could not be saved. Please try again in a few minutes.',
  askKey: `Send your private access key, for example ${code('K7QF-2M9X-H4TR-8WPD')}.`,
  keyNotFound: 'No case matches this key. Check it and send it again.',
  repliesTitle: bold(`💬 Replies from the ${SIGNATURE}`),
  /** One reply: a blockquote holding the text and, on its last line, the date in italics. */
  replyEntry: (date: string, text: string) => `<blockquote>${esc(text)}\n<i>${esc(date)}</i></blockquote>`,
  statusHeader: (reference: string) => `${bold('Case')} ${caseLink(reference)}`,
  promptAddition: 'Write the detail you want to add.',
  additionSaved: 'Your detail was added to the case.',
  additionLimited: (max: number) => `You can add up to ${max} details to a case per day. Please try again tomorrow.`,
  history: {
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
  myCasesTitle: (total: number, page: number, pages: number) =>
    `${bold(`Your named cases (${total})`)}${pages > 1 ? ` · page ${page} of ${pages}` : ''}\n\nTap a case to see its status and history.`,
  myCasesEmpty:
    'You have no cases sent with your name. Anonymous cases are never listed here: check them with their access key.',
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

export const toast = {
  staleStep: 'That step expired, starting fresh',
  staleView: 'That view expired. Please send your key again',
  nothingToCancel: 'Nothing to cancel',
  caseNotFound: 'Case not found',
};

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
  updates: (reference: string, blocks: string[]) =>
    [`Updates on your case ${caseLink(reference)}:`, ...blocks, SIGNATURE].join('\n\n'),
  statusBlock: (status: CaseStatus, text: string | null) =>
    `• Status: ${statusText(status)}` + (text ? `\n\n${closingLabel(status)}:\n${quote(text)}` : ''),
  replyBlock: (text: string) => `• Reply:\n${quote(text)}`,
};
