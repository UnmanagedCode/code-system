// A SHORT FORM is a cheaper command that gives today's answer or none: when it
// cannot, it prints a MARK and today's command runs behind it, in the same shell.
// This module owns the mark and which paths a short form may be given. The forms
// are listingforms.mjs and fileforms.mjs, and only a held channel carries one.

import { makeNonce } from './fileops.mjs';

/** Fresh per call, so nothing the command prints can hold it: see `makeNonce`. */
export const makeMark = () => `CCOLD-${makeNonce()}`;

/**
 * What a command with a short form in front answered: everything, or, once it fell
 * back, only what today's command printed behind the mark.
 * @param {Buffer} buffer
 * @param {string} mark
 * @returns {{fellBack:boolean, out:Buffer}}
 */
export function splitAtMark(buffer, mark) {
  const at = buffer.indexOf(mark);
  return at === -1 ? { fellBack: false, out: buffer } : { fellBack: true, out: buffer.subarray(at + mark.length) };
}

/**
 * Whether a path is absolute with no empty, `.` or `..` segment, no slash at its end
 * and no newline: what a short form may be given, so that the host's reading of a path
 * (its name, its folder) is the far side's.
 */
export const isPlainPath = (p) => /^(?:\/(?!\.{1,2}(?:\/|$))[^/\n\0]+)+$/.test(p);
