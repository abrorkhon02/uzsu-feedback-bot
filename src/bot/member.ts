import { Composer, InlineKeyboard, session } from 'grammy';
import { findDepartment, GLOBAL_ROUTE, SENSITIVE_ROUTE, TEAM_ROUTE } from '../config';
import { normalizeAccessKey, normalizeReference, UUID_SOURCE } from '../domain/keys';
import type { CaseType } from '../domain/domain.types';
import { logError } from '../logger';
import { DAILY_ADDITION_LIMIT, MAX_MEMBER_TEXT } from '../domain/limits';
import { initialSession } from './context';
import { backTo, bound, isBuilderStep, isTeamType, menuKeyboard, newDraftToken } from './memberScreens';
import { isNotModified } from '../services/telegramErrors';
import { memberActions } from './memberActions';
import type { MemberDeps } from './member.types';
import type { BotContext, SessionData } from './context.types';
import { buttons, menu } from '../copy/common';
import { member, toast } from '../copy/member';

/** Never anything secret: a page number or a case id. */
const MY_PAGE = /^m:mine:p:(\d{1,4})$/;
const MY_CASE = new RegExp(`^m:mine:c:(${UUID_SOURCE})$`);

const KEY_SHAPE = /^[0-9A-Za-z]{4}([- ])[0-9A-Za-z]{4}\1[0-9A-Za-z]{4}\1[0-9A-Za-z]{4}$/;

export function memberComposer(deps: MemberDeps): Composer<BotContext> {
  const { routing, cases, store, delivery, rateLimiter, caps, logger, sessions } = deps;
  const composer = new Composer<BotContext>();
  const priv = composer.chatType('private');

  // Drafts and the /status context live only in process memory.
  priv.use(session<SessionData, BotContext>({ initial: initialSession, storage: sessions }));

  const {
    stripButtons,
    reset,
    onBuilder,
    showStep,
    sendMenu,
    startNewCase,
    submit,
    sendStatusView,
    lookUp,
    myCasesScreen,
    showMyCases,
    ownCase,
    askKey,
    statusCaseId,
    stale,
  } = memberActions(deps);

  // Anything but the member's own named case opens the key prompt, with no hint whether the case exists.
  priv.command('start', async (ctx) => {
    const link = /^case_(\S*)$/.exec(ctx.match.trim());
    if (!link) return startNewCase(ctx, true);
    const reference = normalizeReference(link[1]!);
    const found = reference ? await store.findCaseByReference(reference) : null;
    const record = found ? await ownCase(ctx, found.id) : null;
    if (!record) return askKey(ctx);
    await reset(ctx);
    await sendStatusView(ctx, record);
  });
  priv.command('new', (ctx) => startNewCase(ctx));
  priv.hears(menu.newCase, (ctx) => startNewCase(ctx));

  // Neither stored nor logged.
  priv.command('myid', async (ctx) => {
    await ctx.reply(member.myId(ctx.from.id), { reply_markup: menuKeyboard() });
  });

  const showPrivacy = (ctx: BotContext) => sendMenu(ctx, member.privacy(routing.privacyContact, routing.sensitive !== undefined));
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
    const current = onBuilder(ctx) && token !== undefined && token === ctx.session.draftToken;
    const step = ctx.session.step;
    const draft = ctx.session.draft;
    const tapped = ctx.callbackQuery.message?.message_id;

    if (data === 'm:new') {
      await ctx.answerCallbackQuery();
      if (tapped !== ctx.session.builderId) await stripButtons(ctx, tapped);
      return startNewCase(ctx);
    }
    // Nothing ties the viewed case to the list.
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

    const pageMatch = MY_PAGE.exec(data);
    if (pageMatch) {
      await ctx.answerCallbackQuery();
      const { text, keyboard } = await myCasesScreen(ctx, Number(pageMatch[1]));
      try {
        await ctx.editMessageText(text, { reply_markup: keyboard });
      } catch (error) {
        if (!isNotModified(error)) logError(logger, error, 'my_cases_edit_failed');
      }
      return;
    }
    const caseMatch = MY_CASE.exec(data);
    if (caseMatch) {
      // Checked on every tap: any case but the presser's own named one, anonymous ones included, is unknown.
      const record = await ownCase(ctx, caseMatch[1]!);
      if (!record) {
        await ctx.answerCallbackQuery({ text: toast.caseNotFound });
        return;
      }
      await ctx.answerCallbackQuery();
      await reset(ctx);
      return sendStatusView(ctx, record);
    }

    const typeMatch = /^m:type:(IDEA|FEEDBACK|PERSON|COMPLIANCE)$/.exec(data);
    if (typeMatch) {
      if (onBuilder(ctx) && !current) return stale(ctx);
      const fresh = !(current && step === 'choose_type');
      await ctx.answerCallbackQuery(fresh ? { text: toast.staleStep } : undefined);
      if (!ctx.from || rateLimiter.remaining(ctx.from.id) === 0) {
        await stripButtons(ctx, tapped);
        await reset(ctx);
        return sendMenu(ctx, member.rateLimited);
      }
      if (caps.cases.remaining() === 0) {
        await stripButtons(ctx, tapped);
        await reset(ctx);
        return sendMenu(ctx, member.dailyCapReached);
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
      if (onBuilder(ctx) && !current) return stale(ctx);
      if (!current) {
        await ctx.answerCallbackQuery({ text: toast.nothingToCancel });
        if (!onBuilder(ctx)) await stripButtons(ctx, tapped);
        return;
      }
      await ctx.answerCallbackQuery();
      ctx.session.builderId = null;
      await reset(ctx);
      await ctx.editMessageText(member.cancelled);
      return;
    }

    if (!current && !['m:detail', 'm:withdraw'].includes(data)) return stale(ctx);

    if (data === 'm:back' && isBuilderStep(step)) {
      const previous = backTo(routing, step, draft);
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
      if (routeMatch[1] === 'sensitive' && caps.sensitive.remaining() === 0) {
        await stripButtons(ctx, tapped);
        await reset(ctx);
        return sendMenu(ctx, member.dailyCapReached);
      }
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
      const record = await store.findCaseById(caseId);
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
      if (!caps.additions.tryConsume()) {
        await reset(ctx);
        await ctx.reply(member.dailyCapReached);
        return;
      }
      let result: Awaited<ReturnType<typeof cases.addDetail>>;
      try {
        result = await cases.addDetail(caseId, text);
      } catch (error) {
        caps.additions.refund();
        throw error;
      }
      await reset(ctx);
      if (!result.ok) {
        caps.additions.refund();
        await ctx.reply(result.reason === 'limit' ? member.additionLimited(DAILY_ADDITION_LIMIT) : member.caseClosed);
      } else {
        await ctx.reply(member.additionSaved);
        await delivery.deliverSubmitterEvent(result.record, result.event);
      }
      const record = await store.findCaseById(caseId);
      if (record) await sendStatusView(ctx, record);
      return;
    }

    if (step === 'awaiting_key' || (KEY_SHAPE.test(text) && normalizeAccessKey(text))) return lookUp(ctx, text);

    if (isBuilderStep(step) && ctx.session.builderId) {
      return showStep(ctx, step, { edit: false });
    }
    await reset(ctx);
    await sendMenu(ctx, member.idleHint);
  });

  priv.on('message', async (ctx) => {
    await ctx.reply(member.nonText);
  });

  return composer;
}
