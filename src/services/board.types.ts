export type BoardOutcome = 'updated' | 'current' | 'held' | 'failed';

export interface BoardUpdateOptions {
  force?: boolean;
  existingOnly?: boolean;
}
