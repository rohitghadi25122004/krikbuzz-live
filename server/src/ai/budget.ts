import type { LlmPurpose } from '../types.ts';

export interface BudgetLimits { perMinute: number; perDay: number }
export interface Budget { /** Null when a call may go out (and it is counted), else which limit is used up. */ take(purpose: LlmPurpose): 'minute' | 'day' | null }

/** Fixed shares, so a flood of questions can never use what commentary and moderation need. */
const SHARE: Record<LlmPurpose, number> = { commentary: 0.55, moderation: 0.25, ask: 0.14, summary: 0.06 };

/**
 * Free-tier limits by provider, from their docs in December 2026. Groq and OpenRouter (no credits bought) publish theirs;
 * Google shows Gemini's only inside AI Studio, so that row is a cautious guess: set LLM_MAX_PER_DAY to the real one.
 */
const FREE_TIER: Record<string, BudgetLimits> = {
  groq: { perMinute: 10, perDay: 100 }, gemini: { perMinute: 15, perDay: 500 },
  // Same key as gemini, so it adds nothing to the total.
  'gemini-backup': { perMinute: 0, perDay: 0 },
  openrouter: { perMinute: 20, perDay: 50 }, custom: { perMinute: 30, perDay: 10_000 },
};

export function budgetLimits(providers: { name: string }[], env: NodeJS.ProcessEnv): BudgetLimits {
  const limit = (key: string, fallback: number): number => {
    const raw = env[key]?.trim();
    if (!raw) return fallback;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.floor(n);
    console.warn(`[llm] ${key} must be a number of 0 or more: using ${fallback}`);
    return fallback;
  };
  const sum = (key: keyof BudgetLimits): number => providers.reduce((n, p) => n + (FREE_TIER[p.name] ?? FREE_TIER.custom!)[key], 0);
  return { perMinute: limit('LLM_MAX_PER_MINUTE', sum('perMinute')), perDay: limit('LLM_MAX_PER_DAY', sum('perDay')) };
}

const MINUTE = 60_000, DAY = 24 * 60 * MINUTE;

/**
 * Counted in memory, per server instance: two instances may together use twice the limit, and a restart starts afresh.
 * The day's share is a bucket that holds a quarter and refills with the rest over 24 hours. No 24 hours can go over the
 * limit, and a visitor in the evening still gets some AI after a busy morning.
 */
export function createBudget({ perMinute, perDay }: BudgetLimits): Budget {
  const state = new Map<LlmPurpose, { recent: number[]; tokens: number; at: number }>();
  let all: number[] = [];
  return {
    take(purpose) {
      const now = Date.now();
      const share = perDay * SHARE[purpose];
      // A bucket below 1 could never pay for a call.
      const size = Math.max(share / 4, Math.min(1, share));
      const s = state.get(purpose) ?? { recent: [], tokens: size, at: now };
      state.set(purpose, s);
      s.tokens = Math.min(size, s.tokens + ((now - s.at) * (share - size)) / DAY);
      s.at = now;
      all = all.filter((t) => t > now - MINUTE);
      s.recent = s.recent.filter((t) => t > now - MINUTE);
      if (all.length >= perMinute || s.recent.length >= Math.max(1, Math.floor(perMinute * SHARE[purpose]))) return 'minute';
      if (s.tokens < 1) return 'day';
      s.tokens -= 1;
      s.recent.push(now);
      all.push(now);
      return null;
    },
  };
}
