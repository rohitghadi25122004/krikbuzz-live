import type { Ball, InningsCard, InningsSummary, MatchState } from '../../../shared/protocol.ts';
import { reduceBalls } from '../../../shared/scoring.ts';
import type { Bus, Llm, Repo, Summarizer } from '../types.ts';
import { canonical, mentions, parseObject, plural, strangerIn, within } from './facts.ts';

export const SUMMARY_TIMEOUT_MS = 8000;
const MAX_TEXT = 500, MAX_HIGHLIGHT = 140;
type Draft = Pick<InningsSummary, 'text' | 'highlights'>;

export interface SummaryFacts {
  innings: 1 | 2; battingTeam: string; bowlingTeam: string; total: string; overs: string; runRate: number;
  target: number | null; result: string | null;
  topBatters: { name: string; runs: number; balls: number; fours: number; sixes: number; notOut: boolean }[];
  topBowlers: { name: string; wickets: number; runs: number; overs: string }[];
  bestOver: { over: number; runs: number; bowler: string };
  fours: number; sixes: number; extras: number;
}

export function summaryFacts(state: MatchState, balls: Ball[], innings: 1 | 2): SummaryFacts {
  const c: InningsCard = state.innings[innings - 1]!;
  const batters = c.batters.filter((b) => b.batted).sort((a, b) => b.runs - a.runs || a.balls - b.balls);
  const bowlers = [...c.bowlers].sort((a, b) => b.wickets - a.wickets || a.runs - b.runs);
  const over = c.overRuns.indexOf(Math.max(...c.overRuns)) + 1;
  return {
    innings, battingTeam: c.battingTeam, bowlingTeam: c.bowlingTeam, total: `${c.score.runs}/${c.score.wickets}`, overs: c.score.overs, runRate: c.score.runRate,
    target: innings === 1 ? c.score.runs + 1 : c.target, result: innings === 2 ? state.result : null,
    topBatters: batters.slice(0, 3).map((b) => ({ name: b.name, runs: b.runs, balls: b.balls, fours: b.fours, sixes: b.sixes, notOut: !b.out })),
    topBowlers: bowlers.slice(0, 3).map((b) => ({ name: b.name, wickets: b.wickets, runs: b.runs, overs: b.overs })),
    bestOver: { over, runs: c.overRuns[over - 1]!, bowler: balls.find((b) => b.innings === innings && b.over === over)!.bowler },
    fours: c.batters.reduce((n, b) => n + b.fours, 0), sixes: c.batters.reduce((n, b) => n + b.sixes, 0), extras: c.extras.total,
  };
}

export function templateSummary(f: SummaryFacts): Draft {
  const bat = f.topBatters[0]!, bowl = f.topBowlers[0]!;
  const end = f.result ? `${f.result}.` : `${f.bowlingTeam} need ${f.target} to win.`;
  return {
    text: `${f.battingTeam} finished on ${f.total} in ${f.overs} overs. ${bat.name} led the batting with ${bat.runs} off ${plural(bat.balls, 'ball')}, and ${bowl.name} had the best bowling figures with ${bowl.wickets}/${bowl.runs}. ${end}`,
    highlights: [
      `${bat.name}: ${bat.runs}${bat.notOut ? '*' : ''} off ${plural(bat.balls, 'ball')}, ${plural(bat.fours, 'four')} and ${plural(bat.sixes, 'six', 'sixes')}`,
      `${bowl.name}: ${bowl.wickets}/${bowl.runs} in ${bowl.overs} overs`,
      `Biggest over: ${plural(f.bestOver.runs, 'run')} in over ${f.bestOver.over}, bowled by ${f.bestOver.bowler}`,
    ],
  };
}

const RESULT_WORDS = /\b(?:won|wins?|winning|winners?|victory|victorious|beat|beats|beaten|defeat\w*|triumph\w*|clinch\w*|chased? (?:it )?down|sealed?|tied|successful chase|lost the (?:match|game))\b/;
const INVENTED = /\b(?:drop(?:s|ped)|review\w*|umpires?|injur\w*|career|debut|records?|season|history|historic|average|captain\w*|hat[ -]?tricks?|maidens?|ducks?|golden|powerplay|partnerships?|stand|pitch|crowd|weather)\b/;

/**
 * Null when a text is safe to show, else why not. Numbers are tied to whoever a clause is about: in a clause with a
 * player and no team, only that player's numbers are allowed, so real figures cannot be handed to the wrong person.
 */
export function summaryProblem(text: string, f: SummaryFacts, max: number, squads: Iterable<string> = []): string | null {
  if (!text || text.length > max) return 'length';
  if (/[\n\r<>{}\[\]_#`]|https?:|www\./.test(text)) return 'format';
  const people = [...f.topBatters, ...f.topBowlers].map((p) => p.name).concat(f.bestOver.bowler);
  const stranger = strangerIn(text, [...people, f.battingTeam, f.bowlingTeam], squads);
  if (stranger) return `name ${stranger}`;

  const [runs, wickets] = f.total.split('/') as [string, string];
  const teamNumbers = [runs, wickets, f.overs, String(Math.floor(Number(f.overs))), String(f.runRate), f.runRate.toFixed(1), f.runRate.toFixed(2),
    String(f.target), String(f.bestOver.runs), String(f.bestOver.over), String(f.fours), String(f.sixes), String(f.extras), f.innings === 1 ? '1st' : '2nd'];
  const numbersOf = (name: string): string[] => [
    ...f.topBatters.filter((b) => b.name === name).flatMap((b) => [b.runs, b.balls, b.fours, b.sixes]),
    ...f.topBowlers.filter((b) => b.name === name).flatMap((b) => [b.wickets, b.runs, b.overs, Math.floor(Number(b.overs))]),
    ...(f.bestOver.bowler === name ? [f.bestOver.runs, f.bestOver.over] : []),
  ].map(String);

  let rest = text;
  if (f.result) rest = rest.replaceAll(f.result, ' ');
  // "need 160 to win" is the target, not a claim about who won.
  rest = rest.replace(new RegExp(`\\bneed(?:s|ed|ing)? ${f.target}(?: runs)? to win\\b`, 'g'), `need ${f.target}`);
  if (RESULT_WORDS.test(rest.toLowerCase())) return 'result';
  if (INVENTED.test(rest.toLowerCase())) return 'invented';
  // The point in "8.45" does not end a clause.
  for (const clause of rest.split(/[;!?,:]|\.(?!\d)|\bwhile\b|\bbut\b/)) {
    const numbers = canonical(clause).replace(/[–-]/g, ' ').match(/\d+(?:\.\d+)?(?:st|nd|rd|th)?/g) ?? [];
    const named = people.filter((p) => mentions(clause, p));
    const team = mentions(clause, f.battingTeam) || mentions(clause, f.bowlingTeam);
    // A clause that names nobody ("with 3 sixes") carries on from an earlier one, so any fact will do.
    const allowed = new Set([...(named.length === 0 || team ? teamNumbers : []), ...(named.length === 0 ? people : named).flatMap(numbersOf)]);
    const wrong = numbers.find((n) => !allowed.has(n));
    if (wrong) return `number ${wrong}`;
  }
  return null;
}

const SYSTEM = `You write the end-of-innings summary of a cricket match. The user turn is a JSON object with all the facts you have.
Reply with only JSON: {"text": "...", "highlights": ["...", "...", "..."]}.
- text: 2 or 3 sentences, at most 400 characters. highlights: exactly 3 short lines, at most 110 characters each.
- Use only these names and numbers, exactly as given. Do not add up, round, compare or estimate anything.
- Keep each number next to the player or team it belongs to, with the name in the same clause.
- Do not mention partnerships, ducks, records, dropped catches, the crowd or the pitch.
- If there is a "result", you may copy it word for word. Otherwise say nothing about who wins.
- Plain text, no markdown.`;

/** Why the draft was refused, or the draft itself. */
export function readDraft(reply: string, f: SummaryFacts, squads: string[]): Draft | string {
  const o = parseObject(reply);
  if (!o || typeof o.text !== 'string' || !Array.isArray(o.highlights) || o.highlights.length !== 3 || !o.highlights.every((h) => typeof h === 'string')) return 'shape';
  const text = o.text.trim();
  const highlights = (o.highlights as string[]).map((h) => h.trim()) as [string, string, string];
  const problem = summaryProblem(text, f, MAX_TEXT, squads) ?? highlights.map((h) => summaryProblem(h, f, MAX_HIGHLIGHT, squads)).find((p) => p !== null);
  return problem ?? { text, highlights };
}

export function createSummarizer({ llm, repo, bus, isWatched = () => true }: {
  llm: Llm; repo: Pick<Repo, 'getMatch' | 'ballsOfGame' | 'saveSummary'>; bus: Pick<Bus, 'publish'>;
  /** False saves the AI call: the demo plays all day, mostly to nobody. */ isWatched?: (matchId: string) => boolean;
}): Summarizer {
  return {
    async onBall(ball) {
      if (!ball.inningsComplete) return;
      const { matchId, game, innings } = ball;
      // Read by game, not "current state": in a looping match the next game may start while this runs.
      const [match, balls] = await Promise.all([repo.getMatch(matchId), repo.ballsOfGame(matchId, game)]);
      const state = match && reduceBalls(matchId, match.teams, match.overs, balls);
      if (!state) throw new Error(`summary: no balls for ${matchId} game ${game}`);
      const facts = summaryFacts(state, balls, innings);

      let draft: Draft | string = 'off';
      if (llm.enabled && isWatched(matchId)) {
        try {
          const reply = await within(SUMMARY_TIMEOUT_MS, llm.complete({
            system: SYSTEM, user: JSON.stringify(facts), json: true, maxTokens: 350, temperature: 0.5, timeoutMs: SUMMARY_TIMEOUT_MS, purpose: 'summary',
          }));
          draft = readDraft(reply, facts, match.teams.flatMap((t) => t.players));
        } catch { draft = 'no reply'; }
      }
      const ai = typeof draft !== 'string';
      const summary: InningsSummary = { matchId, game, innings, ...(typeof draft === 'string' ? templateSummary(facts) : draft), source: ai ? 'ai' : 'template', ts: new Date().toISOString() };
      await repo.saveSummary(summary);
      await bus.publish(matchId, { type: 'summary', summary });
    },
  };
}
