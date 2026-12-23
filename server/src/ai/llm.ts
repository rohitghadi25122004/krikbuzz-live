import type { Llm, LlmProviderConfig } from '../types.ts';
import { budgetLimits, createBudget } from './budget.ts';
import type { Budget } from './budget.ts';

const GROQ_URL = 'https://api.groq.com/openai/v1';
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1';

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_COOLDOWN_MS = 24 * 60 * 60_000;
/** Below this there is no point in starting a request. */
const MIN_ATTEMPT_MS = 200;
/** Reasoning models spend output tokens before the visible answer. */
const REASONING_TOKENS = 300;

/** Providers in the order they are tried. A provider without its key is left out. */
export function providersFromEnv(env: NodeJS.ProcessEnv): LlmProviderConfig[] {
  const get = (key: string): string => env[key]?.trim() ?? '';
  const out: LlmProviderConfig[] = [];
  const add = (name: string, baseUrl: string, key: string, model: string, fallback: string): void => {
    if (get(key)) out.push({ name, baseUrl, apiKey: get(key), model: get(model) || fallback });
  };
  add('groq', GROQ_URL, 'GROQ_API_KEY', 'GROQ_MODEL', 'openai/gpt-oss-20b');
  add('gemini', GEMINI_URL, 'GEMINI_API_KEY', 'GEMINI_MODEL', 'gemini-3.5-flash-lite');
  // Models are overloaded one at a time, so a second one on the same key covers most 503s.
  add('gemini-backup', GEMINI_URL, 'GEMINI_API_KEY', 'GEMINI_BACKUP_MODEL', 'gemini-3.1-flash-lite');
  // A router that picks whichever free model is up, so there is no model name to go stale.
  add('openrouter', OPENROUTER_URL, 'OPENROUTER_API_KEY', 'OPENROUTER_MODEL', 'openrouter/free');
  // A local server may need no key, so only the address and the model are required.
  if (get('LLM_BASE_URL')) {
    if (get('LLM_MODEL')) out.push({ name: 'custom', baseUrl: get('LLM_BASE_URL').replace(/\/+$/, ''), apiKey: get('LLM_API_KEY'), model: get('LLM_MODEL') });
    else console.warn('[llm] LLM_BASE_URL is set but LLM_MODEL is not: ignoring it');
  }
  return out;
}

/** Retry-After is either seconds or an HTTP date. */
function retryAfterMs(header: string | null): number {
  const seconds = Number(header ?? NaN);
  const ms = header && Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header ?? '') - Date.now();
  return Number.isFinite(ms) ? Math.min(MAX_COOLDOWN_MS, Math.max(1000, ms)) : 30_000;
}

function effort(p: LlmProviderConfig): { reasoning_effort?: string } {
  // Sent only where the model is known to take it: elsewhere an unknown field can be a 400.
  if (p.model.includes('gpt-oss')) return { reasoning_effort: 'low' };
  if (p.name.startsWith('gemini') && /flash-lite|helium/.test(p.model)) return { reasoning_effort: 'minimal' };
  return {};
}

export function createLlm(providers: LlmProviderConfig[], budget: Budget = createBudget(budgetLimits(providers, process.env))): Llm {
  const coolUntil = new Map<LlmProviderConfig, number>();
  const warnedAt = new Map<string, number>();

  /** At most once a minute for each `key`: a busy chat must not flood the log. */
  function warn(key: string, text: string): void {
    if (Date.now() - (warnedAt.get(key) ?? -Infinity) < 60_000) return;
    warnedAt.set(key, Date.now());
    console.warn(`[llm] ${text}`);
  }

  function cool(p: LlmProviderConfig, ms: number, why: string): void {
    coolUntil.set(p, Date.now() + ms);
    warn(`${p.name} ${why}`, `${p.name}: ${why}, skipping it for ${Math.ceil(ms / 1000)}s`);
  }

  async function attempt(p: LlmProviderConfig, o: Parameters<Llm['complete']>[0], timeoutMs: number): Promise<string | null> {
    let res: Response;
    let body: unknown;
    try {
      res = await fetch(`${p.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(p.apiKey ? { Authorization: `Bearer ${p.apiKey}` } : {}) },
        body: JSON.stringify({
          model: p.model,
          messages: [{ role: 'system', content: o.system }, { role: 'user', content: o.user }],
          max_tokens: (o.maxTokens ?? 300) + REASONING_TOKENS,
          temperature: o.temperature ?? 0.4,
          // Some self-hosted servers reject json_object; every JSON prompt also asks for JSON in words.
          ...(o.json && p.name !== 'custom' ? { response_format: { type: 'json_object' } } : {}),
          ...effort(p),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) body = await res.json();
      else await res.body?.cancel();
    } catch (err) {
      const timedOut = (err as Error).name === 'TimeoutError';
      // A short budget (moderation) running out says little about the provider's health.
      if (!timedOut || timeoutMs >= 2000) cool(p, 15_000, timedOut ? 'timed out' : 'unreachable or bad reply');
      return null;
    }
    if (res.status === 429) { cool(p, retryAfterMs(res.headers.get('retry-after')), 'rate limited'); return null; }
    if ([401, 402, 403, 404].includes(res.status)) { cool(p, 5 * 60_000, `HTTP ${res.status} (check its key and model)`); return null; }
    // Overload usually passes in seconds, and a longer rest would cost several batches of commentary.
    if (res.status >= 500) { cool(p, 5000, `HTTP ${res.status}`); return null; }
    if (!res.ok) { warn(`${p.name} ${res.status}`, `${p.name}: HTTP ${res.status}`); return null; }
    const text = (body as { choices?: { message?: { content?: unknown } }[] } | null)?.choices?.[0]?.message?.content;
    return typeof text === 'string' && text.trim() ? text.trim() : null;
  }

  return {
    enabled: providers.length > 0,
    async complete(o) {
      const deadline = Date.now() + (o.timeoutMs ?? DEFAULT_TIMEOUT_MS);
      const purpose = o.purpose ?? 'ask';
      const ready = providers.filter((p) => (coolUntil.get(p) ?? 0) <= Date.now());
      const unavailable = (why: string): Error => {
        warn('unavailable', `no AI for ${purpose}: ${why}. Using the built-in rules and templates.`);
        return new Error(`llm: ${why}`);
      };
      if (providers.length > 0 && ready.length === 0) throw unavailable('every provider is resting');
      for (const [i, p] of ready.entries()) {
        const left = deadline - Date.now();
        if (left < MIN_ATTEMPT_MS) break;
        // Every request counts, also a second one for the same question.
        const spent = budget.take(purpose);
        if (spent) throw unavailable(spent === 'day' ? 'its share of LLM_MAX_PER_DAY is used up for now' : 'its share of LLM_MAX_PER_MINUTE is used up');
        // Keep some time for the next provider in case this one hangs.
        const text = await attempt(p, o, i === ready.length - 1 ? left : Math.ceil(left * 0.6));
        if (text !== null) return text;
      }
      throw new Error(providers.length === 0 ? 'llm: no provider configured' : 'llm: no provider answered');
    },
  };
}
