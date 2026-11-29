import { findDepartment, GLOBAL_ROUTE, TEAM_ROUTE, type RoutingConfig } from '../config';
import { caseKindLabel, field, reviewer, routeLabel, statusText } from '../copy';
import { readableDate, readableDateTime, shortDate } from '../domain/dates';
import type { CaseEventRecord, CaseRecord } from '../domain/types';
import { bold, escapeHtml as esc, ON_CARD, TELEGRAM_MAX_TEXT, visibleLength, type RefTarget } from '../text';

/**
 * The reviewer card: the record of a case in Telegram. It shows the
 * department and region (or who the confidential case was sent to), the
 * status, the submitter, the text, the closing result or reason, every
 * public reply and internal note with the reviewer's name, and the last
 * action. It stays within Telegram's limit: the oldest notes go first, then
 * the oldest replies, then the text is shortened.
 */
export function renderCard(
  record: CaseRecord,
  events: CaseEventRecord[],
  routing: RoutingConfig,
  currentYear: number,
  // The reference is plain on the card itself; a read-only copy in a private chat links it.
  target: RefTarget = ON_CARD,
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
      // The database allows only the sensitive and global routes here.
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
  while (visibleLength(html) > TELEGRAM_MAX_TEXT && skipNotes < notes.length) html = build(++skipNotes, skipReplies, textMax);
  while (visibleLength(html) > TELEGRAM_MAX_TEXT && skipReplies < replies.length) html = build(skipNotes, ++skipReplies, textMax);
  textMax = 1000;
  while (visibleLength(html) > TELEGRAM_MAX_TEXT && textMax > 50) {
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
