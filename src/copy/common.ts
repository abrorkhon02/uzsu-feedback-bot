// Messages use Telegram's HTML parse mode: static strings are HTML-safe and every function escapes
// the values it is given, so member and reviewer input is never read as markup. Callback toasts
// (answerCallbackQuery) are plain text and must not contain markup.

import type { CaseStatus, CaseType, Sentiment } from '../domain/domain.types';
import type { MemberDepartmentEntry, MemberDepartmentView } from './copy.types';
import { bold, escapeHtml as esc } from '../text';

export const SIGNATURE = 'UzSU Germany team';

export const typeLabel: Record<CaseType, string> = {
  IDEA: 'Idea',
  FEEDBACK: 'Feedback',
  PERSON: 'A situation involving someone',
  COMPLIANCE: 'Compliance concern',
};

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

export const statusEmoji: Record<CaseStatus, string> = {
  RECEIVED: '📥',
  SEEN: '👀',
  IN_PROGRESS: '🛠',
  IMPLEMENTED: '✅',
  DECLINED: '❌',
  WITHDRAWN: '↩️',
};

export const statusText = (status: CaseStatus) => `${statusEmoji[status]} ${statusLabel[status]}`;

export const sentimentLabel: Record<Sentiment, string> = {
  POSITIVE: 'Positive',
  NEGATIVE: 'Negative',
};

export function caseKindLabel(
  type: CaseType,
  sentiment: Sentiment | null | undefined,
  names: Record<CaseType, string> = typeLabel,
): string {
  return type === 'FEEDBACK' && sentiment
    ? `${names.FEEDBACK} (${sentimentLabel[sentiment].toLowerCase()})`
    : names[type];
}

export const field = (label: string, valueHtml: string) => `${bold(`${label}:`)} ${valueHtml}`;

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

export const audience = {
  team: esc('the UzSU Executives & Leadership Team'),
  sensitive: 'the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson',
  /** With a confidential group configured (routing.sensitive). */
  sensitiveGroup: 'a private group of the Secretary-General, the Deputy Secretary-General and the UzSU Global Chairperson',
  global: 'the UzSU Global Chairperson',
};

/** How a confidential case reaches its readers when the group cannot be used. */
export const groupFallback = 'by private message if that group is not available';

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

export const menu = {
  newCase: '📝 New case',
  checkCase: '🔍 Check a case',
  privacy: '🔒 Privacy',
  myCases: '📂 My cases',
};

const memberDepartments: Record<string, MemberDepartmentEntry> = {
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

export function memberDepartment(key: string, configLabel: string): MemberDepartmentView {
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
  seen: 'Seen',
  inProgress: 'In progress',
  implemented: 'Implemented',
  declined: 'Declined',
  reply: 'Reply',
  note: 'Note',
  copyKey: '📋 Copy key',
  myCase: (status: CaseStatus, reference: string, kind: string) =>
    `${statusEmoji[status]} ${reference} · ${kind} · ${statusLabel[status]}`,
  useKey: '🔑 Use an access key',
  previous: '◀ Prev',
  next: 'Next ▶',
};

export const closingLabel = (status: CaseStatus) => (status === 'IMPLEMENTED' ? 'Result' : 'Reason');

export const PROMPT_MARKER = 'reply to this message with';
