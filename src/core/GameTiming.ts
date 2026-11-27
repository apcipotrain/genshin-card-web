/** Shared decision timing for the local UI and authoritative multiplayer host. */
export const HUMAN_DECISION_TIMEOUT_MS = 15_000;
export const DEFAULT_AI_DECISION_DELAY_MS = 1_600;

export const AI_DECISION_DELAYS = [300, 500, 800, 1200, 1600, 2000, 2500, 3000, 5000] as const;

export function normalizeAIDecisionDelay(value: unknown): number {
  const delay = Number(value);
  return AI_DECISION_DELAYS.some(allowed => allowed === delay) ? delay : DEFAULT_AI_DECISION_DELAY_MS;
}
