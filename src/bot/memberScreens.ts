import { randomBytes } from 'node:crypto';
import { InlineKeyboard, Keyboard } from 'grammy';
import { findDepartment, GLOBAL_ROUTE, SENSITIVE_ROUTE, TEAM_ROUTE } from '../config';
import type { RoutingConfig } from '../config.types';
import { readableDate, shortDate } from '../domain/dates';
import type { CaseEventRecord, CaseRecord, CaseType, SubmitterIdentity } from '../domain/domain.types';
import { isOpen } from '../domain/status';
import type { NamedCasesPage } from '../store/store.types';
import { bold, escapeHtml as esc, packBlocks } from '../text';
import type { BotContext, Draft, Step } from './context.types';
import type { BuilderStep, Screen } from './member.types';
import {
  buttons,
  caseKindLabel,
  field,
  labels,
  memberDepartment,
  memberTypeLabel,
  menu,
  routeLabel,
  seenBy,
  statusText,
} from '../copy/common';
import { member } from '../copy/member';

export const MY_CASES_PAGE = 10;

const BUILDER_STEPS: readonly Step[] = [
  'choose_type',
  'choose_department',
  'choose_region',
  'choose_route',
  'choose_identity',
  'confirm_anonymous',
  'choose_sentiment',
  'enter_body',
  'enter_solution',
  'preview',
];

export function isBuilderStep(step: Step): step is BuilderStep {
  return BUILDER_STEPS.includes(step);
}

export function menuKeyboard(): Keyboard {
  return new Keyboard()
    .text(menu.newCase)
    .text(menu.checkCase)
    .row()
    .text(menu.myCases)
    .text(menu.privacy)
    .resized()
    .persistent();
}

function bodyPrompt(type: CaseType): string {
  switch (type) {
    case 'IDEA':
      return member.promptProblem;
    case 'FEEDBACK':
      return member.promptFeedback;
    case 'PERSON':
      return member.promptPerson;
    case 'COMPLIANCE':
      return member.promptCompliance;
  }
}

export function namedIdentity(ctx: BotContext): SubmitterIdentity | null {
  const from = ctx.from;
  const chatId = ctx.chat?.id;
  if (!from || chatId === undefined) return null;
  const displayName = [from.first_name, from.last_name].filter(Boolean).join(' ').slice(0, 256);
  return { telegramUserId: from.id, chatId, username: from.username ?? null, displayName };
}

export function isDraftComplete(draft: Draft): draft is Draft & Required<Pick<Draft, 'type' | 'routeKey' | 'anonymous' | 'body'>> {
  if (!draft.type || !draft.routeKey || draft.anonymous === undefined || !draft.body) return false;
  if (draft.type === 'IDEA' && !draft.solution) return false;
  if (draft.type === 'FEEDBACK' && !draft.sentiment) return false;
  return true;
}

export function isTeamType(type: CaseType | undefined): boolean {
  return type === undefined || type === 'IDEA' || type === 'FEEDBACK';
}

function flowSteps(draft: Draft): BuilderStep[] {
  const type = draft.type;
  return [
    'choose_type',
    isTeamType(type) ? 'choose_department' : 'choose_route',
    'choose_identity',
    ...(type === 'FEEDBACK' ? (['choose_sentiment'] as const) : []),
    'enter_body',
    ...(type === undefined || type === 'IDEA' ? (['enter_solution'] as const) : []),
    'preview',
  ];
}

function stepLine(step: BuilderStep, draft: Draft): string {
  const flow = flowSteps(draft);
  const numbered = step === 'choose_region' ? 'choose_department' : step === 'confirm_anonymous' ? 'choose_identity' : step;
  return member.step(flow.indexOf(numbered) + 1, flow.length);
}

/** Builder buttons carry their flow's token, so a button from an earlier flow never acts on a later one. */
export function newDraftToken(): string {
  return randomBytes(4).toString('hex');
}

export const bound = (data: string, token: string | null) => `${data}#${token ?? ''}`;

export function backTo(routing: RoutingConfig, step: BuilderStep, draft: Draft): BuilderStep | null {
  switch (step) {
    case 'choose_type':
      return null;
    case 'choose_department':
    case 'choose_route':
      return 'choose_type';
    case 'choose_region':
      return 'choose_department';
    case 'choose_identity':
      if (draft.routeKey !== TEAM_ROUTE) return 'choose_route';
      return draft.department && findDepartment(routing, draft.department)?.regions ? 'choose_region' : 'choose_department';
    case 'confirm_anonymous':
    case 'choose_sentiment':
      return 'choose_identity';
    case 'enter_body':
      return draft.type === 'FEEDBACK' ? 'choose_sentiment' : 'choose_identity';
    case 'enter_solution':
      return 'enter_body';
    case 'preview':
      return draft.type === 'IDEA' ? 'enter_solution' : 'enter_body';
  }
}

function navRow(routing: RoutingConfig, keyboard: InlineKeyboard, step: BuilderStep, draft: Draft, token: string | null): InlineKeyboard {
  if ((keyboard.inline_keyboard.at(-1)?.length ?? 0) > 0) keyboard.row();
  if (backTo(routing, step, draft)) keyboard.text(buttons.back, bound('m:back', token));
  return keyboard.text(buttons.cancel, bound('m:cancel', token));
}

function memberRoute(routing: RoutingConfig, target: Pick<CaseRecord, 'routeKey' | 'department' | 'region'>): string {
  if (target.routeKey === SENSITIVE_ROUTE) return routeLabel.sensitiveMember;
  if (target.routeKey === GLOBAL_ROUTE) return routeLabel.global;
  if (target.routeKey !== TEAM_ROUTE) return target.routeKey;
  const name = target.department
    ? memberDepartment(target.department, findDepartment(routing, target.department)?.label ?? target.department).name
    : target.routeKey;
  return target.region ? `${name}, ${target.region}` : name;
}

function previewText(routing: RoutingConfig, draft: Draft): string {
  const d = draft as Draft & Required<Pick<Draft, 'type' | 'routeKey' | 'anonymous' | 'body'>>;
  const lines = [member.previewTitle, ''];
  lines.push(field(labels.type, esc(caseKindLabel(d.type, d.sentiment, memberTypeLabel))));
  lines.push(field(labels.to, esc(memberRoute(routing, { routeKey: d.routeKey, department: d.department ?? null, region: d.region ?? null }))));
  lines.push(field(labels.sentAs, d.anonymous ? labels.anonymous : labels.withYourName));
  const seen = seenBy(routing.sensitive !== undefined);
  const who = d.routeKey === SENSITIVE_ROUTE ? seen.sensitive : d.routeKey === GLOBAL_ROUTE ? seen.global : seen.team;
  lines.push(field(labels.seenBy, who));
  lines.push('', esc(d.body));
  if (d.solution) lines.push('', bold(`${labels.proposedSolution}:`), esc(d.solution));
  return lines.join('\n');
}

export function screen(
  routing: RoutingConfig,
  step: BuilderStep,
  draft: Draft,
  token: string | null,
  intro = false,
): Screen {
  const head = `${intro ? `${member.intro}\n\n` : ''}${stepLine(step, draft)}\n`;
  const keyboard = new InlineKeyboard();
  const cb = (data: string) => bound(data, token);
  const nav = () => navRow(routing, keyboard, step, draft, token);
  switch (step) {
    case 'choose_type':
      keyboard
        .text(buttons.typeIdea, cb('m:type:IDEA'))
        .row()
        .text(buttons.typeFeedback, cb('m:type:FEEDBACK'))
        .row()
        .text(buttons.typePerson, cb('m:type:PERSON'))
        .row()
        .text(buttons.typeCompliance, cb('m:type:COMPLIANCE'));
      return { text: `${head}${member.chooseType(routing.sensitive !== undefined)}`, keyboard };
    case 'choose_department': {
      const lines = routing.departments.map((dept) => {
        const shown = memberDepartment(dept.key, dept.label);
        keyboard.text(shown.button, cb(`m:dept:${dept.key}`)).row();
        return shown.line;
      });
      return {
        text: `${head}${member.chooseDepartment}\n\n${lines.join('\n\n')}\n\n<i>${member.teamHint}</i>`,
        keyboard: nav(),
      };
    }
    case 'choose_region': {
      const regions = (draft.department && findDepartment(routing, draft.department)?.regions) || [];
      regions.forEach((region, index) => keyboard.text(region, cb(`m:region:${index}`)).row());
      return { text: `${head}${member.chooseRegion}`, keyboard: nav() };
    }
    case 'choose_route':
      keyboard.text(buttons.routeSensitive, cb('m:route:sensitive')).row().text(buttons.routeGlobal, cb('m:route:global'));
      return { text: `${head}${member.chooseRoute(routing.sensitive !== undefined)}`, keyboard: nav() };
    case 'choose_identity':
      keyboard.text(buttons.named, cb('m:id:named')).text(buttons.anonymous, cb('m:id:anon'));
      return { text: `${head}${member.chooseIdentity}`, keyboard: nav() };
    case 'confirm_anonymous':
      keyboard.text(buttons.understood, cb('m:anonok')).row().text(buttons.named, cb('m:id:named'));
      return { text: `${head}${member.anonymityNotice}`, keyboard: nav() };
    case 'choose_sentiment':
      keyboard.text(buttons.positive, cb('m:sent:POSITIVE')).text(buttons.negative, cb('m:sent:NEGATIVE'));
      return { text: `${head}${member.chooseSentiment}`, keyboard: nav() };
    case 'enter_body':
      return { text: `${head}${bodyPrompt(draft.type ?? 'IDEA')}\n\n${member.lengthHint}`, keyboard: nav() };
    case 'enter_solution':
      return { text: `${head}${member.promptSolution}\n\n${member.lengthHint}`, keyboard: nav() };
    case 'preview':
      keyboard.text(buttons.send, cb('m:send'));
      return { text: `${head}${previewText(routing, draft)}`, keyboard: nav() };
  }
}

function eventLine(event: CaseEventRecord, year: number): string | null {
  const date = shortDate(event.occurredOn, year);
  const h = member.history;
  switch (event.kind) {
    case 'STATUS_CHANGE':
      return event.toStatus ? h.statusChanged(date, event.toStatus, event.text) : null;
    case 'PUBLIC_REPLY':
      return null;
    case 'SUBMITTER_ADDITION':
      return h.addition(date, event.text ?? '');
    case 'WITHDRAWN':
      return h.withdrawn(date);
    case 'INTERNAL_NOTE':
      return null; // Never shown to the submitter.
  }
}

export function statusView(routing: RoutingConfig, record: CaseRecord, events: CaseEventRecord[], year: number): string[] {
  const blocks = [
    [
      member.statusHeader(record.reference),
      '',
      field(labels.type, esc(caseKindLabel(record.type, record.sentiment, memberTypeLabel))),
      field(labels.to, esc(memberRoute(routing, record))),
      field(labels.sent, `${readableDate(record.submittedOn)}${record.anonymous ? ` ${labels.anonymousSuffix}` : ''}`),
      field(labels.status, bold(statusText(record.status))),
    ].join('\n'),
    `\n${esc(record.body)}`,
  ];
  if (record.solution) blocks.push(`\n${bold(`${labels.proposedSolution}:`)}\n${esc(record.solution)}`);
  const history = events.map((e) => eventLine(e, year)).filter((l): l is string => l !== null);
  if (history.length > 0) blocks.push(`\n${bold(`${labels.history}:`)}`, ...history);
  const replies = events.filter((e) => e.kind === 'PUBLIC_REPLY' && e.text);
  if (replies.length > 0) {
    const entries = replies.map((e, i) => `${i > 0 ? '\n' : ''}${member.replyEntry(shortDate(e.occurredOn, year), e.text!)}`);
    blocks.push(`\n${member.repliesTitle}`, ...entries);
  }
  return packBlocks(blocks);
}

export function statusKeyboard(record: CaseRecord): InlineKeyboard {
  const keyboard = new InlineKeyboard();
  if (isOpen(record.status)) keyboard.text(buttons.addDetail, 'm:detail').text(buttons.withdraw, 'm:withdraw').row();
  return keyboard.text(buttons.checkAnother, 'm:check').text(buttons.mainMenu, 'm:menu');
}

export function myCasesPageCount(total: number): number {
  return Math.max(1, Math.ceil(total / MY_CASES_PAGE));
}

/** The last row always offers the key entry, for anonymous cases. */
export function myCasesView(found: NamedCasesPage | null, page: number): Screen {
  if (!found || found.total === 0) {
    return { text: member.myCasesEmpty, keyboard: new InlineKeyboard().text(buttons.useKey, 'm:key') };
  }
  const pages = myCasesPageCount(found.total);
  const keyboard = new InlineKeyboard();
  found.records.forEach((record, index) => {
    if (index > 0) keyboard.row();
    const kind = caseKindLabel(record.type, record.sentiment, memberTypeLabel);
    keyboard.text(buttons.myCase(record.status, record.reference, kind), `m:mine:c:${record.id}`);
  });
  if (pages > 1) keyboard.row();
  if (page > 0) keyboard.text(buttons.previous, `m:mine:p:${page - 1}`);
  if (page < pages - 1) keyboard.text(buttons.next, `m:mine:p:${page + 1}`);
  keyboard.row().text(buttons.useKey, 'm:key');
  return { text: member.myCasesTitle(found.total, page + 1, pages), keyboard };
}
