import { GrammyError, type Api } from 'grammy';
import type { CaseEventRecord, CaseRecord, Clock } from '../domain/domain.types';
import { KeyedLock } from '../keyedLock';
import { logError } from '../logger';
import type { Logger } from '../logger.types';
import { MESSAGE_CHUNK, visibleLength } from '../text';
import type { CaseService } from './caseService';
import type { PushDispatchResult, PushMessage, PushTiming } from './delivery.types';
import { push } from '../copy/member';

export const PUSH_DELAY_MS = 60 * 1000;

/** Status changes and public replies sent to named submitters, once a case has been quiet for the push delay. */
export class SubmitterPushes {
  private readonly lock = new KeyedLock();
  private readonly armed = new Map<string, number>();
  private readonly runs = new Set<Promise<void>>();

  public constructor(
    private readonly api: Api,
    private readonly cases: CaseService,
    private readonly logger: Logger,
    private readonly clock: Clock,
    private readonly timing: PushTiming,
  ) {}

  public queue(caseId: string): void {
    this.arm(caseId, this.clock().getTime() + this.timing.delayMs);
  }

  public async settled(): Promise<void> {
    while (this.runs.size > 0) await Promise.all([...this.runs]);
  }

  public async dispatchDue(): Promise<PushDispatchResult> {
    const result = { pushes: 0, failures: 0 };
    const caseIds = new Set((await this.cases.store.listPushPending()).map((e) => e.caseId));
    for (const caseId of caseIds) {
      try {
        result.pushes += await this.dispatch(caseId);
      } catch (error) {
        result.failures += 1;
        logError(this.logger, error, 'batch_push_failed');
      }
    }
    return result;
  }

  private arm(caseId: string, dueAt: number): void {
    if ((this.armed.get(caseId) ?? 0) >= dueAt) return;
    this.armed.set(caseId, dueAt);
    const delay = Math.max(0, dueAt - this.clock().getTime());
    this.timing.schedule(() => {
      if (this.armed.get(caseId) === dueAt) this.armed.delete(caseId);
      const run = this.dispatch(caseId)
        .then(() => undefined)
        .catch((error: unknown) => logError(this.logger, error, 'push_dispatch_failed'));
      this.runs.add(run);
      void run.finally(() => this.runs.delete(run));
    }, delay);
  }

  /**
   * Anonymous submitters are never pushed to. The pending pushes are re-read
   * under the lock, so a timer and a batch never send one twice.
   */
  private dispatch(caseId: string): Promise<number> {
    return this.lock.run(`push:${caseId}`, async () => {
      const record = await this.cases.store.findCaseById(caseId);
      const pending = await this.cases.store.listPushPending(caseId);
      if (pending.length === 0) return 0;
      if (!record || record.anonymous || !record.submitter) {
        for (const event of pending) await this.cases.store.clearPushPending(event.id);
        return 0;
      }
      const newest = Math.max(...pending.map((e) => e.occurredAt?.getTime() ?? 0));
      const dueAt = newest + this.timing.delayMs;
      if (this.clock().getTime() < dueAt) {
        this.arm(caseId, dueAt);
        return 0;
      }

      const events = await this.cases.store.listEvents(caseId);
      const batch = new Set(pending.map((e) => e.id));
      const lastOutside = Math.max(
        0,
        ...events
          .filter((e) => !batch.has(e.id) && (e.kind === 'STATUS_CHANGE' || e.kind === 'WITHDRAWN'))
          .map((e) => e.seq),
      );
      const items: CaseEventRecord[] = [];
      for (const event of pending) {
        const stale = event.kind === 'STATUS_CHANGE' && event.seq < lastOutside;
        if (stale || this.textOf(record, event) === null) {
          await this.cases.store.clearPushPending(event.id);
          continue;
        }
        items.push(event);
      }
      if (items.length === 0) return 0;

      let sent = 0;
      const messages = this.messagesFor(record, items);
      for (let i = 0; i < messages.length; i += 1) {
        const message = messages[i]!;
        try {
          await this.api.sendMessage(record.submitter.chatId, message.text);
        } catch (error) {
          logError(this.logger, error, 'push_failed');
          if (error instanceof GrammyError && error.error_code === 403) {
            for (const rest of messages.slice(i)) {
              for (const event of rest.events) await this.cases.store.clearPushPending(event.id);
            }
          }
          break;
        }
        for (const event of message.events) {
          if (await this.cases.store.clearPushPending(event.id)) sent += 1;
        }
      }
      return sent;
    });
  }

  private textOf(record: CaseRecord, event: CaseEventRecord): string | null {
    if (event.kind === 'STATUS_CHANGE' && event.toStatus) {
      return push.statusChanged(record.reference, event.toStatus, event.text);
    }
    if (event.kind === 'PUBLIC_REPLY' && event.text) return push.publicReply(record.reference, event.text);
    return null;
  }

  private messagesFor(record: CaseRecord, items: CaseEventRecord[]): PushMessage[] {
    if (items.length === 1) return [{ text: this.textOf(record, items[0]!)!, events: items }];
    const messages: PushMessage[] = [];
    let blocks: string[] = [];
    let events: CaseEventRecord[] = [];
    const flush = () => {
      if (events.length === 0) return;
      messages.push({ text: push.updates(record.reference, blocks), events });
      blocks = [];
      events = [];
    };
    for (const event of items) {
      const block =
        event.kind === 'STATUS_CHANGE' ? push.statusBlock(event.toStatus!, event.text) : push.replyBlock(event.text ?? '');
      if (events.length > 0 && visibleLength(push.updates(record.reference, [...blocks, block])) > MESSAGE_CHUNK) flush();
      blocks.push(block);
      events.push(event);
    }
    flush();
    return messages;
  }
}
