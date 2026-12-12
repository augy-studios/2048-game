// A board drawn from a list of sixteen values, for network races: the one a
// player plays on, and the small ones of everybody else. Unlike the board in
// js/game.js it never runs a game. It is handed what the host says the board
// is, and when that is one move on from the last, it slides the tiles there.

import { CELLS, WIN_TILE, slide } from "./engine.js";

const same = (a, b) => a.every((v, i) => v === b[i]);

export class BoardView {
  // `root` holds a .board; build() makes one inside it.
  constructor(root, { animate = true } = {}) {
    this.animate = animate;
    this.board = null;
    this.tileEls = new Array(CELLS).fill(null);
    this.leftovers = [];
    this.timer = 0;

    const cells = document.createElement("div");
    cells.className = "cells";
    cells.setAttribute("aria-hidden", "true");
    for (let i = 0; i < CELLS; i++) {
      const cell = document.createElement("div");
      cell.className = "cell";
      cells.append(cell);
    }
    this.tiles = document.createElement("div");
    this.tiles.className = "tiles";
    this.tiles.setAttribute("aria-hidden", "true");
    this.el = document.createElement("div");
    this.el.className = "board";
    this.el.append(cells, this.tiles);
    root.append(this.el);
  }

  makeTile(value, at, kind) {
    const el = document.createElement("div");
    const digits = Math.min(String(value).length, 6);
    el.className = `tile ${value <= WIN_TILE ? `tile-${value}` : "tile-super"} digits-${digits}${kind ? ` is-${kind}` : ""}`;
    el.textContent = value;
    el.style.setProperty("--r", String(at >> 2));
    el.style.setProperty("--c", String(at & 3));
    this.tiles.append(el);
    return el;
  }

  settle() {
    clearTimeout(this.timer);
    this.leftovers.forEach((el) => el.remove());
    this.leftovers = [];
  }

  // Redraws everything, with no motion.
  draw(board) {
    this.settle();
    this.tiles.replaceChildren();
    this.board = board.slice();
    this.tileEls = board.map((v, i) => (v ? this.makeTile(v, i, null) : null));
  }

  // Shows `next`. `dir` is the move that led to it from the last board shown,
  // when the host said there was exactly one; the tiles slide if the two
  // boards really are that move apart, and the board is simply redrawn if not.
  update(next, dir = null) {
    const cur = this.board;
    if (cur && same(cur, next)) return;
    if (this.animate && cur && dir) {
      const result = slide(cur, dir);
      const spawn = result && spawnedAt(result.board, next);
      if (spawn !== undefined) {
        this.slideTo(result, spawn === -1 ? null : { at: spawn, value: next[spawn] });
        this.board = next.slice();
        return;
      }
    }
    this.draw(next);
  }

  slideTo(result, spawned) {
    this.settle();
    const nextEls = new Array(CELLS).fill(null);
    for (const s of result.slides) {
      const el = this.tileEls[s.from];
      el.style.setProperty("--r", String(s.to >> 2));
      el.style.setProperty("--c", String(s.to & 3));
      if (s.merged) {
        this.leftovers.push(el, nextEls[s.to]);
        nextEls[s.to] = this.makeTile(s.value * 2, s.to, "merged");
      } else {
        nextEls[s.to] = el;
      }
    }
    if (spawned) nextEls[spawned.at] = this.makeTile(spawned.value, spawned.at, "new");
    this.tileEls = nextEls;
    this.timer = setTimeout(() => this.settle(), 150);
  }

  clear() {
    this.settle();
    this.tiles.replaceChildren();
    this.board = null;
    this.tileEls = new Array(CELLS).fill(null);
  }
}

// The one cell that `next` has and the slid board does not, -1 when they are
// the same, or undefined when `next` is not that slide plus one new tile.
function spawnedAt(slid, next) {
  let at = -1;
  for (let i = 0; i < CELLS; i++) {
    if (slid[i] === next[i]) continue;
    if (slid[i] !== 0 || next[i] === 0 || at !== -1) return undefined;
    at = i;
  }
  return at;
}
