import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { assertContiguous, external, startTarget, type Target } from '../helpers/app.ts';

// A live match takes ten minutes, so this one runs only against the in-process app.
describe.skipIf(external)('the demo never stops', () => {
  let t: Target;
  beforeAll(async () => { t = await startTarget({ ballIntervalMs: 50, oversPerInnings: 1 }); });
  afterAll(() => t?.close());

  it('starts the next game after a result, keeps counting seq, and never pauses over 3 s', async () => {
    const feed = t.feed(0);
    const arrivals: number[] = [];
    await feed.until(() => {
      while (arrivals.length < feed.balls.length) arrivals.push(Date.now());
      return feed.balls.some((b) => b.game === 3);
    }, 50_000, 'game 3');
    assertContiguous(feed.balls, 'three games');
    expect(feed.balls[0]!.seq).toBe(1);
    feed.balls.forEach((ball, i) => {
      const next = feed.balls[i + 1];
      if (!next) return;
      if (ball.matchComplete) {
        expect(ball.result).toMatch(/\w/);
        expect(next).toMatchObject({ game: ball.game + 1, innings: 1, over: 1, ball: 1 });
      } else {
        expect(next.game).toBe(ball.game);
        expect(ball.result).toBeNull();
        if (ball.inningsComplete) expect(next).toMatchObject({ innings: 2, over: 1, ball: 1 });
      }
      expect(arrivals[i + 1]! - arrivals[i]!, `pause after seq ${ball.seq}`).toBeLessThan(3_000);
    });
  }, 60_000);
});
