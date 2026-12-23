import { describe, expect, it } from 'vitest';
import type { InningsSummary, ServerMessage } from '../../shared/protocol.ts';
import type { Llm } from '../../server/src/types.ts';
import { createSummarizer, summaryFacts, summaryProblem, templateSummary } from '../../server/src/ai/summary.ts';
import { TEAMS, fakeRepo, llmOff, llmSaying, play } from '../helpers/scripted-match.ts';

/** Hawks 34/2 in 3 overs (14, 3, 17); Rhinos chase 35 and win by 9 wickets. */
const match = play('1 4 0 wd 6 W 2  0 0 1 lb1 Wc 1  6 6 0 1 4 0   4 1 W 6 0 0  4 1 6 6 6 6', 3);
const firstEnd = match.balls.find((b) => b.innings === 1 && b.inningsComplete)!;
const secondEnd = match.balls.at(-1)!;
const facts = summaryFacts(match.state, match.balls, 1);
const facts2 = summaryFacts(match.state, match.balls, 2);
const SQUADS = TEAMS.flatMap((t) => t.players);
const problem = (text: string, f = facts) => summaryProblem(text, f, 500, SQUADS);

describe('facts', () => {
  it('match the deliveries', () => {
    expect(facts).toMatchObject({ battingTeam: 'Harbour Hawks', total: '34/2', overs: '3.0', target: 35, result: null, bestOver: { over: 3, runs: 17, bowler: 'Daniel Fonseca' }, fours: 2, sixes: 3, extras: 2 });
    for (const b of facts.topBatters) expect(b.runs, b.name).toBe(match.balls.filter((x) => x.batter === b.name).reduce((n, x) => n + x.runsBat, 0));
    expect(facts2.result).toBe('River Rhinos won by 9 wickets');
  });
});

describe('summaryProblem', () => {
  const top = facts.topBatters[0]!;
  it('accepts true text, and its own templates', () => {
    expect(problem(`Harbour Hawks finished on 34/2 in 3 overs. ${top.name} made ${top.runs} off ${top.balls} balls, while Chetan Vora took 1/2.`)).toBeNull();
    expect(problem('River Rhinos won by 9 wickets.', facts2)).toBeNull();
    for (const f of [facts, facts2]) { const t = templateSummary(f); for (const s of [t.text, ...t.highlights]) expect(problem(s, f), s).toBeNull(); }
  });
  it.each([
    ['a wrong total', 'Harbour Hawks finished on 134/2.'], ['a wrong word number', 'Harbour Hawks lost six wickets for forty-one.'], ["the total as a player's", `${top.name} smashed 34 today.`],
    ['a stranger', 'Kohli steers Harbour Hawks to 34/2.'], ['someone who did nothing', 'Omar Farooqi was the star for Harbour Hawks.'], ['a win nobody had', 'Harbour Hawks won the match.'], ['a milestone', `${top.name} hit a superb half-century.`],
    ['a dropped catch', 'River Rhinos dropped two catches.'], ['markup', '**Harbour Hawks** <b>34/2</b>'],
  ])('rejects %s', (_n, text) => { expect(problem(text)).not.toBeNull(); });
  it('rejects the wrong winner', () => { expect(problem('Harbour Hawks beat River Rhinos.', facts2)).toBe('result'); });
});

describe('createSummarizer', () => {
  function setup(llm: Llm, watched = true) {
    const saved: InningsSummary[] = [], sent: ServerMessage[] = [];
    const s = createSummarizer({ llm, isWatched: () => watched, repo: { ...fakeRepo(match), saveSummary: async (x) => { saved.push(x); } }, bus: { publish: async (_m, msg) => { expect(saved.length).toBe(1); sent.push(msg); } } });
    return { s, saved, sent };
  }
  const good = JSON.stringify({ text: 'Harbour Hawks finished on 34/2 in 3 overs.', highlights: ['Chetan Vora took 1/2', 'Over 3 cost 17 runs', 'Harbour Hawks hit 3 sixes'] });

  it('does nothing in the middle of an innings', async () => {
    const t = setup(llmOff);
    await t.s.onBall(match.balls[3]!);
    expect(t.saved).toEqual([]);
  });
  it('writes a template without a model', async () => {
    const t = setup(llmOff);
    await t.s.onBall(firstEnd);
    expect(t.saved[0]).toMatchObject({ matchId: 'm1', game: 1, innings: 1, source: 'template' });
    expect(t.saved[0]!.text).toMatch(/^Harbour Hawks finished on 34\/2 in 3\.0 overs\..*River Rhinos need 35 to win\.$/);
    expect(t.saved[0]!.highlights).toHaveLength(3);
    expect(t.sent).toEqual([{ type: 'summary', summary: t.saved[0] }]);
  });
  it('gives the result after the second innings', async () => {
    const t = setup(llmOff);
    await t.s.onBall(secondEnd);
    expect(t.saved[0]).toMatchObject({ innings: 2 });
    expect(t.saved[0]!.text).toMatch(/River Rhinos won by 9 wickets\.$/);
  });
  it('spends no call when nobody is watching', async () => {
    const t = setup(llmSaying(good), false);
    await t.s.onBall(firstEnd);
    expect(t.saved[0]!.source).toBe('template');
  });
  it('uses a good draft from the model', async () => {
    const t = setup(llmSaying(good));
    await t.s.onBall(firstEnd);
    expect(t.saved[0]).toMatchObject({ source: 'ai', highlights: ['Chetan Vora took 1/2', 'Over 3 cost 17 runs', 'Harbour Hawks hit 3 sixes'] });
  });
  it.each<[string, Llm['complete'] | string]>([
    ['lies', good.replace('34/2', '199/2')], ['lies in a highlight', good.replace('17 runs', '27 runs')], ['sends two highlights', '{"text":"Harbour Hawks finished on 34/2.","highlights":["a","b"]}'], ['sends junk', 'ok!'],
    ['fails', async () => { throw new Error('down'); }],
  ])('uses the template when the model %s', async (_n, reply) => {
    const t = setup(llmSaying(reply));
    await t.s.onBall(firstEnd);
    expect(t.saved[0]!.source).toBe('template');
  });
  it('does not wait for ever', async () => {
    const t = setup(llmSaying(() => new Promise(() => {})));
    await t.s.onBall(firstEnd);
    expect(t.saved[0]!.source).toBe('template');
  }, 10_000);
});
