import { randomBytes } from 'node:crypto';
import { Composer, InlineKeyboard, Keyboard, session } from 'grammy';
import { findDepartment, GLOBAL_ROUTE, SENSITIVE_ROUTE, TEAM_ROUTE, type RoutingConfig } from '../config';
import {
  buttons,
  caseKindLabel,
  field,
  labels,
  MAX_MEMBER_TEXT,
  member,
  memberDepartment,
  memberTypeLabel,
  menu,
  routeLabel,
  seenBy,
  statusText,
  toast,
} from '../copy';
import { berlinDate, readableDate, shortDate } from '../domain/dates';
import { normalizeAccessKey, normalizeReference } from '../domain/keys';
import type { DailyRateLimiter } from '../domain/rateLimiter';
import { isOpen } from '../domain/status';
import type { CaseEventRecord, CaseRecord, CaseType, SubmitterIdentity } from '../domain/types';
import { logError, type Logger } from '../logger';
import type { CaseService } from '../services/caseService';
import type { Delivery } from '../services/delivery';
import { bold, escapeHtml as esc, packBlocks, withRetry, type Sleep } from '../text';
import {
  initialSession,
  scrubSession,
  STATUS_CONTEXT_TTL_MS,
  type BotContext,
  type Draft,
  type SessionData,
  type Step,
} from './context';
import type { PurgingMemoryStorage } from './sessionStorage';

/** Waits before the 2nd and 3rd attempt to send the access key. */
export const CONFIRMATION_RETRY_DELAYS_MS = [1000, 3000];

/** Cases per page of /mycases. */
export const MY_CASES_PAGE = 10;

/** Callback data of the My cases list: a page, or one case by its id (never anything secret). */
const MY_PAGE = /^m:mine:p:(\d{1,4})$/;
const MY_CASE = /^m:mine:c:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** A pasted access key: four groups of four, separated by dashes or spaces. */
const KEY_SHAPE = /^[0-9A-Za-z]{4}([- ])[0-9A-Za-z]{4}\1[0-9A-Za-z]{4}\1[0-9A-Za-z]{4}$/;

export interface MemberDeps {
  routing: RoutingConfig;
  cases: CaseService;
  delivery: Delivery;
  rateLimiter: DailyRateLimiter;
  logger: Logger;
  sessions: PurgingMemoryStorage<SessionData>;
  now: () => number;
  sleep: Sleep;
}

type BuilderStep =
  | 'choose_type'
  | 'choose_department'
  | 'choose_region'
  | 'choose_route'
  | 'choose_identity'
  | 'confirm_anonymous'
  | 'choose_sentiment'
  | 'enter_body'
  | 'enter_solution'
  | 'preview';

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

function isBuilderStep(step: Step): step is BuilderStep {
  return BUILDER_STEPS.includes(step);
}

/** The persistent menu under the chat. */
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

/** Identity of the sender. Read only for named cases. */
function namedIdentity(ctx: BotContext): SubmitterIdentity | null {
  const from = ctx.from;
  const chatId = ctx.chat?.id;
  if (!from || chatId === undefined) return null;
  const displayName = [from.first_name, from.last_name].filter(Boolean).join(' ').slice(0, 256);
  return { telegramUserId: from.id, chatId, username: from.username ?? null, displayName };
}

function isDraftComplete(draft: Draft): draft is Draft & Required<Pick<Draft, 'type' | 'routeKey' | 'anonymous' | 'body'>> {
  if (!draft.type || !draft.routeKey || draft.anonymous === undefined || !draft.body) return false;
  if (draft.type === 'IDEA' && !draft.solution) return false;
  if (draft.type === 'FEEDBACK' && !draft.sentiment) return false;
  return true;
}

function isTeamType(type: CaseType | undefined): boolean {
  return type === undefined || type === 'IDEA' || type === 'FEEDBACK';
}

/**
 * The numbered steps of the builder for a draft. The region shares the
 * department's number and the anonymity notice shares the identity's.
 */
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

/**
 * A new draft token. Every builder button carries the token of its flow
 * after a "#", so a button from an earlier flow never acts on a later one,
 * even on the same message.
 */
function newDraftToken(): string {
  return randomBytes(4).toString('hex');
}

/** Callback data bound to a flow: "m:dept:IT#<token>". */
const bound = (data: string, token: string | null) => `${data}#${token ?? ''}`;

export function memberComposer(deps: MemberDeps): Composer<BotContext> {
  const { routing, cases, delivery, rateLimiter, logger, sessions, now, sleep } = deps;
  const composer = new Composer<BotContext>();
  const priv = composer.chatType('private');

  // Drafts and the /status context live only in process memory. The
  // storage purges expired entries on a timer (see app.ts).
  priv.use(session<SessionData, BotContext>({ initial: initialSession, storage: sessions }));

  const currentYear = () => Number(berlinDate(new Date(now())).slice(0, 4));
  /** Confidential cases go to the confidential group (routing.sensitive), which the copy says. */
  const confidentialGroup = () => routing.sensitive !== undefined;

  function backTo(step: BuilderStep, draft: Draft): BuilderStep | null {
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

  /** Back and Cancel, under every step after the first. */
  function navRow(keyboard: InlineKeyboard, step: BuilderStep, draft: Draft, token: string | null): InlineKeyboard {
    // A new row, unless the choices above already ended with one.
    if ((keyboard.inline_keyboard.at(-1)?.length ?? 0) > 0) keyboard.row();
    if (backTo(step, draft)) keyboard.text(buttons.back, bound('m:back', token));
    return keyboard.text(buttons.cancel, bound('m:cancel', token));
  }

  /** Where a case goes, in the names members see. */
  function memberRoute(target: { routeKey: string; department: string | null; region: string | null }): string {
    if (target.routeKey === SENSITIVE_ROUTE) return routeLabel.sensitiveMember;
    if (target.routeKey !== TEAM_ROUTE || !target.department) return delivery.routeDescription(target);
    const dept = findDepartment(routing, target.department);
    const name = memberDepartment(target.department, dept?.label ?? target.department).name;
    return target.region ? `${name}, ${target.region}` : name;
  }

  function previewText(draft: Draft): string {
    const d = draft as Draft & Required<Pick<Draft, 'type' | 'routeKey' | 'anonymous' | 'body'>>;
    const lines = [member.previewTitle, ''];
    lines.push(field(labels.type, esc(caseKindLabel(d.type, d.sentiment, memberTypeLabel))));
    lines.push(field(labels.to, esc(memberRoute({ routeKey: d.routeKey, department: d.department ?? null, region: d.region ?? null }))));
    lines.push(field(labels.sentAs, d.anonymous ? labels.anonymous : labels.withYourName));
    const seen = seenBy(confidentialGroup());
    const who = d.routeKey === SENSITIVE_ROUTE ? seen.sensitive : d.routeKey === GLOBAL_ROUTE ? seen.global : seen.team;
    lines.push(field(labels.seenBy, who));
    lines.push('', esc(d.body));
    if (d.solution) lines.push('', bold(`${labels.proposedSolution}:`), esc(d.solution));
    return lines.join('\n');
  }

  /** Text and buttons of one builder step. */
  function screen(
    step: BuilderStep,
    draft: Draft,
    token: string | null,
    intro = false,
  ): { text: string; keyboard: InlineKeyboard } {
    const head = `${intro ? `${member.intro}\n\n` : ''}${stepLine(step, draft)}\n`;
    const keyboard = new InlineKeyboard();
    const cb = (data: string) => bound(data, token);
    const nav = () => navRow(keyboard, step, draft, token);
    switch (step) {
      case 'choose_type':
        // Long labels: one button per row.
        keyboard
          .text(buttons.typeIdea, cb('m:type:IDEA'))
          .row()
          .text(buttons.typeFeedback, cb('m:type:FEEDBACK'))
          .row()
          .text(buttons.typePerson, cb('m:type:PERSON'))
          .row()
          .text(buttons.typeCompliance, cb('m:type:COMPLIANCE'));
        return { text: `${head}${member.chooseType(confidentialGroup())}`, keyboard };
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
        return { text: `${head}${member.chooseRoute(confidentialGroup())}`, keyboard: nav() };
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
        return { text: `${head}${previewText(draft)}`, keyboard: nav() };
    }
  }

  /** Removes the buttons of one bot message; a message that cannot be edited is left alone. */
  async function stripButtons(ctx: BotContext, messageId: number | null | undefined): Promise<void> {
    if (!messageId || !ctx.chat) return;
    try {
      await ctx.api.editMessageReplyMarkup(ctx.chat.id, messageId);
    } catch {
      // Already without buttons, or too old to edit.
    }
  }

  /**
   * Ends the current flow: drops the draft and the /status context, and
   * strips the buttons of the builder and of the status view.
   */
  async function reset(ctx: BotContext): Promise<void> {
    const builderId = ctx.session.builderId;
    const viewId = ctx.session.status?.messageId;
    ctx.session.step = 'idle';
    ctx.session.draft = {};
    ctx.session.status = null;
    ctx.session.builderId = null;
    ctx.session.draftToken = null;
    await stripButtons(ctx, builderId);
    await stripButtons(ctx, viewId);
  }

  /** Whether the tapped message is the current builder. */
  function onBuilder(ctx: BotContext): boolean {
    const id = ctx.callbackQuery?.message?.message_id;
    return id !== undefined && id === ctx.session.builderId;
  }

  /**
   * Shows a builder step. From a button on the builder message the message
   * is edited in place; otherwise a new builder message is sent and the old
   * one loses its buttons.
   */
  async function showStep(ctx: BotContext, step: BuilderStep, options: { edit: boolean; intro?: boolean }): Promise<void> {
    ctx.session.step = step;
    const { text, keyboard } = screen(step, ctx.session.draft, ctx.session.draftToken, options.intro);
    if (options.edit && ctx.callbackQuery?.message) {
      try {
        await ctx.editMessageText(text, { reply_markup: keyboard });
        ctx.session.builderId = ctx.callbackQuery.message.message_id;
        return;
      } catch (error) {
        if (error instanceof Error && /not modified/i.test(error.message)) return;
        // Fall through to a new message.
      }
    }
    const old = ctx.session.builderId;
    ctx.session.builderId = null;
    await stripButtons(ctx, old);
    const sent = await ctx.reply(text, { reply_markup: keyboard });
    ctx.session.builderId = sent.message_id;
  }

  async function sendMenu(ctx: BotContext, text: string): Promise<void> {
    await ctx.reply(text, { reply_markup: menuKeyboard() });
  }

  async function startNewCase(ctx: BotContext, intro = false): Promise<void> {
    await reset(ctx);
    if (!ctx.from || rateLimiter.remaining(ctx.from.id) === 0) {
      await sendMenu(ctx, member.rateLimited);
      return;
    }
    ctx.session.draft = {};
    ctx.session.draftToken = newDraftToken();
    await showStep(ctx, 'choose_type', { edit: false, intro });
  }

  async function submit(ctx: BotContext): Promise<void> {
    const draft = ctx.session.draft;
    if (!isDraftComplete(draft) || !ctx.from) {
      await reset(ctx);
      await sendMenu(ctx, member.menuPrompt);
      return;
    }
    // The flow ends here: the preview keeps its text and loses its buttons.
    const builderId = ctx.session.builderId;
    ctx.session.builderId = null;
    await stripButtons(ctx, builderId);
    const memberId = ctx.from.id;
    if (!rateLimiter.tryConsume(memberId)) {
      await reset(ctx);
      await sendMenu(ctx, member.rateLimited);
      return;
    }
    // The identity is read only for a named case. For an anonymous case
    // nothing from the update reaches the case service.
    const submitter = draft.anonymous ? null : namedIdentity(ctx);
    if (!draft.anonymous && !submitter) {
      rateLimiter.refund(memberId);
      await reset(ctx);
      await sendMenu(ctx, member.sendFailed);
      return;
    }
    const input = {
      type: draft.type,
      department: draft.department ?? null,
      region: draft.region ?? null,
      sentiment: draft.type === 'FEEDBACK' ? (draft.sentiment ?? null) : null,
      body: draft.body,
      solution: draft.type === 'IDEA' ? (draft.solution ?? null) : null,
      routeKey: draft.routeKey,
    };
    await reset(ctx);
    let created: Awaited<ReturnType<CaseService['createCase']>>;
    try {
      created = await cases.createCase(input, submitter);
    } catch (error) {
      rateLimiter.refund(memberId);
      logError(logger, error, 'case_create_failed');
      await sendMenu(ctx, member.sendFailed);
      return;
    }
    const { record, accessKey } = created;
    const confirmation = record.anonymous
      ? member.sentAnonymous(record.reference, accessKey)
      : member.sentNamed(record.reference, accessKey);
    // The key exists only in this message, so a failed send is retried. It
    // carries a button that copies the key. A message holds either inline
    // buttons or a reply keyboard, so the menu under the chat comes with a
    // short silent message right after it.
    const copyKey = new InlineKeyboard().copyText(buttons.copyKey, accessKey);
    try {
      await withRetry(() => ctx.reply(confirmation, { reply_markup: copyKey }), {
        delaysMs: CONFIRMATION_RETRY_DELAYS_MS,
        sleep,
        onFailure: (error) => logError(logger, error, 'confirmation_send_failed'),
      });
    } catch {
      // Logged above by name and code; the case stays valid.
    }
    try {
      await ctx.reply(member.menuAfterSent, { reply_markup: menuKeyboard(), disable_notification: true });
    } catch (error) {
      logError(logger, error, 'menu_send_failed');
    }
    await delivery.deliverCase(record);
  }

  function eventLine(event: CaseEventRecord, year: number): string | null {
    const date = shortDate(event.occurredOn, year);
    const h = member.history;
    switch (event.kind) {
      case 'STATUS_CHANGE':
        return event.toStatus ? h.statusChanged(date, event.toStatus, event.text) : null;
      case 'PUBLIC_REPLY':
        return null; // In the replies section, after History.
      case 'SUBMITTER_ADDITION':
        return h.addition(date, event.text ?? '');
      case 'WITHDRAWN':
        return h.withdrawn(date);
      case 'INTERNAL_NOTE':
        return null; // Never shown to the submitter.
    }
  }

  async function renderStatus(record: CaseRecord): Promise<string[]> {
    const events = await cases.listEvents(record.id);
    const year = currentYear();
    // Blocks joined by line breaks; a long view is split between blocks
    // only, so a quoted result, reason or reply is never cut in two.
    const blocks = [
      [
        member.statusHeader(record.reference),
        '',
        field(labels.type, esc(caseKindLabel(record.type, record.sentiment, memberTypeLabel))),
        field(labels.to, esc(memberRoute(record))),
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
      // A blank line between replies.
      const entries = replies.map((e, i) => `${i > 0 ? '\n' : ''}${member.replyEntry(shortDate(e.occurredOn, year), e.text!)}`);
      blocks.push(`\n${member.repliesTitle}`, ...entries);
    }
    return packBlocks(blocks);
  }

  /** Sends the status view and links its buttons to the case for STATUS_CONTEXT_TTL_MS. */
  async function sendStatusView(ctx: BotContext, record: CaseRecord): Promise<void> {
    const parts = await renderStatus(record);
    const keyboard = new InlineKeyboard();
    if (isOpen(record.status)) keyboard.text(buttons.addDetail, 'm:detail').text(buttons.withdraw, 'm:withdraw').row();
    keyboard.text(buttons.checkAnother, 'm:check').text(buttons.mainMenu, 'm:menu');
    let lastId: number | null = null;
    for (let i = 0; i < parts.length; i += 1) {
      const last = i === parts.length - 1;
      const sent = await ctx.reply(parts[i]!, last ? { reply_markup: keyboard } : {});
      lastId = sent.message_id;
    }
    ctx.session.status = { caseId: record.id, expiresAt: now() + STATUS_CONTEXT_TTL_MS, messageId: lastId };
  }

  /** Looks a case up by key. A wrong key keeps the chat waiting for another one. */
  async function lookUp(ctx: BotContext, key: string): Promise<void> {
    await reset(ctx);
    const record = await cases.findByAccessKey(key);
    if (!record) {
      ctx.session.step = 'awaiting_key';
      await sendMenu(ctx, member.keyNotFound);
      return;
    }
    await sendStatusView(ctx, record);
  }

  /**
   * One page of the sender's own NAMED cases, newest first, one button per
   * case. Matched by the Telegram id stored with named cases only, so an
   * anonymous case can never appear. Page numbers start at 0.
   */
  async function myCasesScreen(ctx: BotContext, page: number): Promise<{ text: string; keyboard: InlineKeyboard }> {
    // The last row always offers the key entry, for anonymous cases.
    const keyOnly = () => new InlineKeyboard().text(buttons.useKey, 'm:key');
    const userId = ctx.from?.id;
    if (userId === undefined) return { text: member.myCasesEmpty, keyboard: keyOnly() };
    let { total, records } = await cases.store.listNamedCasesOf(userId, page * MY_CASES_PAGE, MY_CASES_PAGE);
    const pages = Math.max(1, Math.ceil(total / MY_CASES_PAGE));
    if (total > 0 && records.length === 0) {
      // A page that no longer exists (cases were deleted meanwhile): show the last one.
      page = pages - 1;
      ({ total, records } = await cases.store.listNamedCasesOf(userId, page * MY_CASES_PAGE, MY_CASES_PAGE));
    }
    if (total === 0) return { text: member.myCasesEmpty, keyboard: keyOnly() };
    // One case per row, then Prev and Next on one row when there are more pages.
    const keyboard = new InlineKeyboard();
    records.forEach((record, index) => {
      if (index > 0) keyboard.row();
      const kind = caseKindLabel(record.type, record.sentiment, memberTypeLabel);
      keyboard.text(buttons.myCase(record.status, record.reference, kind), `m:mine:c:${record.id}`);
    });
    if (pages > 1) keyboard.row();
    if (page > 0) keyboard.text(buttons.previous, `m:mine:p:${page - 1}`);
    if (page < pages - 1) keyboard.text(buttons.next, `m:mine:p:${page + 1}`);
    keyboard.row().text(buttons.useKey, 'm:key');
    return { text: member.myCasesTitle(total, page + 1, pages), keyboard };
  }

  async function showMyCases(ctx: BotContext): Promise<void> {
    await reset(ctx);
    const { text, keyboard } = await myCasesScreen(ctx, 0);
    await ctx.reply(text, { reply_markup: keyboard });
  }

  /** A case of the sender's own: named, and submitted by this Telegram user. Null otherwise. */
  async function ownCase(ctx: BotContext, caseId: string): Promise<CaseRecord | null> {
    const record = await cases.findById(caseId);
    if (!record || record.anonymous || !record.submitter || !ctx.from) return null;
    return record.submitter.telegramUserId === ctx.from.id ? record : null;
  }

  async function askKey(ctx: BotContext): Promise<void> {
    await reset(ctx);
    ctx.session.step = 'awaiting_key';
    await sendMenu(ctx, member.askKey);
  }

  /** The case of a live /status context, or null once it has expired. */
  function statusCaseId(ctx: BotContext): string | null {
    scrubSession(ctx.session, now());
    return ctx.session.status?.caseId ?? null;
  }

  /** A tapped button whose step is over: a short toast, the message loses its buttons, and the member can go on. */
  async function stale(ctx: BotContext): Promise<void> {
    await ctx.answerCallbackQuery({ text: toast.staleStep });
    const tapped = ctx.callbackQuery?.message?.message_id;
    const step = ctx.session.step;
    // On the builder itself (a double tap, or a button from an earlier flow
    // on the same message) the builder already shows the current step.
    if (tapped === ctx.session.builderId && isBuilderStep(step)) return;
    await stripButtons(ctx, tapped);
    if (ctx.session.builderId && isBuilderStep(step)) {
      // A case is in progress: show where it stands, as the newest message.
      await showStep(ctx, step, { edit: false });
      return;
    }
    await reset(ctx);
    await sendMenu(ctx, member.menuPrompt);
  }

  // /start case_<REF>: a case link from a message (reviewers are handled
  // in the reviewer flow first). The member's own named case opens its
  // status view; anything else opens the key prompt, with no hint whether
  // such a case exists. Any other /start starts a new case as before.
  priv.command('start', async (ctx) => {
    const link = /^case_(\S*)$/.exec(ctx.match.trim());
    if (!link) return startNewCase(ctx, true);
    const reference = normalizeReference(link[1]!);
    const found = reference ? await cases.findByReference(reference) : null;
    const record = found ? await ownCase(ctx, found.id) : null;
    if (!record) return askKey(ctx);
    await reset(ctx);
    await sendStatusView(ctx, record);
  });
  priv.command('new', (ctx) => startNewCase(ctx));
  priv.hears(menu.newCase, (ctx) => startNewCase(ctx));

  // The member's own Telegram id, for a manager to hand to the admin. It is
  // neither stored nor logged.
  priv.command('myid', async (ctx) => {
    await ctx.reply(member.myId(ctx.from.id), { reply_markup: menuKeyboard() });
  });

  const showPrivacy = (ctx: BotContext) => sendMenu(ctx, member.privacy(routing.privacyContact, confidentialGroup()));
  priv.command('privacy', showPrivacy);
  priv.hears(menu.privacy, showPrivacy);

  priv.command('cancel', async (ctx) => {
    await reset(ctx);
    await sendMenu(ctx, member.cancelled);
  });

  priv.command('status', async (ctx) => {
    const key = ctx.match.trim();
    if (!key) return askKey(ctx);
    await lookUp(ctx, key);
  });
  priv.hears(menu.checkCase, (ctx) => askKey(ctx));
  priv.command('mycases', (ctx) => showMyCases(ctx));
  priv.hears(menu.myCases, (ctx) => showMyCases(ctx));

  priv.callbackQuery(/^m:/, async (ctx) => {
    const [data = '', token] = ctx.callbackQuery.data.split('#');
    // A builder button counts only on the builder and only for its own flow.
    const current = onBuilder(ctx) && token !== undefined && token === ctx.session.draftToken;
    const step = ctx.session.step;
    const draft = ctx.session.draft;
    const tapped = ctx.callbackQuery.message?.message_id;

    // Buttons that need no draft act directly, whenever they are tapped.
    if (data === 'm:new') {
      await ctx.answerCallbackQuery();
      if (tapped !== ctx.session.builderId) await stripButtons(ctx, tapped);
      return startNewCase(ctx);
    }
    // "Check another case" under a status view: the member's own named cases,
    // with the key entry as the last row. Nothing ties the viewed case to the list.
    if (data === 'm:check') {
      await ctx.answerCallbackQuery();
      await stripButtons(ctx, tapped);
      return showMyCases(ctx);
    }
    if (data === 'm:key') {
      await ctx.answerCallbackQuery();
      await stripButtons(ctx, tapped);
      return askKey(ctx);
    }
    if (data === 'm:menu') {
      await ctx.answerCallbackQuery();
      await stripButtons(ctx, tapped);
      await reset(ctx);
      return sendMenu(ctx, member.menuPrompt);
    }
    if (data === 'm:privacy') {
      await ctx.answerCallbackQuery();
      return showPrivacy(ctx);
    }

    // My cases: paging edits the list in place; a case opens the status view.
    const pageMatch = MY_PAGE.exec(data);
    if (pageMatch) {
      await ctx.answerCallbackQuery();
      const { text, keyboard } = await myCasesScreen(ctx, Number(pageMatch[1]));
      try {
        await ctx.editMessageText(text, { reply_markup: keyboard });
      } catch (error) {
        if (!(error instanceof Error && /not modified/i.test(error.message))) logError(logger, error, 'my_cases_edit_failed');
      }
      return;
    }
    const caseMatch = MY_CASE.exec(data);
    if (caseMatch) {
      // Checked on every tap: a named case whose submitter is the presser.
      // Any other case, anonymous ones included, is answered as unknown.
      const record = await ownCase(ctx, caseMatch[1]!);
      if (!record) {
        await ctx.answerCallbackQuery({ text: toast.caseNotFound });
        return;
      }
      await ctx.answerCallbackQuery();
      await reset(ctx);
      return sendStatusView(ctx, record);
    }

    // A type button starts a new draft at that type, on the tapped message.
    const typeMatch = /^m:type:(IDEA|FEEDBACK|PERSON|COMPLIANCE)$/.exec(data);
    if (typeMatch) {
      // A type button of an earlier flow on the current builder is stale; on
      // any other message it starts a new draft there.
      if (onBuilder(ctx) && !current) return stale(ctx);
      const fresh = !(current && step === 'choose_type');
      await ctx.answerCallbackQuery(fresh ? { text: toast.staleStep } : undefined);
      if (!ctx.from || rateLimiter.remaining(ctx.from.id) === 0) {
        await stripButtons(ctx, tapped);
        await reset(ctx);
        return sendMenu(ctx, member.rateLimited);
      }
      if (fresh) {
        const old = ctx.session.builderId;
        if (old !== tapped) await stripButtons(ctx, old);
        ctx.session.status = null;
        ctx.session.draftToken = newDraftToken();
      }
      const type = typeMatch[1] as CaseType;
      ctx.session.draft = { type };
      return showStep(ctx, isTeamType(type) ? 'choose_department' : 'choose_route', { edit: true });
    }

    if (data === 'm:cancel') {
      // A Cancel of an earlier flow on the current builder message.
      if (onBuilder(ctx) && !current) return stale(ctx);
      if (!current) {
        await ctx.answerCallbackQuery({ text: toast.nothingToCancel });
        // The builder of the current flow keeps its buttons.
        if (!onBuilder(ctx)) await stripButtons(ctx, tapped);
        return;
      }
      await ctx.answerCallbackQuery();
      ctx.session.builderId = null;
      await reset(ctx);
      await ctx.editMessageText(member.cancelled);
      return;
    }

    // Everything else belongs to one step of the current flow.
    if (!current && !['m:detail', 'm:withdraw'].includes(data)) return stale(ctx);

    if (data === 'm:back' && isBuilderStep(step)) {
      const previous = backTo(step, draft);
      if (!previous) return stale(ctx);
      await ctx.answerCallbackQuery();
      return showStep(ctx, previous, { edit: true });
    }

    const deptMatch = /^m:dept:([A-Z0-9_]+)$/.exec(data);
    if (deptMatch && step === 'choose_department') {
      const dept = findDepartment(routing, deptMatch[1]!);
      if (!dept) return stale(ctx);
      await ctx.answerCallbackQuery();
      draft.department = dept.key;
      draft.routeKey = TEAM_ROUTE;
      delete draft.region;
      return showStep(ctx, dept.regions ? 'choose_region' : 'choose_identity', { edit: true });
    }

    const regionMatch = /^m:region:(\d+)$/.exec(data);
    if (regionMatch && step === 'choose_region' && draft.department) {
      const region = findDepartment(routing, draft.department)?.regions?.[Number(regionMatch[1])];
      if (!region) return stale(ctx);
      await ctx.answerCallbackQuery();
      draft.region = region;
      return showStep(ctx, 'choose_identity', { edit: true });
    }

    const routeMatch = /^m:route:(sensitive|global)$/.exec(data);
    if (routeMatch && step === 'choose_route') {
      await ctx.answerCallbackQuery();
      draft.routeKey = routeMatch[1] === 'global' ? GLOBAL_ROUTE : SENSITIVE_ROUTE;
      return showStep(ctx, 'choose_identity', { edit: true });
    }

    if (data === 'm:id:anon' && step === 'choose_identity') {
      await ctx.answerCallbackQuery();
      draft.anonymous = true;
      return showStep(ctx, 'confirm_anonymous', { edit: true });
    }
    if ((data === 'm:id:named' && (step === 'choose_identity' || step === 'confirm_anonymous')) || (data === 'm:anonok' && step === 'confirm_anonymous')) {
      await ctx.answerCallbackQuery();
      draft.anonymous = data === 'm:anonok';
      return showStep(ctx, draft.type === 'FEEDBACK' ? 'choose_sentiment' : 'enter_body', { edit: true });
    }

    const sentimentMatch = /^m:sent:(POSITIVE|NEGATIVE)$/.exec(data);
    if (sentimentMatch && step === 'choose_sentiment') {
      await ctx.answerCallbackQuery();
      draft.sentiment = sentimentMatch[1] as 'POSITIVE' | 'NEGATIVE';
      return showStep(ctx, 'enter_body', { edit: true });
    }

    if (data === 'm:send' && step === 'preview') {
      await ctx.answerCallbackQuery();
      return submit(ctx);
    }

    // The status view and the withdrawal question.
    if (data === 'm:detail' || data === 'm:withdraw') {
      const caseId = statusCaseId(ctx);
      if (!caseId || tapped !== ctx.session.status?.messageId) {
        await ctx.answerCallbackQuery({ text: toast.staleView });
        await stripButtons(ctx, tapped);
        return askKey(ctx);
      }
      await ctx.answerCallbackQuery();
      await stripButtons(ctx, tapped);
      const old = ctx.session.builderId;
      ctx.session.builderId = null;
      await stripButtons(ctx, old);
      const keyboard = new InlineKeyboard();
      ctx.session.draftToken = newDraftToken();
      if (data === 'm:detail') {
        ctx.session.step = 'enter_addition';
        keyboard.text(buttons.cancel, bound('m:cancel', ctx.session.draftToken));
        const sent = await ctx.reply(`${member.promptAddition}\n\n${member.lengthHint}`, { reply_markup: keyboard });
        ctx.session.builderId = sent.message_id;
        return;
      }
      ctx.session.step = 'confirm_withdraw';
      keyboard
        .text(buttons.confirmWithdraw, bound('m:withdraw:yes', ctx.session.draftToken))
        .text(buttons.keepCase, bound('m:withdraw:no', ctx.session.draftToken));
      const sent = await ctx.reply(member.confirmWithdraw, { reply_markup: keyboard });
      ctx.session.builderId = sent.message_id;
      return;
    }

    if (data === 'm:withdraw:yes' || data === 'm:withdraw:no') {
      const caseId = statusCaseId(ctx);
      if (!caseId || ctx.session.step !== 'confirm_withdraw') {
        await ctx.answerCallbackQuery({ text: toast.staleView });
        await stripButtons(ctx, tapped);
        return askKey(ctx);
      }
      await ctx.answerCallbackQuery();
      ctx.session.builderId = null;
      if (data === 'm:withdraw:no') {
        await ctx.editMessageText(member.keptCase);
      } else {
        const result = await cases.requestWithdraw(caseId);
        await ctx.editMessageText(result.ok ? member.withdrawn : member.caseClosed);
        if (result.ok) await delivery.deliverSubmitterEvent(result.record, result.event);
      }
      const record = await cases.findById(caseId);
      await reset(ctx);
      if (record) await sendStatusView(ctx, record);
      return;
    }

    return stale(ctx);
  });

  priv.on('message:text', async (ctx) => {
    const text = ctx.message.text.trim();
    const step = ctx.session.step;

    if (step === 'enter_body' || step === 'enter_solution' || step === 'enter_addition') {
      if (!text) {
        await ctx.reply(member.textEmpty);
        return;
      }
      if (text.length > MAX_MEMBER_TEXT) {
        await ctx.reply(member.textTooLong(MAX_MEMBER_TEXT));
        return;
      }
    }

    if (step === 'enter_body') {
      ctx.session.draft.body = text;
      return showStep(ctx, ctx.session.draft.type === 'IDEA' ? 'enter_solution' : 'preview', { edit: false });
    }
    if (step === 'enter_solution') {
      ctx.session.draft.solution = text;
      return showStep(ctx, 'preview', { edit: false });
    }
    if (step === 'enter_addition') {
      const caseId = statusCaseId(ctx);
      if (!caseId) {
        await askKey(ctx);
        return;
      }
      const result = await cases.addDetail(caseId, text);
      await reset(ctx);
      if (!result.ok) {
        await ctx.reply(member.caseClosed);
      } else {
        await ctx.reply(member.additionSaved);
        await delivery.deliverSubmitterEvent(result.record, result.event);
      }
      const record = await cases.findById(caseId);
      if (record) await sendStatusView(ctx, record);
      return;
    }

    // No step expects free text: a pasted key is a status lookup.
    if (step === 'awaiting_key' || (KEY_SHAPE.test(text) && normalizeAccessKey(text))) return lookUp(ctx, text);

    if (isBuilderStep(step) && ctx.session.builderId) {
      // A case is waiting for a button: show the step again, below.
      return showStep(ctx, step, { edit: false });
    }
    await reset(ctx);
    await sendMenu(ctx, member.idleHint);
  });

  // Photos, files, voice, stickers and every other non-text message.
  priv.on('message', async (ctx) => {
    await ctx.reply(member.nonText);
  });

  return composer;
}
