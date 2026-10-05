import { Composer, InlineKeyboard, session } from 'grammy';
import { findDepartment, GLOBAL_ROUTE, SENSITIVE_ROUTE, TEAM_ROUTE, type RoutingConfig } from '../config';
import { audience, buttons, caseKindLabel, labels, MAX_MEMBER_TEXT, member, routeLabel, statusLabel, typeLabel } from '../copy';
import type { DailyRateLimiter } from '../domain/rateLimiter';
import { isOpen } from '../domain/status';
import type { CaseEventRecord, CaseRecord, CaseType, SubmitterIdentity } from '../domain/types';
import { logError, type Logger } from '../logger';
import type { CaseService } from '../services/caseService';
import type { Delivery } from '../services/delivery';
import { splitMessage, withRetry, type Sleep } from '../text';
import {
  initialSession,
  scrubSession,
  STATUS_CONTEXT_TTL_MS,
  type BotContext,
  type Draft,
  type SessionData,
} from './context';
import type { PurgingMemoryStorage } from './sessionStorage';

/** Waits before the 2nd and 3rd attempt to send the access key. */
export const CONFIRMATION_RETRY_DELAYS_MS = [1000, 3000];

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

function mainMenu(): InlineKeyboard {
  return new InlineKeyboard()
    .text(buttons.newCase, 'm:new')
    .row()
    .text(buttons.checkCase, 'm:check')
    .row()
    .text(buttons.privacy, 'm:privacy');
}

function cancelRow(keyboard: InlineKeyboard): InlineKeyboard {
  return keyboard.row().text(buttons.cancel, 'm:cancel');
}

/** Back to idle: drops the draft and the /status context. */
function reset(ctx: BotContext): void {
  ctx.session.step = 'idle';
  ctx.session.draft = {};
  ctx.session.status = null;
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
  return {
    telegramUserId: from.id,
    chatId,
    username: from.username ?? null,
    displayName,
  };
}

function draftRouteDescription(routing: RoutingConfig, draft: Draft): string {
  if (draft.routeKey === SENSITIVE_ROUTE) return routeLabel.sensitive;
  if (draft.routeKey === GLOBAL_ROUTE) return routeLabel.global;
  const dept = draft.department ? findDepartment(routing, draft.department) : undefined;
  const label = dept?.label ?? '';
  return draft.region ? `${label}, ${draft.region}` : label;
}

function isDraftComplete(draft: Draft): draft is Draft & Required<Pick<Draft, 'type' | 'routeKey' | 'anonymous' | 'body'>> {
  if (!draft.type || !draft.routeKey || draft.anonymous === undefined || !draft.body) return false;
  if (draft.type === 'IDEA' && !draft.solution) return false;
  if (draft.type === 'FEEDBACK' && !draft.sentiment) return false;
  return true;
}

function eventLine(event: CaseEventRecord): string | null {
  const date = event.occurredOn;
  const h = member.history;
  switch (event.kind) {
    case 'STATUS_CHANGE': {
      if (!event.toStatus) return null;
      const head = h.statusChanged(date, event.toStatus);
      return event.text ? `${head}\n${event.text}` : head;
    }
    case 'PUBLIC_REPLY':
      return `${h.publicReply(date)}\n${event.text ?? ''}`;
    case 'SUBMITTER_ADDITION':
      return `${h.addition(date)}\n${event.text ?? ''}`;
    case 'WITHDRAWN':
      if (event.superseded) return h.withdrawalSuperseded(date);
      return event.deliveryPending && event.seq === null ? member.withdrawalPendingLine : h.withdrawn(date);
    case 'INTERNAL_NOTE':
      return null; // Never shown to the submitter.
  }
}

export function memberComposer(deps: MemberDeps): Composer<BotContext> {
  const { routing, cases, delivery, rateLimiter, logger, sessions, now, sleep } = deps;
  const composer = new Composer<BotContext>();
  const priv = composer.chatType('private');

  // Drafts and the /status context live only in process memory. The
  // storage purges expired entries on a timer (see app.ts).
  priv.use(session<SessionData, BotContext>({ initial: initialSession, storage: sessions }));

  /** The case of a live /status context, or null once it has expired. */
  function statusCaseId(ctx: BotContext): string | null {
    scrubSession(ctx.session, now());
    return ctx.session.status?.caseId ?? null;
  }

  async function startNewCase(ctx: BotContext): Promise<void> {
    reset(ctx);
    if (!ctx.from || rateLimiter.remaining(ctx.from.id) === 0) {
      await ctx.reply(member.rateLimited);
      return;
    }
    ctx.session.step = 'choose_type';
    const keyboard = new InlineKeyboard()
      .text(buttons.typeIdea, 'm:type:IDEA')
      .row()
      .text(buttons.typeFeedback, 'm:type:FEEDBACK')
      .row()
      .text(buttons.typePerson, 'm:type:PERSON')
      .row()
      .text(buttons.typeCompliance, 'm:type:COMPLIANCE');
    await ctx.reply(member.chooseType, { reply_markup: cancelRow(keyboard) });
  }

  async function askIdentity(ctx: BotContext): Promise<void> {
    ctx.session.step = 'choose_identity';
    const keyboard = new InlineKeyboard()
      .text(buttons.named, 'm:id:named')
      .row()
      .text(buttons.anonymous, 'm:id:anon');
    await ctx.reply(member.chooseIdentity, { reply_markup: cancelRow(keyboard) });
  }

  async function afterIdentity(ctx: BotContext): Promise<void> {
    const type = ctx.session.draft.type!;
    if (type === 'FEEDBACK') {
      ctx.session.step = 'choose_sentiment';
      const keyboard = new InlineKeyboard()
        .text(buttons.positive, 'm:sent:POSITIVE')
        .text(buttons.negative, 'm:sent:NEGATIVE');
      await ctx.reply(member.chooseSentiment, { reply_markup: cancelRow(keyboard) });
      return;
    }
    ctx.session.step = 'enter_body';
    await ctx.reply(`${bodyPrompt(type)}\n\n${member.lengthHint}`);
  }

  async function showPreview(ctx: BotContext): Promise<void> {
    const draft = ctx.session.draft;
    if (!isDraftComplete(draft)) {
      reset(ctx);
      await ctx.reply(member.expiredButton);
      return;
    }
    ctx.session.step = 'preview';
    const lines = [member.previewTitle, ''];
    lines.push(`${labels.type}: ${caseKindLabel(draft.type, draft.sentiment)}`);
    lines.push(`${labels.to}: ${draftRouteDescription(routing, draft)}`);
    lines.push(`${labels.sentAs}: ${draft.anonymous ? labels.anonymous : labels.withYourName}`);
    const seenBy =
      draft.routeKey === SENSITIVE_ROUTE
        ? audience.sensitive
        : draft.routeKey === GLOBAL_ROUTE
          ? audience.global
          : audience.team;
    lines.push(`${labels.seenBy}: ${seenBy}`);
    lines.push('', draft.body);
    if (draft.solution) lines.push('', `${labels.proposedSolution}:`, draft.solution);
    const keyboard = new InlineKeyboard().text(buttons.send, 'm:send').text(buttons.cancel, 'm:cancel');
    await ctx.reply(lines.join('\n'), { reply_markup: keyboard });
  }

  async function submit(ctx: BotContext): Promise<void> {
    const draft = ctx.session.draft;
    if (ctx.session.step !== 'preview' || !isDraftComplete(draft) || !ctx.from) {
      reset(ctx);
      await ctx.reply(member.expiredButton);
      return;
    }
    const memberId = ctx.from.id;
    if (!rateLimiter.tryConsume(memberId)) {
      reset(ctx);
      await ctx.reply(member.rateLimited);
      return;
    }
    // The identity is read only for a named case. For an anonymous case
    // nothing from the update reaches the case service.
    const submitter = draft.anonymous ? null : namedIdentity(ctx);
    if (!draft.anonymous && !submitter) {
      rateLimiter.refund(memberId);
      reset(ctx);
      await ctx.reply(member.sendFailed);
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
    reset(ctx);
    let created: Awaited<ReturnType<CaseService['createCase']>>;
    try {
      created = await cases.createCase(input, submitter);
    } catch (error) {
      rateLimiter.refund(memberId);
      logError(logger, error, 'case_create_failed');
      await ctx.reply(member.sendFailed);
      return;
    }
    const { record, accessKey } = created;
    const confirmation = record.anonymous
      ? member.sentAnonymous(record.reference, accessKey)
      : member.sentNamed(record.reference, accessKey);
    // The key exists only in this message, so a failed send is retried.
    try {
      await withRetry(() => ctx.reply(confirmation), {
        delaysMs: CONFIRMATION_RETRY_DELAYS_MS,
        sleep,
        onFailure: (error) => logError(logger, error, 'confirmation_send_failed'),
      });
    } catch {
      // Logged above by name and code; the case stays valid.
    }
    if (!record.anonymous) await delivery.deliverNamedCase(record);
  }

  async function showStatus(ctx: BotContext, key: string): Promise<void> {
    reset(ctx);
    const record = await cases.findByAccessKey(key);
    if (!record) {
      await ctx.reply(member.keyNotFound);
      return;
    }
    ctx.session.status = { caseId: record.id, expiresAt: now() + STATUS_CONTEXT_TTL_MS };
    const { parts, keyboard } = await renderStatus(record);
    for (let i = 0; i < parts.length; i += 1) {
      const last = i === parts.length - 1;
      await ctx.reply(parts[i]!, last && keyboard ? { reply_markup: keyboard } : {});
    }
  }

  async function renderStatus(record: CaseRecord): Promise<{ parts: string[]; keyboard: InlineKeyboard | null }> {
    const events = await cases.listEvents(record.id);
    const lines = [member.statusHeader(record.reference), ''];
    lines.push(`${labels.type}: ${typeLabel[record.type]}`);
    lines.push(`${labels.to}: ${delivery.routeDescription(record)}`);
    lines.push(`${labels.sent}: ${record.submittedOn}${record.anonymous ? ` ${labels.anonymousSuffix}` : ''}`);
    lines.push(`${labels.status}: ${statusLabel[record.status]}`);
    lines.push('', record.body);
    if (record.solution) lines.push('', `${labels.proposedSolution}:`, record.solution);
    const history = events.map(eventLine).filter((l): l is string => l !== null);
    if (history.length > 0) lines.push('', `${labels.history}:`, ...history.flatMap((l) => [l, '']));
    const pendingWithdrawal = events.some((e) => e.kind === 'WITHDRAWN' && e.deliveryPending);
    const keyboard =
      isOpen(record.status) && !pendingWithdrawal
        ? new InlineKeyboard().text(buttons.addDetail, 'm:detail').text(buttons.withdraw, 'm:withdraw')
        : null;
    return { parts: splitMessage(lines.join('\n').trimEnd()), keyboard };
  }

  priv.command('start', async (ctx) => {
    reset(ctx);
    await ctx.reply(member.start, { reply_markup: mainMenu() });
  });

  // The member's own Telegram id, for a manager to hand to the admin. It is
  // neither stored nor logged.
  priv.command('myid', async (ctx) => {
    await ctx.reply(member.myId(ctx.from.id));
  });

  priv.command('privacy', async (ctx) => {
    await ctx.reply(member.privacy(routing.privacyContact));
  });

  priv.command('cancel', async (ctx) => {
    reset(ctx);
    await ctx.reply(member.cancelled);
  });

  priv.command('status', async (ctx) => {
    reset(ctx);
    const key = ctx.match.trim();
    if (!key) {
      ctx.session.step = 'awaiting_key';
      await ctx.reply(member.askKey);
      return;
    }
    await showStatus(ctx, key);
  });

  priv.callbackQuery(/^m:/, async (ctx) => {
    const data = ctx.callbackQuery.data;
    const step = ctx.session.step;
    const draft = ctx.session.draft;
    await ctx.answerCallbackQuery();

    if (data === 'm:new') return startNewCase(ctx);
    if (data === 'm:check') {
      reset(ctx);
      ctx.session.step = 'awaiting_key';
      await ctx.reply(member.askKey);
      return;
    }
    if (data === 'm:privacy') {
      await ctx.reply(member.privacy(routing.privacyContact));
      return;
    }
    if (data === 'm:cancel') {
      reset(ctx);
      await ctx.reply(member.cancelled);
      return;
    }

    const typeMatch = /^m:type:(IDEA|FEEDBACK|PERSON|COMPLIANCE)$/.exec(data);
    if (typeMatch && step === 'choose_type') {
      const type = typeMatch[1] as CaseType;
      ctx.session.draft = { type };
      if (type === 'IDEA' || type === 'FEEDBACK') {
        ctx.session.step = 'choose_department';
        const keyboard = new InlineKeyboard();
        for (const dept of routing.departments) keyboard.text(dept.label, `m:dept:${dept.key}`).row();
        await ctx.reply(member.chooseDepartment, { reply_markup: cancelRow(keyboard) });
      } else {
        ctx.session.step = 'choose_route';
        const keyboard = new InlineKeyboard()
          .text(buttons.routeSensitive, 'm:route:sensitive')
          .row()
          .text(buttons.routeGlobal, 'm:route:global');
        await ctx.reply(member.chooseRoute, { reply_markup: cancelRow(keyboard) });
      }
      return;
    }

    const deptMatch = /^m:dept:([A-Z0-9_]+)$/.exec(data);
    if (deptMatch && step === 'choose_department') {
      const dept = findDepartment(routing, deptMatch[1]!);
      if (!dept) {
        reset(ctx);
        await ctx.reply(member.expiredButton);
        return;
      }
      draft.department = dept.key;
      draft.routeKey = TEAM_ROUTE;
      if (dept.regions) {
        ctx.session.step = 'choose_region';
        const keyboard = new InlineKeyboard();
        dept.regions.forEach((region, index) => keyboard.text(region, `m:region:${index}`).row());
        await ctx.reply(member.chooseRegion, { reply_markup: cancelRow(keyboard) });
        return;
      }
      return askIdentity(ctx);
    }

    const regionMatch = /^m:region:(\d+)$/.exec(data);
    if (regionMatch && step === 'choose_region' && draft.department) {
      const region = findDepartment(routing, draft.department)?.regions?.[Number(regionMatch[1])];
      if (!region) {
        reset(ctx);
        await ctx.reply(member.expiredButton);
        return;
      }
      draft.region = region;
      return askIdentity(ctx);
    }

    const routeMatch = /^m:route:(sensitive|global)$/.exec(data);
    if (routeMatch && step === 'choose_route') {
      draft.routeKey = routeMatch[1] === 'global' ? GLOBAL_ROUTE : SENSITIVE_ROUTE;
      return askIdentity(ctx);
    }

    if (data === 'm:id:anon' && step === 'choose_identity') {
      draft.anonymous = true;
      ctx.session.step = 'confirm_anonymous';
      const keyboard = new InlineKeyboard()
        .text(buttons.understood, 'm:anonok')
        .row()
        .text(buttons.named, 'm:id:named')
        .row()
        .text(buttons.cancel, 'm:cancel');
      await ctx.reply(member.anonymityNotice, { reply_markup: keyboard });
      return;
    }
    if (data === 'm:id:named' && (step === 'choose_identity' || step === 'confirm_anonymous')) {
      draft.anonymous = false;
      return afterIdentity(ctx);
    }
    if (data === 'm:anonok' && step === 'confirm_anonymous') {
      return afterIdentity(ctx);
    }

    const sentimentMatch = /^m:sent:(POSITIVE|NEGATIVE)$/.exec(data);
    if (sentimentMatch && step === 'choose_sentiment') {
      draft.sentiment = sentimentMatch[1] as 'POSITIVE' | 'NEGATIVE';
      ctx.session.step = 'enter_body';
      await ctx.reply(`${member.promptFeedback}\n\n${member.lengthHint}`);
      return;
    }

    if (data === 'm:send' && step === 'preview') return submit(ctx);

    if (data === 'm:detail' || data === 'm:withdraw' || data === 'm:withdraw:yes' || data === 'm:withdraw:no') {
      const caseId = statusCaseId(ctx);
      if (!caseId) {
        reset(ctx);
        await ctx.reply(member.statusExpired);
        return;
      }
      if (data === 'm:detail') {
        ctx.session.step = 'enter_addition';
        await ctx.reply(`${member.promptAddition}\n\n${member.lengthHint}`);
        return;
      }
      if (data === 'm:withdraw') {
        ctx.session.step = 'confirm_withdraw';
        const keyboard = new InlineKeyboard()
          .text(buttons.confirmWithdraw, 'm:withdraw:yes')
          .text(buttons.keepCase, 'm:withdraw:no');
        await ctx.reply(member.confirmWithdraw, { reply_markup: keyboard });
        return;
      }
      if (step !== 'confirm_withdraw') {
        reset(ctx);
        await ctx.reply(member.expiredButton);
        return;
      }
      // The withdrawal action finishes here either way.
      reset(ctx);
      if (data === 'm:withdraw:no') {
        await ctx.reply(member.cancelled);
        return;
      }
      const result = await cases.requestWithdraw(caseId);
      if (!result.ok) {
        await ctx.reply(result.reason === 'withdrawal_pending' ? member.withdrawalPendingLine : member.caseClosed);
        return;
      }
      if (result.applied) {
        await ctx.reply(member.withdrawn);
        await delivery.deliverNamedEvent(result.record, result.event);
      } else {
        await ctx.reply(member.withdrawalRequested);
      }
      return;
    }

    // A button from an earlier step or an earlier conversation.
    await ctx.reply(member.expiredButton);
  });

  priv.on('message:text', async (ctx) => {
    const text = ctx.message.text.trim();
    const step = ctx.session.step;

    if (step === 'awaiting_key') return showStatus(ctx, text);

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
      if (ctx.session.draft.type === 'IDEA') {
        ctx.session.step = 'enter_solution';
        await ctx.reply(`${member.promptSolution}\n\n${member.lengthHint}`);
        return;
      }
      return showPreview(ctx);
    }
    if (step === 'enter_solution') {
      ctx.session.draft.solution = text;
      return showPreview(ctx);
    }
    if (step === 'enter_addition') {
      const caseId = statusCaseId(ctx);
      // The add-detail action finishes here either way.
      reset(ctx);
      if (!caseId) {
        await ctx.reply(member.statusExpired);
        return;
      }
      const result = await cases.addDetail(caseId, text);
      if (!result.ok) {
        await ctx.reply(result.reason === 'withdrawal_pending' ? member.withdrawalPendingLine : member.caseClosed);
        return;
      }
      if (result.record.anonymous) {
        await ctx.reply(member.additionSavedAnonymous);
      } else {
        await ctx.reply(member.additionSaved);
        await delivery.deliverNamedEvent(result.record, result.event);
      }
      return;
    }

    await ctx.reply(step === 'idle' ? member.idleHint : member.useButtons);
  });

  // Photos, files, voice, stickers and every other non-text message.
  priv.on('message', async (ctx) => {
    await ctx.reply(member.nonText);
  });

  return composer;
}
