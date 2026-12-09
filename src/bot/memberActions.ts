import { InlineKeyboard } from 'grammy';
import { SENSITIVE_ROUTE } from '../config';
import type { DailyCap } from '../domain/dailyCap';
import { berlinDate } from '../domain/dates';
import type { CaseRecord } from '../domain/domain.types';
import { logError } from '../logger';
import type { CaseService } from '../services/caseService';
import { withRetry } from '../text';
import { scrubSession, STATUS_CONTEXT_TTL_MS } from './context';
import {
  isBuilderStep,
  isDraftComplete,
  menuKeyboard,
  MY_CASES_PAGE,
  myCasesPageCount,
  myCasesView,
  namedIdentity,
  newDraftToken,
  screen,
  statusKeyboard,
  statusView,
} from './memberScreens';
import { isNotModified } from '../services/telegramErrors';
import type { BuilderStep, MemberDeps, Screen, ShowStepOptions, MemberActions } from './member.types';
import type { BotContext } from './context.types';

import { buttons } from '../copy/common';
import { member, toast } from '../copy/member';

const CONFIRMATION_RETRY_DELAYS_MS = [1000, 3000];

export function memberActions(deps: MemberDeps): MemberActions {
  const { routing, cases, store, delivery, rateLimiter, caps, logger, now, sleep } = deps;
  const currentYear = () => Number(berlinDate(new Date(now())).slice(0, 4));

  async function stripButtons(ctx: BotContext, messageId: number | null | undefined): Promise<void> {
    if (!messageId || !ctx.chat) return;
    try {
      await ctx.api.editMessageReplyMarkup(ctx.chat.id, messageId);
    } catch {
      // Already without buttons, or too old to edit.
    }
  }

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

  function onBuilder(ctx: BotContext): boolean {
    const id = ctx.callbackQuery?.message?.message_id;
    return id !== undefined && id === ctx.session.builderId;
  }

  async function showStep(ctx: BotContext, step: BuilderStep, options: ShowStepOptions): Promise<void> {
    ctx.session.step = step;
    const { text, keyboard } = screen(routing, step, ctx.session.draft, ctx.session.draftToken, options.intro);
    if (options.edit && ctx.callbackQuery?.message) {
      try {
        await ctx.editMessageText(text, { reply_markup: keyboard });
        ctx.session.builderId = ctx.callbackQuery.message.message_id;
        return;
      } catch (error) {
        if (isNotModified(error)) return;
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
    if (caps.cases.remaining() === 0) {
      await sendMenu(ctx, member.dailyCapReached);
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
    const builderId = ctx.session.builderId;
    ctx.session.builderId = null;
    await stripButtons(ctx, builderId);
    const memberId = ctx.from.id;
    if (!rateLimiter.tryConsume(memberId)) {
      await reset(ctx);
      await sendMenu(ctx, member.rateLimited);
      return;
    }
    const takenCaps = [caps.cases, ...(draft.routeKey === SENSITIVE_ROUTE ? [caps.sensitive] : [])];
    const refundCaps = () => takenCaps.forEach((cap) => cap.refund());
    const taken: DailyCap[] = [];
    for (const cap of takenCaps) {
      if (!cap.tryConsume()) {
        taken.forEach((t) => t.refund());
        rateLimiter.refund(memberId);
        if (cap === caps.sensitive) {
          // The report was typed with effort: keep it and show the preview again for a later send.
          await ctx.reply(member.dailyCapReached);
          await showStep(ctx, 'preview', { edit: false });
          return;
        }
        await reset(ctx);
        await sendMenu(ctx, member.dailyCapReached);
        return;
      }
      taken.push(cap);
    }
    // The identity is read only for a named case. For an anonymous case
    // nothing from the update reaches the case service.
    const submitter = draft.anonymous ? null : namedIdentity(ctx);
    if (!draft.anonymous && !submitter) {
      rateLimiter.refund(memberId);
      refundCaps();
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
      refundCaps();
      logError(logger, error, 'case_create_failed');
      await sendMenu(ctx, member.sendFailed);
      return;
    }
    const { record, accessKey } = created;
    const confirmation = record.anonymous
      ? member.sentAnonymous(record.reference, accessKey)
      : member.sentNamed(record.reference, accessKey);
    // The key exists only in this message, so a failed send is retried. A message holds either inline
    // buttons or a reply keyboard, so the menu under the chat follows in a second, silent message.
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

  async function sendStatusView(ctx: BotContext, record: CaseRecord): Promise<void> {
    const parts = statusView(routing, record, await store.listEvents(record.id), currentYear());
    const keyboard = statusKeyboard(record);
    let lastId: number | null = null;
    for (let i = 0; i < parts.length; i += 1) {
      const last = i === parts.length - 1;
      const sent = await ctx.reply(parts[i]!, last ? { reply_markup: keyboard } : {});
      lastId = sent.message_id;
    }
    ctx.session.status = { caseId: record.id, expiresAt: now() + STATUS_CONTEXT_TTL_MS, messageId: lastId };
  }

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

  /** Named cases only: an anonymous case has no stored Telegram id, so it can never appear. */
  async function myCasesScreen(ctx: BotContext, page: number): Promise<Screen> {
    const userId = ctx.from?.id;
    if (userId === undefined) return myCasesView(null, 0);
    let found = await store.listNamedCasesOf(userId, page * MY_CASES_PAGE, MY_CASES_PAGE);
    if (found.total > 0 && found.records.length === 0) {
      page = myCasesPageCount(found.total) - 1;
      found = await store.listNamedCasesOf(userId, page * MY_CASES_PAGE, MY_CASES_PAGE);
    }
    return myCasesView(found, page);
  }

  async function showMyCases(ctx: BotContext): Promise<void> {
    await reset(ctx);
    const { text, keyboard } = await myCasesScreen(ctx, 0);
    await ctx.reply(text, { reply_markup: keyboard });
  }

  async function ownCase(ctx: BotContext, caseId: string): Promise<CaseRecord | null> {
    const record = await store.findCaseById(caseId);
    if (!record || record.anonymous || !record.submitter || !ctx.from) return null;
    return record.submitter.telegramUserId === ctx.from.id ? record : null;
  }

  async function askKey(ctx: BotContext): Promise<void> {
    await reset(ctx);
    ctx.session.step = 'awaiting_key';
    await sendMenu(ctx, member.askKey);
  }

  function statusCaseId(ctx: BotContext): string | null {
    scrubSession(ctx.session, now());
    return ctx.session.status?.caseId ?? null;
  }

  async function stale(ctx: BotContext): Promise<void> {
    await ctx.answerCallbackQuery({ text: toast.staleStep });
    const tapped = ctx.callbackQuery?.message?.message_id;
    const step = ctx.session.step;
    if (tapped === ctx.session.builderId && isBuilderStep(step)) return;
    await stripButtons(ctx, tapped);
    if (ctx.session.builderId && isBuilderStep(step)) {
      await showStep(ctx, step, { edit: false });
      return;
    }
    await reset(ctx);
    await sendMenu(ctx, member.menuPrompt);
  }

  return { stripButtons, reset, onBuilder, showStep, sendMenu, startNewCase, submit, sendStatusView, lookUp, myCasesScreen, showMyCases, ownCase, askKey, statusCaseId, stale };
}
