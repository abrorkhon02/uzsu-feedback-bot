import { dmRecipients, workGroupOf } from '../config';
import type { RoutingConfig } from '../config.types';
import type { CaseStore } from '../store/store.types';
import type { PostingOrderOptions } from './heldOrder.types';

/**
 * Per chat, the cases whose copies or notices /takeanap held, in the order they were first held,
 * so /wakeup posts them in that order. Memory only: after a restart they post by submission date.
 */
export class HeldOrder {
  private readonly held = new Map<number, string[]>();

  public constructor(
    private readonly routing: RoutingConfig,
    private readonly store: CaseStore,
  ) {}

  public hold(chatId: number, caseId: string): void {
    const list = this.held.get(chatId) ?? [];
    if (!list.includes(caseId)) list.push(caseId);
    this.held.set(chatId, list);
  }

  public async order(
    caseIds: string[],
    options: PostingOrderOptions = {},
  ): Promise<string[]> {
    const chatId = options.chatId ?? this.routing.team.chatId;
    const group = workGroupOf(this.routing, chatId);
    const order = this.held.get(chatId) ?? [];
    const rank = (id: string) => {
      const index = order.indexOf(id);
      return index === -1 ? Number.POSITIVE_INFINITY : index;
    };
    const keyed = await Promise.all(
      caseIds.map(async (id) => ({ id, record: await this.store.findCaseById(id) })),
    );
    const inChat = (routeKey: string | undefined) =>
      routeKey !== undefined && (group ? routeKey === group.routeKey : dmRecipients(this.routing, routeKey).includes(chatId));
    return keyed
      .filter((k) => !options.onlyChat || inChat(k.record?.routeKey))
      .sort(
        (a, b) =>
          rank(a.id) - rank(b.id) ||
          (a.record?.submittedOn ?? '').localeCompare(b.record?.submittedOn ?? '') ||
          (a.record?.reference ?? '').localeCompare(b.record?.reference ?? ''),
      )
      .map((k) => k.id);
  }

  public async prune(): Promise<void> {
    if (this.held.size === 0) return;
    const checked = new Map([...this.held].map(([chatId, ids]) => [chatId, new Set(ids)]));
    const pending = new Set(await this.store.listCaseIdsWithPendingDelivery());
    for (const [chatId, ids] of this.held) {
      const before = checked.get(chatId) ?? new Set<string>();
      const kept = ids.filter((id) => !before.has(id) || pending.has(id));
      if (kept.length > 0) this.held.set(chatId, kept);
      else this.held.delete(chatId);
    }
  }
}
