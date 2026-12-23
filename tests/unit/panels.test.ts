import { createElement } from 'react';
import type { FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Ball, MatchState, Prediction } from '../../shared/protocol.ts';
import type { LiveMatch, PanelProps } from '../../web/src/contracts.ts';
import { closedText, findPick, lockText, newestFirst, nextPrediction, overInPlay, resultText, retryAfterSeconds } from '../../web/src/lib/predict.ts';
import { canListen, listen, voiceErrorText } from '../../web/src/lib/voice.ts';

// api.ts belongs to the app shell; the pure push helpers do not need it.
vi.mock('../../web/src/lib/api.ts', () => ({ api: vi.fn() }));
const auth = vi.hoisted(() => ({ user: null as { id: string } | null, promptLogin: () => {} }));
vi.mock('../../web/src/lib/auth.tsx', () => ({ useAuth: () => auth }));
const { keyToBytes, pushSupport } = await import('../../web/src/lib/push.ts');
const { AskPanel } = await import('../../web/src/components/AskPanel.tsx');
const { ChatPanel } = await import('../../web/src/components/ChatPanel.tsx');
const { Leaderboard } = await import('../../web/src/components/Leaderboard.tsx');
const { PredictPanel } = await import('../../web/src/components/PredictPanel.tsx');

function ball(p: Partial<Ball>): Ball {
  return { type: 'ball', matchId: 'demo', seq: 1, game: 1, innings: 1, over: 1, ball: 1, legal: true, overRuns: 0, overComplete: false, inningsComplete: false, matchComplete: false, ...p } as Ball;
}
function state(next: MatchState['next'], currentOver: Ball[] = [], p: Partial<MatchState> = {}): MatchState {
  return { matchId: 'demo', game: 1, lastSeq: 1, oversPerInnings: 20, innings: [], striker: null, nonStriker: null, bowler: null, next, currentOver, complete: false, result: null, ...p } as unknown as MatchState;
}
function prediction(p: Partial<Prediction>): Prediction {
  return { id: 1, matchId: 'demo', game: 1, innings: 1, over: 8, bucket: '6-10', status: 'scored', points: 10, actualRuns: 8, createdAt: '', ...p };
}

describe('nextPrediction', () => {
  it('offers an over that has not started', () => {
    const justDone = [ball({ over: 7, ball: 6, overComplete: true })];
    expect(nextPrediction(state({ innings: 1, over: 8, ball: 1 }, justDone), null)).toEqual({ open: true, window: { game: 1, innings: 1, over: 8 }, ballsLeft: 0 });
    expect(nextPrediction(state({ innings: 1, over: 1, ball: 1 }), null)).toMatchObject({ open: true, window: { over: 1 }, ballsLeft: 0 });
  });
  it('moves on once the over has started, even with a wide', () => {
    expect(nextPrediction(state({ innings: 1, over: 8, ball: 4 }, [ball({ over: 8 })]), null)).toMatchObject({ window: { over: 9 }, ballsLeft: 3 });
    expect(nextPrediction(state({ innings: 1, over: 8, ball: 1 }, [ball({ over: 8, legal: false })]), null)).toMatchObject({ window: { over: 9 }, ballsLeft: 6 });
  });
  it('ignores the same over number in the other innings', () => {
    const s = state({ innings: 2, over: 1, ball: 1 }, [ball({ innings: 1, over: 1, inningsComplete: true })]);
    expect(nextPrediction(s, null)).toMatchObject({ window: { innings: 2, over: 1 }, ballsLeft: 0 });
  });
  it('goes from the last over of innings 1 to innings 2', () => {
    expect(nextPrediction(state({ innings: 1, over: 20, ball: 6 }, [ball({ over: 20 })]), null)).toMatchObject({ window: { innings: 2, over: 1 }, ballsLeft: 1 });
  });
  it('closes in the last over of the match', () => {
    expect(nextPrediction(state({ innings: 2, over: 20, ball: 2 }, [ball({ innings: 2, over: 20 })]), null)).toEqual({ open: false, reason: 'last_over' });
    expect(nextPrediction(state({ innings: 2, over: 20, ball: 1 }), null)).toMatchObject({ open: true, window: { innings: 2, over: 20 } });
  });
  it('needs the server to confirm another game after the end', () => {
    const done = state({ innings: 1, over: 1, ball: 1 }, [ball({ innings: 2, over: 19, matchComplete: true })], { complete: true });
    expect(nextPrediction(done, null)).toEqual({ open: false, reason: 'match_over' });
    expect(nextPrediction(done, { game: 1, innings: 2, over: 20 })).toEqual({ open: false, reason: 'match_over' });
    expect(nextPrediction(done, { game: 2, innings: 1, over: 1 })).toEqual({ open: true, window: { game: 2, innings: 1, over: 1 }, ballsLeft: 0 });
  });
  it('waits when nothing is known, or uses the server window', () => {
    expect(nextPrediction(null, null)).toEqual({ open: false, reason: 'not_started' });
    expect(nextPrediction(null, { game: 1, innings: 1, over: 1 })).toMatchObject({ open: true });
  });
});

describe('prediction text and lookups', () => {
  it('finds a pick by game, innings and over', () => {
    const list = [prediction({ id: 1, game: 1 }), prediction({ id: 2, game: 2 })];
    expect(findPick(list, { game: 2, innings: 1, over: 8 })?.id).toBe(2);
    expect(findPick(list, { game: 2, innings: 2, over: 8 })).toBeNull();
    expect(newestFirst(list).map((p) => p.id)).toEqual([2, 1]);
  });
  it('reports the over in play only while it is being bowled', () => {
    expect(overInPlay(state({ innings: 1, over: 8, ball: 3 }, [ball({ over: 8, overRuns: 5 })]))).toEqual({ game: 1, innings: 1, over: 8, runs: 5 });
    expect(overInPlay(state({ innings: 1, over: 9, ball: 1 }, [ball({ over: 8, overComplete: true })]))).toBeNull();
    expect(overInPlay(null)).toBeNull();
  });
  it('words results and locks plainly', () => {
    expect(resultText(prediction({}))).toBe('Spot on. Over 8 went for 8 runs and you said 6 to 10: 10 points.');
    expect(resultText(prediction({ points: 3, actualRuns: 1, bucket: '6-10' }))).toBe('Close. Over 8 went for 1 run and you said 6 to 10: 3 points.');
    expect(resultText(prediction({ points: 0, actualRuns: 14, bucket: '0-5' }))).toContain('Not this time');
    expect(resultText(prediction({ status: 'void', points: null, actualRuns: null }))).toContain('was not bowled');
    expect(lockText(1)).toBe('1 ball left before it locks');
    expect(lockText(0)).toBe('Locks on the next ball');
    expect(closedText('last_over')).toContain('last over');
  });
  it('reads the wait after a 429', () => {
    expect(retryAfterSeconds({ retryAfterMs: 6200 }, 10)).toBe(7);
    expect(retryAfterSeconds({ retryAfter: '4' }, 10)).toBe(4);
    expect(retryAfterSeconds(new Error('Slow down. Try again in 8 seconds.'), 10)).toBe(8);
    expect(retryAfterSeconds(new Error('5 sent, slow down'), 10)).toBe(10);
    expect(retryAfterSeconds(null, 10)).toBe(10);
  });
});

describe('push helpers', () => {
  const env = { userAgent: 'Mozilla/5.0 (Windows NT 10.0)', platform: 'Win32', touchPoints: 0, standalone: false, hasPush: false };
  it('tells iPhone fans to install, and others that it is unsupported', () => {
    expect(pushSupport({ ...env, hasPush: true })).toBe('ok');
    expect(pushSupport(env)).toBe('unsupported');
    expect(pushSupport({ ...env, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)' })).toBe('ios_install');
    expect(pushSupport({ ...env, platform: 'MacIntel', touchPoints: 5 })).toBe('ios_install');
    expect(pushSupport({ ...env, platform: 'MacIntel' })).toBe('unsupported');
  });
  it('decodes the server key', () => { expect([...keyToBytes('-_8B')]).toEqual([251, 255, 1]); expect([...keyToBytes('AQ')]).toEqual([1]); });
});

describe('voice', () => {
  afterEach(() => vi.unstubAllGlobals());
  class FakeRecognition {
    static last: FakeRecognition;
    lang = ''; onresult: ((e: unknown) => void) | null = null; onerror: ((e: unknown) => void) | null = null; onend: (() => void) | null = null;
    constructor() { FakeRecognition.last = this; }
    start() {} stop() { this.onend?.(); } abort() { this.onerror?.({ error: 'aborted' }); this.onend?.(); }
  }
  const handlers = () => ({ onText: vi.fn(), onDone: vi.fn() });
  it('is hidden when unsupported', () => { expect(canListen()).toBe(false); expect(listen(handlers())).toBeNull(); });
  it('hands over what was heard, once', () => {
    vi.stubGlobal('webkitSpeechRecognition', FakeRecognition);
    const h = handlers();
    const l = listen(h);
    expect(FakeRecognition.last.lang).toBe('en-IN');
    FakeRecognition.last.onresult?.({ results: [[{ transcript: 'who is batting' }]] });
    l?.stop(); l?.cancel();
    expect(h.onText).toHaveBeenCalledWith('who is batting');
    expect(h.onDone.mock.calls).toEqual([['who is batting', null]]);
  });
  it('explains a blocked microphone and stays quiet on cancel', () => {
    vi.stubGlobal('SpeechRecognition', FakeRecognition);
    const blocked = handlers();
    listen(blocked);
    FakeRecognition.last.onerror?.({ error: 'not-allowed' }); FakeRecognition.last.onend?.();
    expect(blocked.onDone.mock.calls).toEqual([['', voiceErrorText('not-allowed')]]);
    const cancelled = handlers();
    listen(cancelled)?.cancel();
    expect(cancelled.onDone.mock.calls).toEqual([['', null]]);
  });
});

describe('first render of the panels', () => {
  afterEach(() => { auth.user = null; });
  const live = (p: Partial<LiveMatch> = {}): LiveMatch => ({
    state: state({ innings: 1, over: 8, ball: 1 }), balls: [], connection: 'live', online: 1, chat: [], leaderboard: [], summaries: [],
    settledKey: '', loading: false, error: null, retry() {}, addChat() {}, ...p,
  });
  const html = (panel: FunctionComponent<PanelProps>, p?: Partial<LiveMatch>) => renderToStaticMarkup(createElement(panel, { matchId: 'demo', live: live(p) }));

  it('asks about the next over with three radios', () => {
    const out = html(PredictPanel);
    expect(out).toContain('Over 8: how many runs?');
    expect(out).toContain('role="radiogroup"');
    expect(out.match(/type="radio"/g)).toHaveLength(3);
    expect(html(PredictPanel, { state: null, error: 'x' })).toContain('Try again');
  });
  it('marks the signed-in fan in the leaderboard and chat with text', () => {
    auth.user = { id: 'u1' };
    const entries = [{ rank: 1, userId: 'u2', name: 'Asha', points: 20, exact: 2, predictions: 2 }, { rank: 2, userId: 'u1', name: 'Ravi', points: 10, exact: 1, predictions: 2 }];
    expect(html(Leaderboard, { leaderboard: entries })).toContain('Ravi<span class="lb-you">You</span>');
    const chat = [{ id: 1, matchId: 'demo', userId: 'u1', name: 'Ravi', text: '<b>six</b>', ts: '2026-01-01T10:00:00Z' }];
    const out = html(ChatPanel, { chat });
    expect(out).toContain('role="log"');
    expect(out).toContain('>You</span>');
    expect(out).toContain('&lt;b&gt;six');
  });
  it('covers empty, error and signed-out states', () => {
    expect(html(Leaderboard)).toContain('No points yet');
    expect(html(Leaderboard, { error: 'x' })).toContain('Try again');
    expect(html(ChatPanel)).toContain('Sign in to chat');
    const ask = html(AskPanel);
    expect(ask).toContain('Answers come only from this match&#x27;s data.');
    expect(ask).not.toContain('Ask by voice');
  });
});
