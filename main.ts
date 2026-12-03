// Nonogram solver for make.fun's "Build the best nonogram solver, 2 December 2026".
// One run answers a whole set: it reads /input/<id>/puzzle.txt for every id and writes
// /output/<id>/solution.txt (input/output dirs from MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR).
// Method: exact line solving (forward/backward DP over each line's placements) to a fixed
// point, then full cell probing, then depth-first search branching on the most constrained
// line's first unknown cell, in two attempts (FILLED first with a root probe, then EMPTY
// first without one) that share a deterministic work budget. Work budgets (counts of
// line solves, never the clock) decide the search — two runs on the same data take the
// same path. A wall-clock guard only stops work far past the point the budgets already
// end it, so it never fires in a normal run; each puzzle also gets a fair share of the
// remaining wall clock, so one hard puzzle cannot starve the rest of the set. Unknown
// cells of an unsolved puzzle are written as '.' (a valid grid that scores 0 unless it
// happens to satisfy every clue).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

type Puzzle = { width: number; height: number; rows: number[][]; cols: number[][] };

function readPuzzle(text: string): Puzzle {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0]!.split(' ').map(Number);
  const clue = (l: string): number[] => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  return {
    width: width!,
    height: height!,
    rows: lines.slice(1, 1 + height!).map(clue),
    cols: lines.slice(1 + height!, 1 + height! + width!).map(clue),
  };
}

/** Scratch buffers reused by every line solve, sized to the largest line/clue seen. */
class Scratch {
  emptyBefore = new Int32Array(0);
  filledBefore = new Int32Array(0);
  fwd = new Uint8Array(0);
  bwd = new Uint8Array(0);
  canEmpty = new Uint8Array(0);
  fillMark = new Int32Array(0);

  ensure(L: number, k: number): void {
    if (this.emptyBefore.length < L + 1) {
      this.emptyBefore = new Int32Array(L + 1);
      this.filledBefore = new Int32Array(L + 1);
    }
    if (this.fwd.length < (k + 1) * (L + 1)) this.fwd = new Uint8Array((k + 1) * (L + 1));
    if (this.bwd.length < (k + 1) * (L + 2)) this.bwd = new Uint8Array((k + 1) * (L + 2));
    if (this.canEmpty.length < L) this.canEmpty = new Uint8Array(L);
    if (this.fillMark.length < L + 1) this.fillMark = new Int32Array(L + 1);
  }
}

/**
 * Solve one line exactly: every cell all placements of `clue` consistent with `line`
 * agree on is written into `out` (FILLED / EMPTY / UNKNOWN). Returns false when no
 * placement fits (a contradiction). `line` and `out` are views of length L.
 */
function solveLine(line: Int8Array, clue: number[], out: Int8Array, s: Scratch): boolean {
  const L = line.length;
  const k = clue.length;
  s.ensure(L, k);
  const { emptyBefore, filledBefore, fwd, bwd, canEmpty, fillMark } = s;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => emptyBefore[b]! - emptyBefore[a]! === 0;
  const noFilled = (a: number, b: number): boolean => filledBefore[b]! - filledBefore[a]! === 0;
  // fwd[j * (L+1) + i]: blocks 0..j-1 fit in [0, i).
  const W1 = L + 1;
  // The DP writes fwd rows j >= 1 only for i >= 1 and bwd rows j < k only for
  // i <= L - 1, but reads fwd[j * W1] and bwd[j * W2 + L]; the scratch buffers
  // are reused across calls, so those cells must be zeroed here (no blocks fit
  // in an empty prefix, and blocks remain in an empty suffix).
  for (let j = 1; j <= k; j++) fwd[j * W1] = 0;
  for (let j = 0; j < k; j++) bwd[j * (L + 2) + L] = 0;
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1]!;
    const base = j * W1;
    const prev = (j - 1) * W1;
    for (let i = 1; i <= L; i++) {
      let ok = fwd[base + i - 1] === 1 && line[i - 1] !== FILLED;
      const st = i - len;
      if (!ok && st >= 0 && noEmpty(st, i)) {
        if (j === 1) ok = fwd[st] === 1;
        else ok = st >= 1 && line[st - 1] !== FILLED && fwd[prev + st - 1] === 1;
      }
      fwd[base + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W1 + L] !== 1) return false;
  // bwd[j * (L+2) + i]: blocks j..k-1 fit in [i, L).
  const W2 = L + 2;
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j]!;
    const base = j * W2;
    const next = (j + 1) * W2;
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[base + i + 1] === 1;
      const e = i + len;
      if (!ok && e <= L && noEmpty(i, e)) {
        if (j === k - 1) ok = bwd[k * W2 + e] === 1;
        else ok = e < L && line[e] !== FILLED && bwd[next + e + 1] === 1;
      }
      bwd[base + i] = ok ? 1 : 0;
    }
  }
  // canEmpty[c]: some split puts c in a gap; fillMark: placements covering each cell.
  canEmpty.fill(0, 0, L);
  fillMark.fill(0, 0, L + 1);
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W1 + c] === 1 && bwd[j * W2 + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  for (let j = 0; j < k; j++) {
    const len = clue[j]!;
    const fbase = j * W1;
    const bbase = (j + 1) * W2;
    for (let st = 0; st + len <= L; st++) {
      if (!noEmpty(st, st + len)) continue;
      const left = j === 0 ? fwd[st] === 1 : st >= 1 && line[st - 1] !== FILLED && fwd[fbase + st - 1] === 1;
      if (!left) continue;
      const e = st + len;
      const right = j === k - 1 ? bwd[k * W2 + e] === 1 : e < L && line[e] !== FILLED && bwd[bbase + e + 1] === 1;
      if (!right) continue;
      fillMark[st]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c]!;
    const f = run > 0;
    const e = canEmpty[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return true;
}

type LineStatus = 'solved' | 'stuck' | 'contradiction';

/** Line solving to a fixed point on `grid` (changed in place). Work counts line solves. */
function lineSolve(
  p: Puzzle,
  grid: Int8Array,
  budget: { work: number; limit: number },
  s: Scratch,
  dirtyRows: Uint8Array | null = null,
  dirtyCols: Uint8Array | null = null,
): { status: LineStatus; work: number } {
  const W = p.width;
  const H = p.height;
  const rowDirty = dirtyRows ?? new Uint8Array(H).fill(1);
  const colDirty = dirtyCols ?? new Uint8Array(W).fill(1);
  const rowBuf = new Int8Array(W);
  const rowOut = new Int8Array(W);
  const colBuf = new Int8Array(H);
  const colOut = new Int8Array(H);
  let work = 0;
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x]!;
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++work + budget.work > budget.limit) return { status: 'stuck', work };
      if (!solveLine(rowBuf, p.rows[y]!, rowOut, s)) return { status: 'contradiction', work };
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x]!;
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x]!;
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      if (++work + budget.work > budget.limit) return { status: 'stuck', work };
      if (!solveLine(colBuf, p.cols[x]!, colOut, s)) return { status: 'contradiction', work };
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y]!;
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return { status: 'stuck', work };
  return { status: verify(p, grid) ? 'solved' : 'contradiction', work };
}

function lineClue(cells: ArrayLike<number>): number[] {
  const out: number[] = [];
  let run = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

function sameClue(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function verify(p: Puzzle, grid: Int8Array): boolean {
  const W = p.width;
  for (let y = 0; y < p.height; y++) {
    if (!sameClue(lineClue(grid.subarray(y * W, (y + 1) * W)), p.rows[y]!)) return false;
  }
  const col = new Int8Array(p.height);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < p.height; y++) col[y] = grid[y * W + x]!;
    if (!sameClue(lineClue(col), p.cols[x]!)) return false;
  }
  return true;
}

/** Line solving with one cell set, on a copy: the copy and its status. */
function trial(
  p: Puzzle,
  grid: Int8Array,
  cell: number,
  value: number,
  budget: { work: number; limit: number },
  s: Scratch,
): { grid: Int8Array; status: LineStatus; work: number } {
  const g = grid.slice();
  g[cell] = value;
  const W = p.width;
  const H = p.height;
  const dr = new Uint8Array(H);
  const dc = new Uint8Array(W);
  dr[((cell / W) | 0)] = 1;
  dc[cell % W] = 1;
  const r = lineSolve(p, g, budget, s, dr, dc);
  return { grid: g, status: r.status, work: r.work };
}

/**
 * Probing on `grid` (changed in place): line solving, then every unknown cell tried
 * both ways; a value that contradicts is ruled out, and the cells both trials agree
 * on are set. Repeats until a full pass moves nothing or the work budget runs out.
 */
function probe(
  p: Puzzle,
  grid: Int8Array,
  budget: { work: number; limit: number },
  s: Scratch,
): { status: LineStatus; work: number } {
  let work = 0;
  let r = lineSolve(p, grid, budget, s);
  work += r.work;
  budget.work += r.work;
  if (r.status !== 'stuck' || budget.work >= budget.limit) return { status: r.status, work };
  for (let moved = true; moved; ) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (budget.work >= budget.limit) return { status: 'stuck', work };
      const a = trial(p, grid, cell, FILLED, budget, s);
      work += a.work;
      budget.work += a.work;
      if (a.status === 'solved') {
        grid.set(a.grid);
        return { status: 'solved', work };
      }
      const b = trial(p, grid, cell, EMPTY, budget, s);
      work += b.work;
      budget.work += b.work;
      if (budget.work >= budget.limit) return { status: 'stuck', work };
      if (b.status === 'solved' && a.status === 'contradiction') {
        grid.set(b.grid);
        return { status: 'solved', work };
      }
      if (a.status === 'contradiction' && b.status === 'contradiction') {
        return { status: 'contradiction', work };
      }
      let changed = false;
      if (a.status === 'contradiction') {
        grid.set(b.grid);
        changed = true;
      } else if (b.status === 'contradiction') {
        grid.set(a.grid);
        changed = true;
      } else {
        for (let i = 0; i < grid.length; i++) {
          if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
            grid[i] = a.grid[i]!;
            changed = true;
          }
        }
        if (changed) {
          const rr = lineSolve(p, grid, budget, s);
          work += rr.work;
          budget.work += rr.work;
          if (rr.status !== 'stuck') return { status: rr.status, work };
        }
      }
      if (changed) moved = true;
    }
  }
  return { status: 'stuck', work };
}

/** The unknown cell to branch on: first unknown cell of the line with the fewest unknowns. */
function branchCell(p: Puzzle, grid: Int8Array): number {
  const W = p.width;
  const H = p.height;
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  return best;
}

/**
 * Depth-first search for one solution. At every node: line solving (probing at the
 * root only when `probeRoot` — probing deeper costs more than it saves, and on
 * large grids a root probe finds almost nothing, so the caller gates it by size),
 * then branch on the most constrained line's first unknown cell, trying `order`
 * first. Deterministic: node and work budgets, fixed orders, no randomness, no
 * clock in any decision.
 */
function search(
  p: Puzzle,
  start: Int8Array,
  budget: { work: number; limit: number },
  s: Scratch,
  deadlineMs: number,
  order: number[],
  probeRoot: boolean,
): Int8Array | null {
  let nodes = 0;
  const NODE_LIMIT = 200000;
  const visit = (grid: Int8Array, depth: number): Int8Array | null => {
    if (budget.work >= budget.limit || nodes >= NODE_LIMIT) return null;
    if ((nodes & 1023) === 0 && Date.now() > deadlineMs) return null;
    nodes++;
    let status: LineStatus;
    // Probing settles the medium grids fast (the root probe alone cracks the
    // 40-50 puzzles) and, one level down, prunes the search's first branches;
    // on large grids it finds almost nothing, so it is gated by size.
    if ((depth === 0 && probeRoot) || (depth === 1 && p.width * p.height <= 2500)) {
      const pr = probe(p, grid, budget, s);
      status = pr.status;
    } else {
      const r = lineSolve(p, grid, budget, s);
      budget.work += r.work;
      status = r.status;
    }
    if (budget.work >= budget.limit) return null;
    if (status === 'contradiction') return null;
    if (status === 'solved') return grid;
    const cell = branchCell(p, grid);
    if (cell < 0) return null;
    for (const v of order) {
      const g = grid.slice();
      g[cell] = v;
      const found = visit(g, depth + 1);
      if (found) return found;
      if (budget.work >= budget.limit || nodes >= NODE_LIMIT) return null;
      if (Date.now() > deadlineMs) return null;
    }
    return null;
  };
  return visit(start.slice(), 0);
}

/**
 * Solve one puzzle; returns the grid (FILLED/EMPTY/UNKNOWN) and whether it is
 * solved. Two attempts share the work budget: the first tries FILLED first with
 * a root probe (only on grids up to 2500 cells, where probing pays), the second
 * tries EMPTY first without a probe, so a puzzle the first order cannot reach in
 * budget gets a genuinely different search instead of the same tree again.
 */
function solvePuzzle(
  p: Puzzle,
  budget: { work: number; limit: number },
  s: Scratch,
  deadlineMs: number,
): { grid: Int8Array; solved: boolean } {
  const cells = p.width * p.height;
  const grid = new Int8Array(cells);
  const first = lineSolve(p, grid, budget, s);
  budget.work += first.work;
  if (first.status === 'solved') return { grid, solved: true };
  if (first.status === 'contradiction') return { grid, solved: false };
  const total = budget.limit;
  const attempt1Limit = budget.work + Math.floor((total - budget.work) * 0.6);
  const b1 = { work: budget.work, limit: attempt1Limit };
  const found1 = search(p, grid, b1, s, deadlineMs, [FILLED, EMPTY], cells <= 2500);
  budget.work = b1.work;
  if (found1) return { grid: found1, solved: true };
  const b2 = { work: budget.work, limit: total };
  const found2 = search(p, grid, b2, s, deadlineMs, [EMPTY, FILLED], false);
  budget.work = b2.work;
  if (found2) return { grid: found2, solved: true };
  return { grid, solved: false };
}

function gridText(p: Puzzle, grid: Int8Array): string {
  const rows: string[] = [];
  for (let y = 0; y < p.height; y++) {
    let line = '';
    for (let x = 0; x < p.width; x++) line += grid[y * p.width + x] === FILLED ? '#' : '.';
    rows.push(line);
  }
  return rows.join('\n') + '\n';
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const START = Date.now();
const TOTAL_MS = 40000;

const ids = readdirSync(I).sort();
for (let idx = 0; idx < ids.length; idx++) {
  const id = ids[idx]!;
  const puzzle = readPuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8'));
  const cells = puzzle.width * puzzle.height;
  // Work budget scales with size. Each puzzle also gets a fair share of the
  // remaining wall clock, so one hard puzzle cannot starve the rest of the set.
  const limit = cells <= 1000 ? 400000 : cells <= 2500 ? 900000 : 1200000;
  const budget = { work: 0, limit };
  const s = new Scratch();
  const remaining = ids.length - idx;
  const shareMs = Math.max(500, Math.floor((TOTAL_MS - (Date.now() - START)) / remaining));
  const deadline = Date.now() + shareMs;
  const { grid } = solvePuzzle(puzzle, budget, s, deadline);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
}
