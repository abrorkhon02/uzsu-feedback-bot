import type { CaseEventRecord } from '../domain/domain.types';
import type { Schedule } from '../scheduler.types';

export interface PushTiming {
  delayMs: number;
  schedule: Schedule;
}

export interface PushDispatchResult {
  pushes: number;
  failures: number;
}

export interface PushMessage {
  text: string;
  events: CaseEventRecord[];
}
