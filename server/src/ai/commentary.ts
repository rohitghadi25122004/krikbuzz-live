import type { Ball } from '../../../shared/protocol.ts';
import type { Bus, Commentator, Llm, Repo } from '../types.ts';
import { canonical, mentions, ordinal, parseObject, strangerIn, within } from './facts.ts';

export const MAX_LINE = 160;

const SYSTEM = `You write live cricket commentary. You get a JSON object: ball id -> facts of that delivery.
Reply with only a JSON object: the same ball ids -> one line of commentary each.
Rules for every line:
- One sentence or two short ones, at most 140 characters, plain text.
- Sound like a TV commentator: say how the shot or the ball looked, with energy for fours, sixes and wickets and dry wit for dots.
- Vary the openings and the verbs. Use surnames. Do not list the facts back: never write "bowls to", "off the bat" or "no run" as the whole story.
- Use only the facts given. No other names, scores, milestones, records, reviews, dropped catches or crowd stories.
- The only numbers allowed are the ones in the facts. Do not use "one" as a pronoun.
- Say exactly what happened: never call it a four, six, wicket, wide or no-ball unless the facts do.
- If there is a wicket, name the player who is out.`;

/** Everything the model may talk about, and nothing else. */
function factsFor(b: Ball): Record<string, unknown> {
  return {
    batter: b.batter, bowler: b.bowler, battingTeam: b.battingTeam, outcome: outcome(b),
    ...(b.wicket ? { out: b.wicket.playerOut, how: b.wicket.kind, fielder: b.wicket.fielder ?? undefined } : {}),
    ...(b.overComplete ? { endOfOver: b.over, runsInOver: b.overRuns } : {}),
    score: `${b.score.runs}/${b.score.wickets}`,
    ...(b.result ? { result: b.result } : {}),
  };
}

function outcome(b: Ball): string {
  const parts: string[] = [];
  if (b.wicket) parts.push('WICKET');
  if (b.extras) parts.push(`${{ wide: 'wide', noball: 'no-ball', bye: 'bye', legbye: 'leg bye' }[b.extras.type]} (${b.extras.runs})`);
  if (b.runsBat) parts.push({ 1: 'single', 4: 'FOUR', 6: 'SIX' }[b.runsBat] ?? `${b.runsBat} runs`);
  return parts.join(', ') || 'dot ball';
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const HARMLESS = /\b(?:mid[ -]?wicket|(?:over|round|around|behind) the wicket|wicket[ -]?keeper|3rd man|(?:1st|2nd) slip|(?:short|square|fine) (?:3rd|leg)|well bowled|(?:block|keep|dig|see)s? (?:it |that )?out|(?:straight|full|short|slower|good|tight|testing) 1|wide (?:of|mid|long|outside)|out (?:to|of|towards?|on|wide|into|deep|there|in front))\b/g;
const INVENTED = /\b(?:drop(?:s|ped)?|appeals?|review(?:s|ed)?|umpires?|drs|misfield\w*|overthrows?|injur\w*|career|debut|records?|season|history|average|milestones?|hat[ -]?tricks?|50s?|100s?|maiden|duck|golden|powerplay|partnership|free hit|not out)\b/;
const KINDS: Record<string, RegExp> = {
  bowled: /\b(?:bowled|castled|timber)\b/, caught: /\b(?:caught|catch|holes? out|held)\b/, lbw: /\b(?:lbw|leg before|plumb)\b/,
  'run out': /\b(?:run out|direct hit)\b/, stumped: /\bstump(?:ed|ing)\b/,
};
const OUT = String.raw`wickets?|gone|out|dismiss\w*|depart\w*|pavilion|castled|timber|bowled|caught|lbw|leg before|stumped`;
const TELLS_WICKET = new RegExp(`\\b(?:${OUT}|goes|falls)\\b`);
const CLAIMS_WICKET = new RegExp(`\\b(?:${OUT}|catch|bails|plumb|direct hit)\\b`);

/**
 * Null when the line is safe to show, else why not. Numbers are checked in the role they are used in: known phrases
 * ("45/3", "over 7", "target 160") are taken out first, and any number still left must be the runs of this ball.
 */
export function lineProblem(line: string, b: Ball, squads: Iterable<string> = []): string | null {
  if (!line || line.length > MAX_LINE) return 'length';
  if (/[\n\r<>{}\[\]*_#`]|https?:|www\./.test(line)) return 'format';
  const cast = [b.batter, b.nonStriker, b.bowler, b.wicket?.playerOut, b.wicket?.fielder, b.newBatter, b.battingTeam, b.bowlingTeam].filter((n) => n != null);
  const stranger = strangerIn(line, cast, squads);
  if (stranger) return `name ${stranger}`;

  let t = canonical(line).replace(/(\d)\s*[–-]\s*(\d)/g, '$1-$2');
  if (b.result) t = t.replaceAll(canonical(b.result), ' ');
  if (!b.overComplete && /\b(?:end of (?:the )?over|over ends|last ball|final ball|to end the over)\b/.test(t)) return 'over';
  const { runs, wickets, overs } = b.score;
  const need = b.target === null ? null : b.target - runs;
  const phrases = [
    `${runs}[/-]${wickets}`, `${runs} for ${wickets}`, `${esc(overs)}(?: overs?)?`, `over ${b.over}`, `${ordinal(b.over)} over`,
    `ball ${b.ball}`, `${ordinal(b.ball)} (?:ball|delivery)`, `${b.overRuns} (?:runs? )?(?:off|from|in) (?:it|(?:the|this|that) over)`,
    `(?:to|on|now|reach|reaches|at) ${runs}`, `${wickets} (?:down|wickets?)`,
    ...(b.wicket ? [`${ordinal(wickets)} wicket`] : []),
    ...(b.target === null ? [] : [`(?:target|chasing|chase)(?: of| is)? ${b.target}`, `need(?:s|ed|ing)? ${need}(?: more)?`, `${need} (?:more )?(?:runs? )?(?:needed|required|to win|to get)`]),
  ];
  // Overs such as "4.3" would read as a loose 4 and 3, so a phrase must not start or end inside a longer number.
  for (const p of phrases) t = t.replace(new RegExp(`(?<![\\d./-])\\b${p}\\b(?![/-]?\\d|\\.\\d)`, 'g'), ' ');
  t = t.replace(HARMLESS, ' ');

  const type = b.extras?.type ?? null;
  const says = (re: RegExp): boolean => re.test(t);
  const wide = says(/\bwides?\b/), noball = says(/\bno[ -]?ball\b/), bye = says(/\bbyes?\b/);
  if ((wide && type !== 'wide') || (noball && type !== 'noball') || (bye && type !== 'bye' && type !== 'legbye')) return 'extra';
  if (says(/\bleg[ -]?byes?\b/) && type !== 'legbye') return 'extra';
  for (const n of t.match(/\d+(?:\.\d+)?(?:st|nd|rd|th)?/g) ?? []) {
    const v = Number(n);
    const fromExtras = (v === b.runs || v === b.extras?.runs) && (wide || noball || bye);
    if (v !== b.runsBat && !fromExtras) return `number ${n}`;
  }
  if (says(INVENTED)) return 'invented';
  if (says(/\b(?:4s|fours|boundar(?:y|ies)|fence|ropes?)\b/) && b.runsBat !== 4 && b.runsBat !== 6 && (b.extras?.runs ?? 0) < 4) return 'boundary';
  if (says(/\b(?:6s|sixes|sixer|maximum|into the (?:stands|crowd)|out of the ground)\b/) && b.runsBat !== 6) return 'six';
  if (says(/\b(?:dot|no runs?|scoreless|no score|nothing (?:off|from))\b/) && b.runs !== 0) return 'dot';
  if (says(/\b(?:defend\w*|defence|block(?:s|ed)?|leaves it|left alone|beaten|miss(?:es|ed)?|play and a? ?miss)\b/) && b.runsBat !== 0) return 'no contact';
  if (b.runs === 0 && says(/\b(?:they run|quick run|scamper\w*|steals?|runs? taken)\b/)) return 'run';
  if (says(/\b(?:won|wins?|winning|victory|beat|defeat\w*|triumph\w*|seal\w*|clinch\w*|match (?:is )?over|all over)\b/)) return 'result';
  if (!b.inningsComplete && says(/\b(?:innings (?:is )?(?:over|ends?|closes?|done)|end of the innings|all out)\b/)) return 'innings';

  if (b.wicket) {
    if (!says(TELLS_WICKET) || !mentions(line, b.wicket.playerOut)) return 'wicket not told';
    const caughtAndBowled = b.wicket.kind === 'caught' && b.wicket.fielder === b.bowler;
    for (const [kind, re] of Object.entries(KINDS)) {
      if (kind !== b.wicket.kind && !(kind === 'bowled' && caughtAndBowled) && says(re)) return 'wrong dismissal';
    }
    for (const name of [b.batter, b.nonStriker, b.newBatter, b.bowler]) {
      // Two players may share a surname; then the line cannot be pinned on the wrong one.
      if (name && surname(name) !== surname(b.wicket.playerOut) && outAfter(line, name)) return 'wrong player out';
    }
  } else if (says(CLAIMS_WICKET)) return 'wicket';
  // Swapped roles: the bowler playing the shot, or the batter bowling.
  const last = (n: string): string => esc(surname(n).toLowerCase());
  const low = line.toLowerCase();
  if (new RegExp(`\\b${last(b.bowler)} (?:smash|hit|drive|pull|cut|loft|sweep|flick|slog|defend|nudge|push|launch|punch)\\w*`).test(low)) return 'roles';
  if (new RegExp(`\\b(?:${last(b.batter)}|${last(b.nonStriker)}) (?:bowls|delivers) |\\b${last(b.batter)} to (?:\\p{L}+ )?${last(b.bowler)}\\b`, 'u').test(low)) return 'roles';
  return null;
}

const surname = (name: string): string => name.split(' ').at(-1)!;

function outAfter(line: string, name: string): boolean {
  const last = esc(surname(name));
  return new RegExp(`\\b${last} (?:is |has )?(?:out|gone|departs|dismissed|falls|goes|holes out|run out|bowled(?! )|caught|stumped|lbw)\\b`, 'i').test(line);
}

const pickFor = (seq: number, list: string[]): string => list[(Math.imul(seq, 2654435761) >>> 8) % list.length]!;

/** A line built only from the ball. The same ball always gets the same line. */
export function templateLine(b: Ball): string {
  const { batter, bowler, seq } = b;
  const total = `${b.battingTeam} ${b.score.runs}/${b.score.wickets}`;
  let line: string;
  if (b.wicket) line = wicketLine(b);
  else if (b.extras?.type === 'wide') {
    line = b.extras.runs > 1
      ? `Wide from ${bowler} and they run: ${b.extras.runs} extras to ${b.battingTeam}.`
      : pickFor(seq, [`Wide from ${bowler}, too far for ${batter} to reach.`, `${bowler} strays and it is called wide.`, `Wide ball. ${bowler} will have to bowl it again.`]);
  } else if (b.extras?.type === 'noball') {
    line = b.runsBat ? `No-ball from ${bowler}, and ${batter} takes ${b.runsBat} off it as well.` : `${bowler} oversteps: no-ball, and an extra to ${b.battingTeam}.`;
  } else if (b.extras) {
    const kind = b.extras.type === 'bye' ? 'bye' : 'leg bye';
    line = `${bowler} to ${batter}: ${b.extras.runs} ${kind}${b.extras.runs === 1 ? '' : 's'} added to the total.`;
  } else {
    line = pickFor(seq, SHOTS[b.runsBat] ?? [`{bat} finds the gap off {bowl} for ${b.runsBat} runs.`]).replace('{bat}', batter).replace('{bowl}', bowler);
  }
  const tail = b.result ? ` ${b.result}.`
    : b.inningsComplete ? ` That ends the innings: ${total}.`
      : b.overComplete ? ` End of over ${b.over}: ${total}.` : '';
  return line.length + tail.length <= MAX_LINE ? line + tail : line.slice(0, MAX_LINE);
}

const SHOTS: Record<number, string[]> = {
  0: ['{bowl} keeps it tight and {bat} cannot score.', 'Solid defence from {bat} against {bowl}. No run.', 'Dot ball. {bowl} gives {bat} nothing to hit.', '{bat} finds the fielder off {bowl}, no run.', 'Good length from {bowl}, and {bat} plays it safely.'],
  1: ['{bat} works {bowl} away for a single.', 'Pushed into the gap by {bat} off {bowl} for 1.', '{bat} taps {bowl} into space and takes a single.', 'Easy single for {bat} off {bowl}.'],
  2: ['{bat} places {bowl} into the gap and comes back for 2.', 'Good running! {bat} picks up 2 off {bowl}.', '{bat} clips {bowl} away and they take 2.', 'Two more for {bat}, placed nicely off {bowl}.'],
  3: ['{bat} drives {bowl} into the deep and they run 3.', 'Great running: {bat} gets 3 off {bowl}.', '{bat} times {bowl} into the outfield for 3.'],
  4: ['FOUR! {bat} threads {bowl} through the field.', 'Cracking shot from {bat}, and {bowl} is hit for four.', '{bat} finds the boundary off {bowl}. Four runs!', 'FOUR! Lovely timing from {bat} off {bowl}.', 'Too much width from {bowl}, and {bat} puts it away for four.'],
  6: ['SIX! {bat} launches {bowl} over the ropes.', 'That is huge! {bat} hits {bowl} for six.', 'Maximum! {bat} gets hold of {bowl}.', 'SIX! {bat} clears the boundary off {bowl}.', '{bat} goes big against {bowl} and gets all six.'],
};

function wicketLine(b: Ball): string {
  const { kind, playerOut, fielder } = b.wicket!;
  const by = b.bowler;
  switch (kind) {
    case 'bowled': return pickFor(b.seq, [`Bowled him! ${by} gets through ${playerOut}.`, `WICKET! ${playerOut} is bowled by ${by}.`, `Timber! ${by} beats ${playerOut} and hits the stumps.`]);
    case 'caught': return fielder === by ? `WICKET! ${playerOut} is caught and bowled by ${by}.`
      : pickFor(b.seq, [`WICKET! ${playerOut} is caught${fielder ? ` by ${fielder}` : ''} off ${by}.`, `In the air and taken${fielder ? ` by ${fielder}` : ''}! ${playerOut} falls to ${by}.`]);
    case 'lbw': return pickFor(b.seq, [`WICKET! ${playerOut} is trapped lbw by ${by}.`, `Plumb in front! ${playerOut} is lbw to ${by}.`]);
    case 'stumped': return `WICKET! ${playerOut} is stumped${fielder ? ` by ${fielder}` : ''} off ${by}.`;
    case 'run out': return `WICKET! ${playerOut} is run out${fielder ? ` by ${fielder}` : ''}${b.runsBat ? ` after ${b.runsBat} was taken` : ''}.`;
  }
}

interface Waiting { ball: Ball; at: number; done: boolean; timer: NodeJS.Timeout }

export interface CommentaryTiming {
  /** Longest a ball waits for company. It is also the least gap between two calls, so at most 10 calls a minute. */
  flushMs: number;
  /** A ball without a line by now gets the template. */
  deadlineMs: number;
  batch: number; maxWaiting: number;
}

export function createCommentator(
  { llm, repo, bus, isWatched = () => true }: {
    llm: Llm; repo: Pick<Repo, 'setCommentary' | 'getMatch'>; bus: Pick<Bus, 'publish'>;
    /** False saves the AI call: a day of the demo is about 11,500 calls, far over any free quota. */ isWatched?: (matchId: string) => boolean;
  },
  timing: Partial<CommentaryTiming> = {},
): Commentator {
  const { flushMs, deadlineMs, batch, maxWaiting } = { flushMs: 6000, deadlineMs: 10_000, batch: 3, maxWaiting: 12, ...timing };
  const squads = new Map<string, Promise<string[]>>();
  const saving = new Set<Promise<void>>();
  /** Every ball without a line yet: the queue plus the group a call is out for. */
  const open = new Set<Waiting>();
  let queue: Waiting[] = [];
  let calling = false, closed = false, lastCall = -Infinity;
  let flushTimer: NodeJS.Timeout | undefined;

  function squadsOf(matchId: string): Promise<string[]> {
    let names = squads.get(matchId);
    if (!names) {
      names = repo.getMatch(matchId).then((m) => (m?.teams ?? []).flatMap((t) => t.players));
      names.catch(() => squads.delete(matchId));
      squads.set(matchId, names);
    }
    return names;
  }

  async function save(b: Ball, aiLine: string | null): Promise<void> {
    const text = aiLine ?? templateLine(b), source = aiLine === null ? 'template' : 'ai';
    try {
      // Stored first, so a client that reconnects right after the message still finds the line.
      await repo.setCommentary(b.matchId, b.seq, text, source).catch(() => repo.setCommentary(b.matchId, b.seq, text, source));
    } catch (err) { console.error(`[commentary] could not store ${b.matchId}#${b.seq}:`, err); }
    try { await bus.publish(b.matchId, { type: 'commentary', matchId: b.matchId, seq: b.seq, text, source }); } catch (err) {
      console.error(`[commentary] could not publish ${b.matchId}#${b.seq}:`, err);
    }
  }

  function finish(w: Waiting, aiLine: string | null): void {
    if (w.done) return;
    w.done = true;
    open.delete(w);
    clearTimeout(w.timer);
    queue = queue.filter((q) => q !== w);
    const work: Promise<void> = save(w.ball, aiLine)
      .catch((err) => { console.error(`[commentary] no line for ${w.ball.matchId}#${w.ball.seq}:`, err); }).finally(() => { saving.delete(work); });
    saving.add(work);
  }

  function schedule(): void {
    clearTimeout(flushTimer);
    if (calling || closed || queue.length === 0) return;
    const due = Math.max(lastCall + flushMs, queue.length >= batch ? 0 : queue[0]!.at + flushMs);
    flushTimer = setTimeout(() => { void flush(); }, Math.max(0, due - Date.now()));
  }

  /** Never rejects: it is started from a timer, where nobody could catch it. */
  async function flush(): Promise<void> {
    const group = queue.slice(0, batch * 2);
    // Every ball may have passed its deadline while the timer waited for the next allowed call.
    if (group.length === 0) return;
    queue = queue.slice(group.length);
    calling = true;
    lastCall = Date.now();
    try {
      // The call goes out even when the oldest ball has little time left: its own timer still covers it.
      const timeoutMs = Math.max(group[0]!.at + deadlineMs - Date.now() - 200, Math.min(2000, deadlineMs));
      const user = JSON.stringify(Object.fromEntries(group.map((w) => [`${w.ball.matchId}:${w.ball.seq}`, factsFor(w.ball)])));
      const [reply, squadNames] = await within(timeoutMs, Promise.all([
        llm.complete({ system: SYSTEM, user, json: true, maxTokens: 70 * group.length, temperature: 1, timeoutMs, purpose: 'commentary' }),
        Promise.all([...new Set(group.map((w) => w.ball.matchId))].map(squadsOf)),
      ]));
      const lines = parseObject(reply), names = squadNames.flat();
      for (const w of group) {
        const line = lines?.[`${w.ball.matchId}:${w.ball.seq}`];
        const text = typeof line === 'string' ? line.trim() : '';
        if (text && lineProblem(text, w.ball, names) === null) finish(w, text);
      }
    } catch { /* No reply in time. */ }
    // Whatever the model left out, got wrong or never sent.
    for (const w of group) finish(w, null);
    calling = false;
    schedule();
  }

  return {
    onBall(ball) {
      const w: Waiting = { ball, at: Date.now(), done: false, timer: setTimeout(() => finish(w, null), deadlineMs) };
      open.add(w);
      if (closed || !llm.enabled || !isWatched(ball.matchId)) { finish(w, null); return; }
      queue.push(w);
      if (queue.length > maxWaiting) finish(queue[0]!, null);
      schedule();
    },
    async close() {
      closed = true;
      clearTimeout(flushTimer);
      for (const w of [...open]) finish(w, null);
      await Promise.all(saving);
    },
  };
}
