export type Sleep = (ms: number) => Promise<void>;

export interface RetryOptions {
  delaysMs: number[];
  sleep: Sleep;
  onFailure: (error: unknown, attempt: number) => void;
}
