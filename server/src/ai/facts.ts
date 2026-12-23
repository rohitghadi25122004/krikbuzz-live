/** Shared checks that keep generated text inside the facts it was given. */

const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth', 'eleventh', 'twelfth',
  'thirteenth', 'fourteenth', 'fifteenth', 'sixteenth', 'seventeenth', 'eighteenth', 'nineteenth', 'twentieth'];
const VALUE = new Map<string, number>([
  ...UNITS.map((w, i): [string, number] => [w, i]), ...TENS.map((w, i): [string, number] => [w, 20 + i * 10]),
  ['nil', 0], ['nought', 0], ['single', 1], ['couple', 2], ['pair', 2], ['brace', 2], ['double', 2], ['twice', 2],
  ['triple', 3], ['treble', 3], ['thrice', 3], ['dozen', 12], ['ton', 100], ['century', 100], ['hundred', 100],
]);
const WORD = `(?:${[...VALUE.keys(), ...ORDINALS].join('|')})`;
const NUMBER_WORDS = new RegExp(`\\b${WORD}(?:(?:[\\s-]+|\\s+and\\s+)${WORD})*\\b`, 'g');

export function ordinal(n: number): string {
  const tail = n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th';
  return `${n}${tail}`;
}

/** Lower-cases and writes every number word as digits: "Twenty-four for two" -> "24 for 2", "third" -> "3rd". */
export function canonical(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[‘’]/g, "'")
    .replace(/\bhalf[\s-]centur(?:y|ies)\b/g, '50').replace(/\bhat[\s-]?tricks?\b/g, '3')
    .replace(NUMBER_WORDS, (run) => {
      const out: string[] = [];
      let n: number | null = null;
      const flush = (): void => { if (n !== null) out.push(String(n)); n = null; };
      for (const word of run.split(/[\s-]+/)) {
        const ord = ORDINALS.indexOf(word);
        if (word === 'and') { if (n === null || n % 100 !== 0) { flush(); out.push('and'); } continue; }
        if (ord >= 0) {
          const joins = n !== null && n >= 20 && n % 10 === 0 && ord < 9;
          const value = (joins ? n! : 0) + ord + 1;
          if (joins) n = null; else flush();
          out.push(ordinal(value));
          continue;
        }
        const v = VALUE.get(word)!;
        if (word === 'hundred' && n !== null && n > 0 && n < 10) n *= 100;
        else if (n !== null && n >= 100 && n % 100 === 0 && v < 100) n += v;
        else if (n !== null && n >= 20 && n % 10 === 0 && v > 0 && v < 10) n += v;
        else { flush(); n = v; }
      }
      flush();
      return out.join(' ');
    });
}

/** Every number in the text; ordinals keep their suffix ("3rd"). */
export function numbersIn(text: string): string[] {
  return canonical(text).match(/\d+(?:\.\d+)?(?:st|nd|rd|th)?/g) ?? [];
}

const words = (s: string): string[] => s.toLowerCase().match(/\p{L}+/gu) ?? [];
export const nameWords = (names: Iterable<string>): Set<string> => new Set([...names].flatMap(words));
export const mentions = (text: string, name: string): boolean => {
  const have = new Set(words(text));
  return words(name).some((w) => w.length > 2 && have.has(w));
};

const SHOUTS = new Set(('four six out wicket gone wide no ball bowled caught lbw stumped run dot bang boom shot what huge wow maximum over '
  + 'end t drs and the a it yes oh that this into for').split(' '));
const PLAIN_SUBJECTS = new Set(('he she it they this that these those ball batter bowler shot who what there here nothing everyone '
  + 'fielders fielder bat innings runs wickets overs and but as with one two three four five six').split(' '));

/**
 * Null when every name in the text is allowed. `known` are other real names (the squads) that must not appear.
 * Capitals mid-sentence must be allowed names; at the start of a sentence a stranger is spotted by the verb after it.
 */
export function strangerIn(text: string, allowed: Iterable<string>, known: Iterable<string>): string | null {
  const ok = nameWords(allowed);
  const others = nameWords(known);
  const tokens = [...text.matchAll(/\p{L}+/gu)];
  for (const [i, m] of tokens.entries()) {
    const word = m[0], low = word.toLowerCase();
    if (ok.has(low)) continue;
    const capital = /^\p{Lu}/u.test(word);
    if (others.has(low) && (capital || low.length > 4)) return word;
    if (!capital || word.length < 2) continue;
    if (word === word.toUpperCase()) { if (!SHOUTS.has(low)) return word; continue; }
    const before = text.slice(0, m.index).trimEnd();
    if (before !== '' && !/[.!?:]["')]?$/.test(before)) return word;
    const next = tokens[i + 1]?.[0] ?? '';
    const possessive = /^['’]s\b/.test(text.slice(m.index + word.length));
    if (!PLAIN_SUBJECTS.has(low) && (possessive || /^\p{Ll}{2,}s$/u.test(next))) return word;
  }
  return null;
}

/** The first JSON object in a reply, even inside a code fence. Null when there is none. */
export function parseObject(reply: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1));
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

/** Rejects after `ms`, so a caller's own deadline holds whatever the client does. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('too slow')), ms); });
  try { return await Promise.race([work, late]); } finally { clearTimeout(timer); }
}

export const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
