// WORDS THAT BREAK A COMMAND STRING, shared by every suite that asks whether one
// arrives exactly: tests/ssh-windows.test.mjs, tests/ssh-live.test.mjs and
// tests/ssh-windows-live.test.mjs. No tests of its own.

const RUNS = Array.from({ length: 9 }, (_, i) => '\\'.repeat(i + 1));
const AFTER = ['a', ' ', "'", '"', '$', '$HOME', '`', '*', '?', '[', '%', '%PATH%', '\n', '\t', '&', '!', '^', '\r', 'é', '😀', ''];

export const HOSTILE = [
  ...RUNS.flatMap(run => AFTER.flatMap(c => [run + c, `x${run}${c}y`, `"${run}${c}"`, `'${run}${c}'`])),
  ...AFTER,
  '\r\n', 'a\rb\r', '\r\\\\\r', '"\r"', "'\r'", 'C:\\Users\\x', '\\\\server\\share\\', '/c/Users/x', '//x',
  's/\\\\/\\//g', "it's \\\\'quoted\\\\'", '-n', 'trailing \n',
];

/** `n` seeded random words, leaning on the characters a quoting rule can get wrong. */
export function randomWords(n, seed = 0x2f6e2b1) {
  const rnd = (below) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) % below;
  };
  const alphabet = ['\\', '\\', '\\', '\\\\', '\\\\\\', "'", "'", '"', '"', '$', '$', '\n', '\n', '\r', '\r',
    '`', '*', '%', ' ', '\t', '!', '(', ')', ';', '#', 'a', 'Z', '0', '/', 'é', '😀'];
  return Array.from({ length: n }, () => Array.from({ length: rnd(13) }, () => alphabet[rnd(alphabet.length)]).join(''));
}

/**
 * Words that would leave `file` behind if a login shell evaluated any of their
 * text. Used several to a command: where one leaves a quote open, the next is
 * the text that falls outside it.
 */
export function tracingWords(file) {
  const run = `touch ${file}`;
  const texts = [`; ${run}; `, `\n${run}\n`, `$(${run})`, `(${run})`, `\`${run}\``, `"; ${run}; "`, `'; ${run}; '`, `| ${run} #`, `& ${run} &`];
  const edges = ['', '\\', '\\\\', '\\\\\\', "'", "\\'", '"', '\\"', '\r', '\\\r', '\\\\\r', '\r\\'];
  return edges.flatMap(edge => texts.flatMap(text => [`a${edge}`, `${edge}${text}${edge}`]));
}

/**
 * `words` in groups whose command stays short enough for a Windows host's
 * command line, so that what is tested is the spelling and not the way round.
 */
export function batches(words, room = 6_000) {
  const out = [[]];
  let size = 0;
  for (const w of words) {
    // More than either character costs in any spelling the provider uses.
    const cost = [...w].reduce((n, c) => n + (c === '\r' ? 20 : /['"\\]/.test(c) ? 8 : 1), 12);
    if (size + cost > room) { out.push([]); size = 0; }
    out.at(-1).push(w);
    size += cost;
  }
  return out;
}
