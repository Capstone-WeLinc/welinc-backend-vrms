import { Prisma } from '@prisma/client';

// Spec 0044, AC-11: the search query is built here, one group per word, so a synonym can stand
// in for any single word (websearch_to_tsquery can't say that).

const STOP_WORDS = new Set(
  'a an and are as at be but by for from has have in is it its no not of on or so that the then there this to was when while with'.split(
    ' ',
  ),
);

const ISSUE_WORDS = 20;

const split = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/**
 * Each unit is the alternatives for one word of the text (or one synonym phrase found in it),
 * every alternative being its words in order.
 */
export function queryUnits(
  text: string,
  groups: string[][],
  max = Infinity,
): string[][][] {
  const words = split(text);
  const phrases = groups
    .flatMap((group) => group.map((w) => ({ parts: split(w), group })))
    .filter((p) => p.parts.length > 0)
    .sort((a, b) => b.parts.length - a.parts.length);
  const units: string[][][] = [];
  const seen = new Set<string>();
  for (let i = 0; i < words.length && units.length < max;) {
    const hit = phrases.find((p) =>
      p.parts.every((part, k) => words[i + k] === part),
    );
    const own = hit ? hit.parts : [words[i]];
    i += own.length;
    const key = own.join(' ');
    if (seen.has(key) || (!hit && STOP_WORDS.has(key))) continue;
    seen.add(key);
    const alternatives = [own, ...(hit?.group.map(split) ?? [])];
    units.push([
      ...new Map(alternatives.map((a) => [a.join(' '), a])).values(),
    ]);
  }
  return units;
}

// The words are letters and digits only, so they are safe inside to_tsquery
const both = (term: string) =>
  Prisma.sql`to_tsquery('english', ${term}) || to_tsquery('simple', ${term})`;

/**
 * Typed search: every word must match (the last one also as a prefix). Issue text: any of the
 * first 20 distinct words. Null when nothing is left to search for.
 */
export function buildTsquery(
  text: string,
  groups: string[][],
  mode: 'typed' | 'issue',
): Prisma.Sql | null {
  const units = queryUnits(
    text,
    groups,
    mode === 'issue' ? ISSUE_WORDS : Infinity,
  );
  if (units.length === 0) return null;
  const built = units.map((alternatives, i) => {
    const prefix = mode === 'typed' && i === units.length - 1;
    const parts = alternatives.map((words, a) =>
      both(words.join(' <-> ') + (prefix && a === 0 ? ':*' : '')),
    );
    return Prisma.sql`(${Prisma.join(parts, ' || ')})`;
  });
  return Prisma.sql`(${Prisma.join(built, mode === 'typed' ? ' && ' : ' || ')})`;
}
