import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmProviderConfig } from '../../server/src/types.ts';
import { budgetLimits, createBudget } from '../../server/src/ai/budget.ts';
import { createLlm, providersFromEnv } from '../../server/src/ai/llm.ts';

interface Hit { auth: string | undefined; body: Record<string, unknown> }
const servers: Server[] = [];
let warnings: string[] = [];

/** A local stand-in for a provider. `answer` gets the number of the call, from 1. */
async function provider(name: string, answer: (n: number, res: ServerResponse) => void): Promise<{ config: LlmProviderConfig; hits: Hit[] }> {
  const hits: Hit[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { hits.push({ auth: req.headers.authorization, body: JSON.parse(raw) }); answer(hits.length, res); });
  });
  servers.push(server);
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  return { hits, config: { name, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: `secret-${name}`, model: 'm' } };
}
const say = (text: string) => (_: number, res: ServerResponse): void => { res.end(JSON.stringify({ choices: [{ message: { content: text } }] })); };
const status = (code: number, headers: Record<string, string> = {}) => (_: number, res: ServerResponse): void => { res.writeHead(code, headers).end('{"error":"secret detail"}'); };
const ask = { system: 's', user: 'u' };

beforeEach(() => { warnings = []; vi.spyOn(console, 'warn').mockImplementation((...a) => { warnings.push(a.join(' ')); }); });
afterEach(() => { vi.restoreAllMocks(); for (const s of servers.splice(0)) { s.closeAllConnections(); s.close(); } });

describe('providersFromEnv', () => {
  it('is empty without keys, or with blank ones', () => {
    expect(providersFromEnv({})).toEqual([]);
    expect(providersFromEnv({ GROQ_API_KEY: ' ', GEMINI_API_KEY: '' })).toEqual([]);
  });
  it('lists providers in order with defaults and overrides', () => {
    const list = providersFromEnv({ OPENROUTER_API_KEY: 'c', GEMINI_API_KEY: 'b', GEMINI_MODEL: 'other', GROQ_API_KEY: 'a', LLM_BASE_URL: 'http://localhost:1234/v1/', LLM_MODEL: 'local' });
    expect(list.map((p) => [p.name, p.apiKey, p.model])).toEqual([['groq', 'a', 'openai/gpt-oss-20b'], ['gemini', 'b', 'other'], ['gemini-backup', 'b', 'gemini-3.1-flash-lite'], ['openrouter', 'c', 'openrouter/free'], ['custom', '', 'local']]);
    expect(list[4]!.baseUrl).toBe('http://localhost:1234/v1');
  });
  it('does not count the backup Gemini model as extra quota', () => {
    const providers = providersFromEnv({ GEMINI_API_KEY: 'b' });
    expect(providers).toHaveLength(2);
    expect(budgetLimits(providers, {})).toEqual({ perMinute: 15, perDay: 500 });
  });
  it('ignores a custom address without a model', () => { expect(providersFromEnv({ LLM_BASE_URL: 'http://x' })).toEqual([]); });
});

describe('createLlm', () => {
  it('is disabled without providers', async () => {
    const llm = createLlm([]);
    expect(llm.enabled).toBe(false);
    await expect(llm.complete(ask)).rejects.toThrow('no provider');
  });
  it('sends an OpenAI-style request and returns the text', async () => {
    const p = await provider('groq', say(' hello '));
    expect(await createLlm([p.config]).complete({ ...ask, json: true })).toBe('hello');
    expect(p.hits[0]!.auth).toBe('Bearer secret-groq');
    expect(p.hits[0]!.body).toMatchObject({ model: 'm', messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }], response_format: { type: 'json_object' } });
  });
  it('skips a rate-limited provider for as long as it asked', async () => {
    const a = await provider('a', (n, res) => (n === 1 ? status(429, { 'Retry-After': '1' })(n, res) : say('a')(n, res)));
    const b = await provider('b', say('b'));
    const llm = createLlm([a.config, b.config]);
    expect(await llm.complete(ask)).toBe('b');
    expect(await llm.complete(ask)).toBe('b');
    expect(a.hits.length).toBe(1);
    await new Promise((r) => { setTimeout(r, 1050); });
    expect(await llm.complete(ask)).toBe('a');
  });
  it('reads Retry-After as a date too', async () => {
    const a = await provider('a', status(429, { 'Retry-After': new Date(Date.now() + 60_000).toUTCString() }));
    await expect(createLlm([a.config]).complete(ask)).rejects.toThrow();
    expect(warnings[0]).toMatch(/skipping it for (59|60)s/);
  });
  it.each([401, 404, 500, 503])('moves on after HTTP %i and leaves that provider alone', async (code) => {
    const a = await provider('a', status(code)), b = await provider('b', say('b'));
    const llm = createLlm([a.config, b.config]);
    expect(await llm.complete(ask)).toBe('b');
    expect(await llm.complete(ask)).toBe('b');
    expect(a.hits.length).toBe(1);
  });
  it('tries the next provider after an empty or broken reply', async () => {
    const a = await provider('a', say('  ')), b = await provider('b', (_, res) => { res.end('<html>'); }), c = await provider('c', say('c'));
    expect(await createLlm([a.config, b.config, c.config]).complete(ask)).toBe('c');
  });
  it('keeps to the total time when providers hang', async () => {
    const a = await provider('a', () => {}), b = await provider('b', () => {});
    const t0 = Date.now();
    await expect(createLlm([a.config, b.config]).complete({ ...ask, timeoutMs: 1000 })).rejects.toThrow('no provider answered');
    expect(Date.now() - t0).toBeLessThan(1500);
    expect([a.hits.length, b.hits.length]).toEqual([1, 1]);
  });
  it('still reaches the second provider when the first hangs', async () => {
    const a = await provider('a', () => {}), b = await provider('b', say('b'));
    expect(await createLlm([a.config, b.config]).complete({ ...ask, timeoutMs: 800 })).toBe('b');
  });
  it('never logs a key or a reply body', async () => {
    const a = await provider('a', status(401)), b = await provider('b', status(429)), c = await provider('c', status(500));
    await expect(createLlm([a.config, b.config, c.config]).complete(ask)).rejects.toThrow();
    expect(warnings.length).toBe(3);
    expect(warnings.join('\n')).not.toMatch(/secret/);
  });
});

describe('the call budget', () => {
  afterEach(() => { vi.useRealTimers(); });
  const DAY = 24 * 60 * 60_000;

  it('takes its limits from the environment, else from the free tiers of the providers', () => {
    expect(budgetLimits([{ name: 'groq' }], {})).toEqual({ perMinute: 10, perDay: 100 });
    expect(budgetLimits([{ name: 'groq' }, { name: 'openrouter' }], {})).toEqual({ perMinute: 30, perDay: 150 });
    expect(budgetLimits([{ name: 'gemini' }], { LLM_MAX_PER_MINUTE: '7', LLM_MAX_PER_DAY: '0' })).toEqual({ perMinute: 7, perDay: 0 });
    expect(budgetLimits([{ name: 'groq' }], { LLM_MAX_PER_DAY: 'lots' }).perDay).toBe(100);
  });
  it('lets a flood of questions use only its own share', () => {
    const b = createBudget({ perMinute: 20, perDay: 100_000 });
    let asked = 0;
    for (let i = 0; i < 5000; i++) if (b.take('ask') === null) asked++;
    expect(asked).toBe(2);
    let lines = 0, checks = 0;
    for (let i = 0; i < 100; i++) { if (b.take('commentary') === null) lines++; if (b.take('moderation') === null) checks++; }
    expect([lines, checks]).toEqual([11, 5]);
  });
  it('never passes the daily limit in any 24 hours, and has some left later in the day', () => {
    vi.useFakeTimers({ now: 0 });
    const b = createBudget({ perMinute: 1000, perDay: 500 });
    const used: number[] = [];
    for (let t = 0; t < 2 * DAY; t += 60_000) {
      vi.setSystemTime(t);
      for (const p of ['commentary', 'moderation', 'ask', 'summary'] as const) for (let i = 0; i < 20; i++) if (b.take(p) === null) used.push(t);
    }
    for (let start = 0; start <= DAY; start += 60 * 60_000) expect(used.filter((t) => t >= start && t < start + DAY).length).toBeLessThanOrEqual(500);
    expect(used.filter((t) => t > DAY - 60 * 60_000 && t < DAY).length).toBeGreaterThan(5);
  });
  it('makes no call at all with a limit of 0', () => {
    expect(createBudget({ perMinute: 10, perDay: 0 }).take('commentary')).toBe('day');
    expect(createBudget({ perMinute: 0, perDay: 10 }).take('commentary')).toBe('minute');
  });
  it('stops requests when it is used up, and says so once', async () => {
    const p = await provider('a', say('hi'));
    const llm = createLlm([p.config], createBudget({ perMinute: 20, perDay: 1000 }));
    const results = await Promise.allSettled(Array.from({ length: 30 }, () => llm.complete({ ...ask, purpose: 'ask' })));
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(2);
    expect(p.hits.length).toBe(2);
    expect(warnings).toEqual([expect.stringContaining('no AI for ask: its share of LLM_MAX_PER_MINUTE')]);
    expect(await llm.complete({ ...ask, purpose: 'moderation' })).toBe('hi');
  });
  it('logs once when every provider is resting', async () => {
    const p = await provider('a', status(429, { 'Retry-After': '60' }));
    const llm = createLlm([p.config]);
    for (let i = 0; i < 5; i++) await expect(llm.complete(ask)).rejects.toThrow();
    expect(p.hits.length).toBe(1);
    expect(warnings.filter((w) => w.includes('every provider is resting')).length).toBe(1);
  });
});
