// Clean-room bidirectional (LTR + RTL) physical leaf and spread mathematics.
//
// Conventions:
//  - `from` (1 | 2 | 3): the 1-based page printed on the first side of the first interior leaf.
//      1 -> all pages are inside (no separate outside cover)
//      2 -> page 1 is the outside cover, interior leaves start at page 2
//      3 -> page 1 is cover, page 2 is inside front cover, interior leaves start at page 3
//  - `logicalSpread` (r = 0 .. leaves): 0 is the start of reading, `leaves` is the end of reading.
//  - `physicalSpread` (s = 0 .. leaves): number of physical leaves resting on the LEFT stack.
//      In LTR: s = r          (0 at start -> leaves at end; advancing turns right -> left, dir = +1)
//      In RTL: s = leaves - r (leaves at start -> 0 at end; advancing turns left -> right, dir = -1)

export function firstInteriorPage(from: number): number {
  return from > 1 ? 2 : 1;
}

export function insideFrontCoverPage(from: number, pageCount: number): number | null {
  return from === 3 && pageCount >= 2 ? 2 : null;
}

export function leavesCount(pageCount: number, from: number): number {
  return Math.max(1, Math.ceil((Math.max(1, pageCount) - from + 1) / 2));
}

export function maxLogicalSpread(pageCount: number, from: number): number {
  return Math.max(0, Math.floor((Math.max(1, pageCount) - from + 1) / 2));
}

export function physSpread(logicalR: number, leaves: number, rtl: boolean): number {
  const r = Math.max(0, Math.min(leaves, logicalR));
  return rtl ? leaves - r : r;
}

export function logSpread(physS: number, leaves: number, rtl: boolean): number {
  const s = Math.max(0, Math.min(leaves, physS));
  return rtl ? leaves - s : s;
}

/** Visible 1-based pages { left, right } at a given logical reading spread r. */
export function pagesAtLogical(
  from: number,
  pageCount: number,
  logicalR: number,
  rtl: boolean,
): { left: number | null; right: number | null } {
  const a = 2 * logicalR + from - 1;
  const b = a + 1;
  const minP = firstInteriorPage(from);
  const va = a >= minP && a <= pageCount ? a : null;
  const vb = b >= minP && b <= pageCount ? b : null;
  return rtl ? { left: vb, right: va } : { left: va, right: vb };
}

/**
 * Printed pages on physical leaf `k` (0 .. leaves-1):
 *   front = side facing UP when leaf k lies on the RIGHT stack
 *   back  = side facing UP when leaf k lies on the LEFT stack
 */
export function leafSides(
  from: number,
  pageCount: number,
  leaves: number,
  k: number,
  rtl: boolean,
): { front: number | null; back: number | null } {
  const minP = firstInteriorPage(from);
  const valid = (n: number) => (n >= minP && n <= pageCount ? n : null);
  if (!rtl) {
    return { front: valid(2 * k + from), back: valid(2 * k + from + 1) };
  }
  const i = leaves - 1 - k;
  return { front: valid(2 * i + from + 1), back: valid(2 * i + from) };
}

export function logicalSpreadForPage(from: number, page: number): number {
  return Math.max(0, Math.floor((page - from + 1) / 2));
}

export function primaryPageAtLogical(from: number, pageCount: number, logicalR: number): number {
  const minP = firstInteriorPage(from);
  return Math.min(pageCount, Math.max(minP, 2 * logicalR + from - 1));
}
