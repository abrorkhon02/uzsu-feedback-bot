export type Stop = () => void;

export type Schedule = (job: () => void, ms: number) => void;
