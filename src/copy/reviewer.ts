import type { CaseStatus } from '../domain/domain.types';
import { bold, caseRef, escapeHtml as esc } from '../text';
import type { RefTarget } from '../text.types';
import { MAX_REVIEWER_TEXT } from '../domain/limits';
import { PROMPT_MARKER, SIGNATURE, statusText } from './common';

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
  capitalized: (prompt: string) => prompt.charAt(0).toUpperCase() + prompt.slice(1),
  relayStatus: (name: string, reference: string, status: CaseStatus, target?: RefTarget) =>
    `${esc(name)} set ${caseRef(reference, target)} to ${bold(statusText(status))}.`,
  relayReply: (name: string, reference: string, text: string, target?: RefTarget) =>
    `${esc(name)} posted a public reply on ${caseRef(reference, target)}:\n\n${esc(text)}`,
  relayNote: (name: string, reference: string, text: string, target?: RefTarget) =>
    `${esc(name)} added an internal note on ${caseRef(reference, target)}:\n\n${esc(text)}`,
  promptSent: 'Reply to the bot’s message to continue.',
  promptInTopic: 'Reply to the bot’s message in the topic.',
  promptFailed: 'The prompt could not be posted. Press the button again.',
  topicPrompt: (userId: number, name: string, prompt: string) => `<a href="tg://user?id=${userId}">${esc(name)}</a>, ${prompt}`,
  startBotFirst: (username: string) => `Open @${username} and press Start first`,
  cardBehind: 'Saved. The card will update shortly.',
  answerSaved: (action: 'impl' | 'decl' | 'reply' | 'note', reference: string, target?: RefTarget) =>
    action === 'reply'
      ? `Public reply saved on ${caseRef(reference, target)}.`
      : action === 'note'
        ? `Internal note saved on ${caseRef(reference, target)}.`
        : `Marked ${statusText(action === 'impl' ? 'IMPLEMENTED' : 'DECLINED')} on ${caseRef(reference, target)}.`,
  alreadySaved: 'Already saved.',
  promptExpired: 'This prompt has expired. Press the button on the case card again.',
  textRequired: 'Please reply with text.',
  textTooLong: `Please keep it under ${MAX_REVIEWER_TEXT} characters and reply again.`,
  useButtons: 'Use the buttons under the case to reply or add a note.',
  caseUsage: 'Usage: /case UZ-XXXX',
  casePromptTopic: 'reply with the case reference, for example UZ-XXXX.',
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
    lastAction: (action: string, by: string) => `<i>Last action: ${esc(action)} by ${esc(by)}</i>`,
    actionReply: 'Public reply',
    actionNote: 'Internal note',
    actionAddition: 'Detail added',
    bySubmitter: 'the submitter',
  },
};
