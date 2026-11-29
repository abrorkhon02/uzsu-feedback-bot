import { findDepartment, GLOBAL_ROUTE, TEAM_ROUTE } from '../config';
import { InlineKeyboard } from 'grammy';
import { readableDate, readableDateTime, shortDate } from '../domain/dates';
import type { CaseEventRecord, CaseRecord, ReviewerTargetStatus } from '../domain/domain.types';
import { availableReviewerTargets } from '../domain/status';
import { bold, escapeHtml as esc, ON_CARD, TELEGRAM_MAX_TEXT, visibleLength } from '../text';
import type { RefTarget } from '../text.types';
import type { RoutingConfig } from '../config.types';
import type { ReviewerAction } from './card.types';
import { buttons, caseKindLabel, field, routeLabel, statusText } from '../copy/common';
import { reviewer } from '../copy/reviewer';

export function renderCard(
  record: CaseRecord,
  events: CaseEventRecord[],
  routing: RoutingConfig,
  currentYear: number,
  // The reference is plain on the card itself; a read-only copy in a private chat links it.
  target: RefTarget = ON_CARD,
  maxLength = TELEGRAM_MAX_TEXT,
): string {
  const c = reviewer.card;
  const day = (e: CaseEventRecord) => shortDate(e.occurredOn, currentYear);
  const replies = events.filter((e) => e.kind === 'PUBLIC_REPLY');
  const notes = events.filter((e) => e.kind === 'INTERNAL_NOTE');

  const build = (skipNotes: number, skipReplies: number, textMax: number): string => {
    const clip = (text: string) => (text.length > textMax ? `${text.slice(0, textMax)}…` : text);
    const lines: string[] = [c.header(record.reference, caseKindLabel(record.type, record.sentiment), target)];
    if (record.routeKey === TEAM_ROUTE) {
      const dept = record.department ? findDepartment(routing, record.department) : undefined;
      lines.push(field(c.department, esc(dept?.label ?? record.department ?? '')));
      if (record.region) lines.push(field(c.region, esc(record.region)));
    } else {
      lines.push(field(c.sentTo, esc(record.routeKey === GLOBAL_ROUTE ? routeLabel.global : routeLabel.sensitive)));
    }
    lines.push(field(c.status, bold(statusText(record.status))));
    if (record.anonymous || !record.submitter || !record.submittedAt) {
      lines.push(field(c.from, c.anonymous(readableDate(record.submittedOn))));
    } else {
      lines.push(
        field(c.from, c.named(record.submitter.displayName, record.submitter.username, readableDateTime(record.submittedAt))),
      );
    }

    const bodyLabel =
      record.type === 'IDEA' ? c.problem : record.type === 'FEEDBACK' ? c.message : record.type === 'PERSON' ? c.situation : c.concern;
    lines.push('', bold(`${bodyLabel}:`), esc(clip(record.body)));
    if (record.solution) lines.push('', bold(`${c.solution}:`), esc(clip(record.solution)));

    const closing = [...events]
      .reverse()
      .find((e) => e.kind === 'STATUS_CHANGE' && (e.toStatus === 'IMPLEMENTED' || e.toStatus === 'DECLINED'));
    if (closing?.text && closing.toStatus === record.status) {
      lines.push('', bold(`${record.status === 'IMPLEMENTED' ? c.result : c.reason}:`), esc(clip(closing.text)));
    }

    if (replies.length > 0) {
      lines.push('', bold(`${c.publicReplies}:`));
      if (skipReplies > 0) lines.push(c.earlierReplies(skipReplies));
      for (const e of replies.slice(skipReplies)) lines.push(c.entry(day(e), e.actorName ?? reviewer.fallbackName, clip(e.text ?? '')));
    }
    if (notes.length > 0) {
      lines.push('', bold(`${c.internalNotes}:`));
      if (skipNotes > 0) lines.push(c.earlierNotes(skipNotes));
      for (const e of notes.slice(skipNotes)) lines.push(c.entry(day(e), e.actorName ?? reviewer.fallbackName, clip(e.text ?? '')));
    }

    const last = events[events.length - 1];
    if (last) lines.push('', c.lastAction(actionLabel(last), last.actorName ?? c.bySubmitter));
    return lines.join('\n');
  };

  let skipNotes = 0;
  let skipReplies = 0;
  let textMax = Number.POSITIVE_INFINITY;
  let html = build(skipNotes, skipReplies, textMax);
  while (visibleLength(html) > maxLength && skipNotes < notes.length) html = build(++skipNotes, skipReplies, textMax);
  while (visibleLength(html) > maxLength && skipReplies < replies.length) html = build(skipNotes, ++skipReplies, textMax);
  textMax = 1000;
  while (visibleLength(html) > maxLength && textMax > 50) {
    html = build(skipNotes, skipReplies, textMax);
    textMax = Math.floor(textMax / 2);
  }
  return html;
}

function actionLabel(event: CaseEventRecord): string {
  const c = reviewer.card;
  switch (event.kind) {
    case 'STATUS_CHANGE':
      return event.toStatus ? statusText(event.toStatus) : c.actionReply;
    case 'PUBLIC_REPLY':
      return c.actionReply;
    case 'INTERNAL_NOTE':
      return c.actionNote;
    case 'SUBMITTER_ADDITION':
      return c.actionAddition;
    case 'WITHDRAWN':
      return statusText('WITHDRAWN');
  }
}

export const REVIEWER_ACTIONS = {
  seen: 'SEEN',
  prog: 'IN_PROGRESS',
  impl: 'IMPLEMENTED',
  decl: 'DECLINED',
  reply: 'REPLY',
  note: 'NOTE',
} as const satisfies Record<ReviewerAction, string>;

const ACTION_FOR_TARGET: Record<ReviewerTargetStatus, ReviewerAction> = {
  SEEN: 'seen',
  IN_PROGRESS: 'prog',
  IMPLEMENTED: 'impl',
  DECLINED: 'decl',
};

const BUTTON_FOR_TARGET: Record<ReviewerTargetStatus, string> = {
  SEEN: buttons.seen,
  IN_PROGRESS: buttons.inProgress,
  IMPLEMENTED: buttons.implemented,
  DECLINED: buttons.declined,
};

export function cardKeyboard(record: CaseRecord): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  const targets = availableReviewerTargets(record.status);
  targets.forEach((target, index) => {
    keyboard.text(BUTTON_FOR_TARGET[target], `r:${ACTION_FOR_TARGET[target]}:${record.id}`);
    if (index % 2 === 1) keyboard.row();
  });
  if (targets.length % 2 === 1) keyboard.row();
  keyboard.text(buttons.reply, `r:reply:${record.id}`).text(buttons.note, `r:note:${record.id}`);
  return keyboard;
}

function additionText(record: CaseRecord, event: CaseEventRecord, target: RefTarget): string {
  return record.anonymous
    ? reviewer.additionAnonymous(record.reference, readableDate(event.occurredOn), event.text ?? '', target)
    : reviewer.additionNamed(
        record.reference,
        event.occurredAt ? readableDateTime(event.occurredAt) : readableDate(event.occurredOn),
        event.text ?? '',
        target,
      );
}

/** The text of a notice about `event`, sent as a reply to a card copy where `target` says. */
export function noticeText(record: CaseRecord, event: CaseEventRecord, target: RefTarget): string | null {
  const name = event.actorName ?? reviewer.fallbackName;
  switch (event.kind) {
    case 'SUBMITTER_ADDITION':
      return event.text ? additionText(record, event, target) : null;
    case 'WITHDRAWN':
      return reviewer.withdrawnNotice(record.reference, target);
    case 'STATUS_CHANGE':
      return event.toStatus ? reviewer.relayStatus(name, record.reference, event.toStatus, target) : null;
    case 'PUBLIC_REPLY':
      return reviewer.relayReply(name, record.reference, event.text ?? '', target);
    case 'INTERNAL_NOTE':
      return reviewer.relayNote(name, record.reference, event.text ?? '', target);
  }
}
