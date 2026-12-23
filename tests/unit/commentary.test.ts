import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ball, ServerMessage } from '../../shared/protocol.ts';
import { applyBall, initialState } from '../../shared/scoring.ts';
import type { Llm } from '../../server/src/types.ts';
import { MAX_LINE, createCommentator, lineProblem, templateLine } from '../../server/src/ai/commentary.ts';
import { nextBall } from '../../server/src/engine/simulate.ts';
import { DEMO_TEAMS } from '../../server/src/engine/teams.ts';
import { TEAMS, fakeRepo, llmOff, llmSaying, play } from '../helpers/scripted-match.ts';

const SQUADS = TEAMS.flatMap((t) => t.players);
/** Balls 1-7: 1, 4, 0, wide, 6, W (bowled), 2. All from Bilal Sait. */
const { balls } = play('1 4 0 wd 6 W 2', 3);
const [one, four, dot, wide, six, wicket] = balls as [Ball, Ball, Ball, Ball, Ball, Ball];

describe('lineProblem', () => {
  it('has the balls the cases below rely on', () => {
    expect([one.batter, four.batter, dot.batter, wide.batter, six.batter, wicket.wicket?.playerOut]).toEqual(['Arjun Rao', 'Dev Rao', 'Dev Rao', 'Dev Rao', 'Dev Rao', 'Dev Rao']);
    expect(balls.map((b) => `${b.score.runs}/${b.score.wickets}`)).toEqual(['1/0', '5/0', '5/0', '6/0', '12/0', '12/1', '14/1']);
  });
  it.each<[string, Ball, string]>([
    ['a four', four, 'Dev Rao leans into the drive and it races away for four!'], ['the score', four, 'Cracked through the covers by Rao, and the Hawks move to 5/0.'],
    ['shouting', four, 'FOUR! Rao pierces the field.'], ['a six', six, 'Rao launches Sait into the stands. SIX!'], ['a dot', dot, 'Sait lands it on a length and Rao defends.'],
    ['blocking it out', dot, 'Sait starts the over well, Rao blocks it out.'], ['one as a pronoun for the ball', dot, 'Another dot as Sait tests Rao with a straight one.'],
    ['a wide', wide, 'Sait sprays it down leg, wide called.'], ['a wicket', wicket, 'Bowled him! Bilal Sait crashes through Dev Rao.'], ['wickets down', wicket, 'Rao is gone, bowled by Sait, and the Hawks are 12 for 1.'],
    ['a single', one, 'Rao nudges Sait to mid-wicket for a single.'], ['out to the deep', one, 'Rao pushes it out to deep cover for one.'],
  ])('accepts %s', (_n, ball, line) => { expect(lineProblem(line, ball, SQUADS)).toBeNull(); });
  it.each<[string, Ball, string]>([
    ['four on a dot', dot, 'Rao smashes Sait for four!'], ['boundary on a dot', dot, 'Rao finds the boundary off Sait.'], ['six on a four', four, 'Rao launches Sait for a huge six!'], ['maximum on a four', four, 'Maximum from Rao!'],
    ['wicket on a dot', dot, 'Rao is bowled by Sait!'], ['gone', dot, 'Rao is gone!'], ['catch', one, 'Rao is caught in the deep.'], ['dot on a four', four, 'Dot ball from Sait.'], ['beaten on a four', four, 'Rao is beaten by Sait.'],
    ['wrong score', four, 'Rao drives and the Hawks are 45/2.'], ['wrong score in words', four, 'Rao drives for four, the Hawks are twenty-five without loss.'], ['made-up speed', dot, 'Sait fires it in at 145 and Rao blocks.'],
    ['made-up count', four, 'Rao hits his third boundary off Sait.'], ['milestone', four, 'Rao brings up his fifty with a four!'], ['century', six, 'A century for Rao with a six!'],
    ['another player of the match', four, 'Kaul drives Sait for four.'], ['a star', four, 'Kohli drives Sait for four.'], ['a star, mid-sentence', four, 'What a shot by Kohli for four.'], ['a star, shouting', four, 'FOUR! KOHLI does it.'],
    ['wide not bowled', dot, 'Sait bowls a wide.'], ['no-ball for a wide', wide, 'No-ball from Sait.'], ['wrong dismissal', wicket, 'Rao is caught off Sait!'], ['who is out, missing', wicket, 'WICKET! Sait strikes.'], ['wicket not told', wicket, 'Sait bowls a lovely ball to Dev Rao.'],
    ['win', six, 'Rao wins it with a six!'], ['dropped catch', one, 'Rao is dropped and they take a single.'], ['swapped roles', six, 'Sait smashes Rao for six.'], ['over not done', dot, 'Rao defends to end the over.'],
    ['two lines', dot, 'Rao defends.\nNo run.'], ['markup', dot, 'Rao <b>defends</b> it.'], ['link', dot, 'Rao defends, see www.example.com'], ['too long', dot, `Rao defends ${'and defends '.repeat(20)}`], ['empty', dot, ''],
  ])('rejects %s', (_n, ball, line) => { expect(lineProblem(line, ball, SQUADS)).not.toBeNull(); });
});

describe('templateLine', () => {
  it('is always short, true to the ball and the same each time', () => {
    let seed = 7;
    const rng = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x80000000; };
    let state = initialState('demo', 1, DEMO_TEAMS, 20);
    const seen = new Set<string>();
    for (let i = 0; i < 3000; i++) {
      const ball = nextBall(state, { rng });
      state = applyBall(state, ball);
      const line = templateLine(ball);
      expect(line.length).toBeLessThanOrEqual(MAX_LINE);
      expect(lineProblem(line, ball, DEMO_TEAMS.flatMap((t) => t.players)), line).toBeNull();
      expect(templateLine(ball)).toBe(line);
      seen.add(line.replaceAll(ball.batter, 'X').replaceAll(ball.bowler, 'Y').split('.')[0]!);
    }
    expect(seen.size).toBeGreaterThan(30);
  });
});

describe('createCommentator', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  function setup(llm: Llm) {
    const saved = new Map<number, [string, string]>();
    const sent: ServerMessage[] = [];
    const repo = { ...fakeRepo(play('1', 3)), setCommentary: async (_m: string, seq: number, text: string, source: 'ai' | 'template') => { saved.set(seq, [text, source]); } };
    const c = createCommentator({ llm, repo, bus: { publish: async (_m, msg) => { expect(saved.has((msg as { seq: number }).seq)).toBe(true); sent.push(msg); } } });
    return { c, saved, sent, sources: () => [...saved].sort(([a], [b]) => a - b).map(([, [, s]]) => s) };
  }
  const GOOD: Record<number, string> = { 1: 'Rao works Sait away for a single.', 2: 'FOUR! Rao drives Sait.', 3: 'Rao defends against Sait.', 4: 'Sait is wide.', 5: 'SIX! Rao hits Sait.', 6: 'Bowled him! Rao falls to Sait.', 7: 'Two runs to end the over.' };
  const echo = (o: { user: string }, lines = GOOD): string => JSON.stringify(Object.fromEntries(Object.keys(JSON.parse(o.user)).map((k) => [k, lines[Number(k.split(':')[1])]])));

  it('uses templates at once without a model', async () => {
    const t = setup(llmOff);
    for (const b of balls) t.c.onBall(b);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.sources()).toEqual(Array(7).fill('template'));
    expect(t.sent[0]).toEqual({ type: 'commentary', matchId: 'm1', seq: 1, text: templateLine(one), source: 'template' });
  });
  it('batches three balls into one call and stays under 10 calls a minute', async () => {
    const calls: number[] = [];
    const t = setup(llmSaying(async (o) => { calls.push(Object.keys(JSON.parse(o.user)).length); return echo(o); }));
    for (const b of balls.slice(0, 6)) { t.c.onBall(b); await vi.advanceTimersByTimeAsync(2500); }
    await vi.advanceTimersByTimeAsync(5000);
    expect(calls).toEqual([3, 3]);
    expect(t.sources()).toEqual(Array(6).fill('ai'));
    expect(t.saved.get(2)).toEqual(['FOUR! Rao drives Sait.', 'ai']);
  });
  it('limits calls even when balls come every 100 ms, and every ball still gets a line', async () => {
    let calls = 0;
    const t = setup(llmSaying(async () => { calls++; return '{}'; }));
    for (let i = 1; i <= 300; i++) { t.c.onBall({ ...one, seq: i }); await vi.advanceTimersByTimeAsync(100); }
    await vi.advanceTimersByTimeAsync(12_000);
    expect(calls).toBeLessThanOrEqual(8);
    expect(t.saved.size).toBe(300);
  });
  it('replaces only the lines that lie', async () => {
    const t = setup(llmSaying(async (o) => echo(o, { ...GOOD, 2: 'Rao hits his 9th four, 88/3 now.' })));
    for (const b of balls.slice(0, 3)) t.c.onBall(b);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.sources()).toEqual(['ai', 'template', 'ai']);
    expect(t.saved.get(2)![0]).toBe(templateLine(four));
  });
  it.each<[string, Llm['complete']]>([
    ['junk', async () => 'Sorry, I cannot'], ['an array', async () => '[1,2]'], ['wrong types', async () => '{"m1:1":5,"m1:2":null,"m1:3":{"a":1}}'], ['an error', async () => { throw new Error('429'); }],
    ['nothing, ever', () => new Promise(() => {})],
  ])('falls back within 10 s when the model returns %s', async (_n, complete) => {
    const t = setup(llmSaying(complete));
    for (const b of balls.slice(0, 3)) t.c.onBall(b);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.sources()).toEqual(['template', 'template', 'template']);
  });
  it('drops a reply that comes after the deadline', async () => {
    const t = setup(llmSaying((o) => new Promise((r) => { setTimeout(() => r(echo(o)), 11_000); })));
    for (const b of balls.slice(0, 3)) t.c.onBall(b);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(t.sources()).toEqual(['template', 'template', 'template']);
    expect(t.sent.length).toBe(3);
  });
  it('has one call in flight at a time', async () => {
    let flying = 0, most = 0;
    const t = setup(llmSaying(async (o) => { flying++; most = Math.max(most, flying); await new Promise((r) => { setTimeout(r, 7000); }); flying--; return echo(o); }));
    for (let i = 1; i <= 20; i++) { t.c.onBall({ ...one, seq: i }); await vi.advanceTimersByTimeAsync(2500); }
    await vi.advanceTimersByTimeAsync(20_000);
    expect(most).toBe(1);
    expect(t.saved.size).toBe(20);
  });
  it('survives every waiting ball passing its deadline before the next call is allowed', async () => {
    const failures: unknown[] = [];
    const onFailure = (err: unknown): void => { failures.push(err); };
    process.on('unhandledRejection', onFailure);
    try {
      const saved = new Set<number>();
      // Calls 30 s apart and a 10 s deadline: the timer always finds the queue empty.
      const c = createCommentator({ llm: llmSaying(() => new Promise(() => {})), repo: { ...fakeRepo(play('1', 3)), setCommentary: async (_m, seq) => { saved.add(seq); } }, bus: { publish: async () => {} } }, { flushMs: 30_000 });
      for (let i = 1; i <= 8; i++) { c.onBall({ ...one, seq: i }); await vi.advanceTimersByTimeAsync(100); }
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();
      await new Promise((r) => { setImmediate(r); });
      expect(failures).toEqual([]);
      expect(saved.size).toBe(8);
    } finally { process.off('unhandledRejection', onFailure); }
  });
  it('spends no call while nobody is watching', async () => {
    let calls = 0, watched = false;
    const sources: string[] = [];
    const c = createCommentator({ llm: llmSaying(async (o) => { calls++; return echo(o); }), repo: { ...fakeRepo(play('1', 3)), setCommentary: async (_m, _s, _t, source) => { sources.push(source); } }, bus: { publish: async () => {} }, isWatched: () => watched });
    for (const b of balls.slice(0, 3)) c.onBall(b);
    await vi.advanceTimersByTimeAsync(0);
    expect([calls, sources]).toEqual([0, ['template', 'template', 'template']]);
    watched = true;
    for (const b of balls.slice(0, 3)) c.onBall(b);
    await vi.advanceTimersByTimeAsync(100);
    expect([calls, sources.slice(3)]).toEqual([1, ['ai', 'ai', 'ai']]);
  });
  it('closes with a line for every open ball, even with a call out', async () => {
    const t = setup(llmSaying(() => new Promise(() => {})));
    for (const b of balls.slice(0, 5)) t.c.onBall(b);
    await vi.advanceTimersByTimeAsync(100);
    await t.c.close();
    expect(t.saved.size).toBe(5);
    t.c.onBall(wicket);
    await vi.advanceTimersByTimeAsync(0);
    expect(t.saved.size).toBe(6);
  });
  it('still publishes when the line cannot be stored', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const sent: ServerMessage[] = [];
    const c = createCommentator({ llm: llmOff, repo: { ...fakeRepo(play('1', 3)), setCommentary: async () => { throw new Error('db down'); } }, bus: { publish: async (_m, msg) => { sent.push(msg); } } });
    c.onBall(one);
    await c.close();
    expect(sent.length).toBe(1);
  });
});
