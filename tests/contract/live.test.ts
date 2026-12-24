import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ball } from '../../shared/protocol.ts';
import { DEMO, assertContiguous, eventually, external, ms, sleep, startTarget, type Target } from '../helpers/app.ts';

let t: Target;
beforeAll(async () => {
  t = await startTarget({ ballIntervalMs: 60 });
  await eventually(async () => (await t.match()).match.lastSeq >= 15, ms(20_000, 60_000), 'some history to replay');
});
afterAll(() => t?.close());

const LONG = ms(30_000, 180_000);

describe('live feed', () => {
  it('sends new balls only when no since is given', async () => {
    const before = (await t.match()).match.lastSeq;
    const feed = t.feed();
    await feed.ballCount(5, ms(10_000, 30_000));
    expect(feed.balls[0]!.seq).toBeGreaterThan(before);
    assertContiguous(feed.balls, 'live only');
    expect(feed.balls[0]).toMatchObject({ type: 'ball', matchId: DEMO, over: expect.any(Number), score: { runs: expect.any(Number) } });
  }, LONG);

  it('gives every viewer the same balls', async () => {
    const since = (await t.match()).match.lastSeq;
    const feeds = Array.from({ length: 20 }, () => t.feed(since));
    await Promise.all(feeds.map((f) => f.ballCount(6, ms(10_000, 40_000))));
    const seqs = feeds.map((f) => f.balls.slice(0, 6).map((b) => b.seq));
    for (const s of seqs) expect(s).toEqual([1, 2, 3, 4, 5, 6].map((n) => since + n));
    expect(feeds[0]!.balls[0]!.score).toEqual(feeds[19]!.balls[0]!.score);
  }, LONG);

  it('replays what was missed, in order, before anything live', async () => {
    const since = (await t.match()).match.lastSeq - 10;
    const feed = t.feed(since);
    const done = await feed.message('replay_complete', ms(5_000, 15_000));
    const at = feed.messages.indexOf(done);
    const replayed = feed.messages.slice(0, at).filter((m): m is Ball => m.type === 'ball');
    expect(done.replayed).toBe(replayed.length);
    expect(replayed.length).toBeGreaterThanOrEqual(10);
    expect(replayed[0]!.seq).toBe(since + 1);
    expect(done.lastSeq).toBe(replayed.at(-1)!.seq);
    await feed.ballCount(replayed.length + 3, ms(5_000, 20_000));
    assertContiguous(feed.balls, 'replay then live');
  }, LONG);

  it('replays exactly what the HTTP endpoint stores', async () => {
    const since = (await t.match()).match.lastSeq - 8;
    const feed = t.feed(since);
    await feed.message('replay_complete', ms(5_000, 15_000));
    const stored = await t.balls(since);
    // Commentary can land between the two reads; the delivery itself must match.
    const bare = (b: Ball) => ({ ...b, commentary: null, commentarySource: null });
    expect(feed.balls.slice(0, 8).map(bare)).toEqual(stored.slice(0, 8).map(bare));
  }, LONG);

  it('completes the replay even when nothing was missed', async () => {
    const feed = t.feed((await t.match()).match.lastSeq);
    const done = await feed.message('replay_complete', ms(5_000, 15_000));
    expect(done.replayed).toBeLessThanOrEqual(2);
    await feed.ballCount(2, ms(5_000, 20_000));
    assertContiguous(feed.balls, 'nothing missed');
  }, LONG);

  it('loses, repeats and reorders nothing across repeated drops while balls keep coming', async () => {
    const start = (await t.match()).match.lastSeq;
    let midOverDrops = 0;
    const fan = async (index: number): Promise<Ball[]> => {
      const seen: Ball[] = [];
      let since = start;
      for (let round = 0; round < ms(12, 4); round++) {
        const feed = t.feed(since);
        // Varied so drops land before, during and just after the replay as well as in steady state.
        if ((index + round) % 4 === 0) await feed.opened;
        else await feed.ballCount(1 + ((index + round) % 3), ms(10_000, 30_000));
        await sleep((index * 13 + round * 29) % 70);
        feed.drop();
        seen.push(...feed.balls);
        since = seen.at(-1)?.seq ?? start;
        if (seen.length && !seen.at(-1)!.overComplete) midOverDrops++;
        await sleep(ms((index * 37 + round * 53) % 250, (index * 700 + round * 900) % 6000));
      }
      const last = t.feed(since);
      await last.ballCount(3, ms(10_000, 30_000));
      seen.push(...last.balls);
      last.drop();
      return seen;
    };
    const fans = await Promise.all(Array.from({ length: 12 }, (_, i) => fan(i)));
    fans.forEach((balls, i) => {
      expect(balls[0]!.seq, `fan ${i} first ball`).toBe(start + 1);
      assertContiguous(balls, `fan ${i}`);
    });
    expect(midOverDrops).toBeGreaterThan(0);
  }, LONG);

  it('delivers commentary for every ball', async () => {
    const feed = t.feed((await t.match()).match.lastSeq);
    await feed.ballCount(8, ms(10_000, 40_000));
    for (const { seq } of feed.balls.slice(0, 8)) {
      const text = await feed.until(() => {
        const ball = feed.balls.find((b) => b.seq === seq);
        if (ball?.commentary) return ball.commentary;
        return feed.messages.find((m) => m.type === 'commentary' && m.seq === seq) as { text: string } | undefined;
      }, ms(5_000, 15_000), `commentary for ball ${seq}`);
      expect(typeof text === 'string' ? text : text.text).toMatch(/\w/);
    }
    // Late joiners get it with the ball.
    const first = feed.balls[0]!.seq;
    const stored = await eventually(async () => {
      const balls = (await t.balls(first - 1)).slice(0, 8);
      return balls.every((b) => b.commentary) && balls;
    }, ms(5_000, 15_000), 'stored commentary');
    for (const ball of stored) expect(['ai', 'template']).toContain(ball.commentarySource);
  }, LONG);

  it('reports how many are watching', async () => {
    const presence = await t.feed().message('presence', ms(10_000, 40_000));
    expect(presence.online).toBeGreaterThan(0);
  }, LONG);

  it('closes an unknown match with 4404 and a bad since with 4400', async () => {
    expect(await t.feed(0, 'nope').closed).toBe(4404);
    expect(await t.feed(0, 'demo\0').closed).toBe(4404);
    for (const since of ['abc', '-1', '1.5']) expect(await t.feed(since).closed, `since=${since}`).toBe(4400);
  }, LONG);
});

// Only a very fast match makes balls land while a replay is being read, which is the moment one could get lost.
describe.skipIf(external)('joining while balls pour in', () => {
  it('has no gap between the replay and the live feed', async () => {
    const fast = await startTarget({ ballIntervalMs: 5 });
    try {
      await eventually(async () => (await fast.match()).match.lastSeq >= 100, 20_000, '100 balls');
      let arrivedDuringReplay = 0;
      for (let round = 0; round < 30; round++) {
        const before = (await fast.match()).match.lastSeq;
        await Promise.all(Array.from({ length: 5 }, async (_, i) => {
          const feed = fast.feed(0);
          const { lastSeq } = await feed.message('replay_complete', 10_000);
          if (lastSeq > before) arrivedDuringReplay++;
          await feed.until(() => feed.lastSeq >= lastSeq + 5, 10_000, 'live balls after the replay');
          expect(feed.balls[0]!.seq).toBe(1);
          assertContiguous(feed.balls, `round ${round}, fan ${i}`);
          feed.drop();
        }));
      }
      expect(arrivedDuringReplay, 'the test must hit the case it is about').toBeGreaterThan(0);
    } finally { await fast.close(); }
  }, 60_000);
});
