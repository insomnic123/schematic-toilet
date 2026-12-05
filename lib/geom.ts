// Geometry helpers shared by the editor: grid snapping, rotation, bounding boxes,
// point-on-segment tests, wire simplification and junction-dot detection.
import type { Pt } from './types';

// Grid spacing in sheet units. Parts, pins and wire corners all sit on this grid.
export const GRID = 10;
// An axis-aligned box as [left, top, right, bottom].
export type Box = [number, number, number, number];

// Round a single coordinate to the nearest grid line.
export const snap = (v: number) => Math.round(v / GRID) * GRID;
// Round a point to the nearest grid intersection.
export const snapPt = (p: Pt): Pt => ({ x: snap(p.x), y: snap(p.y) });
// True when two points are exactly the same.
export const eq = (a: Pt, b: Pt) => a.x === b.x && a.y === b.y;
// A string key for a point, so points can be used in Maps and Sets.
export const keyOf = (p: Pt) => p.x + ',' + p.y;

/**
 * Rotate a point around the origin by 0/90/180/270 degrees.
 * Matches SVG's rotate(): positive angles turn clockwise on screen (y points down).
 */
export function rotPt(p: Pt, r: number): Pt {
  switch (((r % 360) + 360) % 360) {
    case 90:
      return { x: -p.y, y: p.x };
    case 180:
      return { x: -p.x, y: -p.y };
    case 270:
      return { x: p.y, y: -p.x };
    default:
      return { x: p.x, y: p.y };
  }
}

/** Rotate a box around the origin, returning the box that encloses the rotated corners. */
export function rotBox(b: Box, r: number): Box {
  const a = rotPt({ x: b[0], y: b[1] }, r);
  const c = rotPt({ x: b[2], y: b[3] }, r);
  return [Math.min(a.x, c.x), Math.min(a.y, c.y), Math.max(a.x, c.x), Math.max(a.y, c.y)];
}

/**
 * Is point p on the straight segment a-b (end points included)?
 * The cross product checks p is on the infinite line; the min/max checks keep it between a and b.
 */
export function onSeg(p: Pt, a: Pt, b: Pt): boolean {
  const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  if (Math.abs(cross) > 1e-6) return false;
  return (
    p.x >= Math.min(a.x, b.x) &&
    p.x <= Math.max(a.x, b.x) &&
    p.y >= Math.min(a.y, b.y) &&
    p.y <= Math.max(a.y, b.y)
  );
}

/** Is point p on any segment of a polyline (or equal to it, for a single-point polyline)? */
export function onPolyline(p: Pt, pts: Pt[]): boolean {
  for (let i = 0; i < pts.length - 1; i++) if (onSeg(p, pts[i], pts[i + 1])) return true;
  return pts.length === 1 && eq(p, pts[0]);
}

/** Drop points that repeat the point just before them. */
function dedupe(pts: Pt[]): Pt[] {
  const out: Pt[] = [];
  for (const p of pts) if (!out.length || !eq(out[out.length - 1], p)) out.push(p);
  return out;
}

/**
 * Clean up a polyline: remove repeated points and any middle point that lies on a straight line
 * between its neighbours (including a wire that doubles back on itself). Repeats until stable.
 */
export function simplify(pts: Pt[]): Pt[] {
  let out = dedupe(pts);
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 1; i < out.length - 1; i++) {
      const a = out[i - 1], b = out[i], c = out[i + 1];
      // Zero cross product: a, b and c are collinear, so b adds nothing.
      const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
      if (cross === 0) {
        out.splice(i, 1);
        out = dedupe(out);
        changed = true;
        break;
      }
    }
  }
  return out;
}

/** Is box `inner` completely inside box `outer`? (Used for left-to-right box selection.) */
export function boxContains(outer: Box, inner: Box) {
  return inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];
}
/** Do two boxes overlap at all? (Used for right-to-left "touch" box selection.) */
export function boxHits(a: Box, b: Box) {
  return a[0] <= b[2] && a[2] >= b[0] && a[1] <= b[3] && a[3] >= b[1];
}
/** The bounding box of the segment a-b. */
export function segBox(a: Pt, b: Pt): Box {
  return [Math.min(a.x, b.x), Math.min(a.y, b.y), Math.max(a.x, b.x), Math.max(a.y, b.y)];
}
/** The box spanned by two corner points in any order (e.g. the two ends of a drag). */
export function normBox(a: Pt, b: Pt): Box {
  return segBox(a, b);
}

/**
 * Find where junction dots belong: wire points where three or more connections meet.
 * Counting at each point: a wire that ends there counts 1, a wire that bends or passes
 * straight through counts 2, and each component pin there counts 1.
 */
export function junctions(wires: { pts: Pt[] }[], pins: Pt[]): Pt[] {
  // Candidate points: every wire end and corner (a dot can only sit on a wire point).
  const cands = new Map<string, Pt>();
  for (const w of wires) for (const p of w.pts) cands.set(keyOf(p), p);
  // How many component pins sit on each point.
  const pinCount = new Map<string, number>();
  for (const p of pins) pinCount.set(keyOf(p), (pinCount.get(keyOf(p)) || 0) + 1);
  const out: Pt[] = [];
  for (const [k, P] of cands) {
    let n = pinCount.get(k) || 0;
    for (const w of wires) {
      const pts = w.pts;
      for (let i = 0; i < pts.length; i++) {
        // The wire has a point here: an end (1 connection) or a corner (2).
        if (eq(pts[i], P)) n += i === 0 || i === pts.length - 1 ? 1 : 2;
      }
      for (let i = 0; i < pts.length - 1; i++) {
        // The wire passes through here mid-segment (2 connections).
        if (!eq(pts[i], P) && !eq(pts[i + 1], P) && onSeg(P, pts[i], pts[i + 1])) n += 2;
      }
      if (n >= 3) break;  // Already enough for a dot; no need to check other wires.
    }
    if (n >= 3) out.push(P);
  }
  return out;
}
