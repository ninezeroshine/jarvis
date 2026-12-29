export interface Budget { work: number; total: number; week: number; credits: boolean }
export interface Reading {
  windows: { limit: string; window: string; usedPct: number; resetsAt: number | null }[];
  credits: { has: boolean; unlimited: boolean } | null;
  reached: string | null;
}
export type JobWindow = Reading["windows"][number];
export interface LongEngine {
  level: string;
  problem(role: string | null, mode: string, levels: readonly { id: string }[], speed?: string): string | null;
  select(reading: Reading, guard: number, now: number): { week?: JobWindow; windows: JobWindow[]; blocked?: JobWindow };
}
export interface Checkpoint { state: "done" | "more" | "blocked"; note: string; inMin?: number }
type Phase = "queued" | "working" | "sleep" | "quota" | "paused" | "survey" | "finished";
export interface LongState extends Budget {
  goal: string;
  phase: Phase;
  reason: string;
  start: number;
  end?: number;
  spent: number;
  since?: number;
  used: number;
  last?: number;
  reset?: number;
  measured?: number;
  wake?: number;
  sleeping?: number;
  grace?: number;
  turns: number;
  asked: boolean;
  stale: number;
  evidence: string[];
  starts?: number[];
  samples?: number;
  missingSince?: number;
  waitWindow?: JobWindow;
  graceReason?: "week" | "work" | "total" | "quota";
  outcome?: "done" | "cut" | "paused";
  card?: boolean;
  pending?: Checkpoint;
  checkpoint?: Checkpoint;
  waitReset?: number;
}

/** Оценка по общему счётчику подписки, без экстраполяции нулевой дельты. */
export function remainingWork(d: LongState) {
  if (d.spent < 15 * 60000 || (d.samples ?? 0) < 2 || d.used <= 0 || d.missingSince !== undefined) return null;
  return Math.max(0, d.week - d.used) * d.spent / d.used;
}
