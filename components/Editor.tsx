'use client';

// The schematic editor: toolbar, palette, the drawing sheet (an SVG), the floating properties box
// and all interaction (mouse, keyboard, Apple Pencil and touch).
//
// How it fits together:
//   - The drawing is a Doc { comps, wires } held in React state. Every change goes through
//     commit() (adds an undo step) or live() (temporary, during a drag; one undo step is added
//     when the drag ends via pushBefore()).
//   - The sheet uses "world" coordinates. `view` holds the pan offset and zoom, and toWorld()
//     converts screen positions into world positions. Most positions snap to a 10-unit grid.
//   - A pointer gesture in progress (pan, box select, drag, resize...) lives in modeRef so that
//     fast pointer events never see stale state. Wiring, placing and text editing are similar:
//     each has a state copy (for drawing) and a ref copy (for event handlers).
//   - The drawing is autosaved to the browser's localStorage and can be saved/opened as JSON
//     or exported as SVG/PNG.

import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Comp, Doc, Pt, Wire } from '@/lib/types';
import {
  BLOCKS, blockLayout, linePts, CompView, compBox, compPins, editSpot, getField, isRotatable, makeComp, nextRef,
  positioned, prefixOf, setField, SYMS,
} from '@/lib/symbols';
import {
  Box, boxContains, boxHits, eq, junctions, keyOf, normBox, onPolyline, segBox, simplify, snap, snapPt,
} from '@/lib/geom';
import Palette from './Palette';
import Props, { KeysBubble } from './Props';

// An empty drawing.
const EMPTY: Doc = { comps: [], wires: [] };
// localStorage key the autosave uses.
const STORE = 'schematic-toilet:v1';
// Makes unique ids for new parts and wires (time + counter + a little randomness).
let idc = 0;
const uid = () => Date.now().toString(36) + (idc++).toString(36) + Math.random().toString(36).slice(2, 6);

// The selection: ids of selected components (c) and wires (w).
type Sel = { c: string[]; w: string[] };
const NOSEL: Sel = { c: [], w: [] };

// A wire with one or both ends on a part being dragged, and which ends those are.
type Attached = { pts: Pt[]; ends: [boolean, boolean] };
// The pointer gesture currently in progress on the sheet:
//   none, pan (moving the view), box (drag-selecting), drag (moving the selection),
//   resize (dragging a handle of a part), drawline (drawing a new line/arrow),
//   wedit (dragging a corner or segment handle of a wire).
// Gestures that change the drawing keep `before` so the whole gesture becomes one undo step.
type Mode =
  | { k: 'none' }
  | { k: 'pan'; sx: number; sy: number; px: number; py: number }
  | { k: 'box'; a: Pt }
  | {
      k: 'drag'; start: Pt; before: Doc; dx: number; dy: number; moved: boolean;
      comps: Map<string, Pt>; wires: Map<string, Pt[]>; attached: Map<string, Attached>;
    }
  | { k: 'resize'; id: string; h: string; before: Doc; orig: Comp; moved: boolean }
  | { k: 'drawline'; id: string; start: Pt; before: Doc }
  | { k: 'wedit'; id: string; h: string; before: Doc; orig: Pt[]; moved: boolean };

/**
 * Drag one point of a wire. Neighbouring corners follow so every segment stays
 * horizontal/vertical; a neighbouring end point stays put and gets a new corner instead
 * (so the wire stays connected to its pin).
 */
function moveWireVertex(orig: Pt[], i: number, P: Pt): Pt[] {
  const n = orig.length;
  const left = orig.slice(0, i).map((q) => ({ ...q }));
  const right = orig.slice(i + 1).map((q) => ({ ...q }));
  // Whether a segment is horizontal ('h'), vertical ('v') or neither ('').
  const kind = (a: Pt, b: Pt) => (a.y === b.y && a.x !== b.x ? 'h' : a.x === b.x && a.y !== b.y ? 'v' : '');
  // Fix up the segment before the moved point...
  if (left.length) {
    const a = orig[i - 1], k = kind(a, orig[i]);
    if (i - 1 === 0) {
      if (k === 'h') left.push({ x: P.x, y: a.y });
      else if (k === 'v') left.push({ x: a.x, y: P.y });
    } else if (k === 'h') left[i - 1] = { x: a.x, y: P.y };
    else if (k === 'v') left[i - 1] = { x: P.x, y: a.y };
  }
  // ...and the segment after it.
  if (right.length) {
    const b = orig[i + 1], k = kind(orig[i], b);
    if (i + 1 === n - 1) {
      if (k === 'h') right.unshift({ x: P.x, y: b.y });
      else if (k === 'v') right.unshift({ x: b.x, y: P.y });
    } else if (k === 'h') right[0] = { x: b.x, y: P.y };
    else if (k === 'v') right[0] = { x: P.x, y: b.y };
  }
  return [...left, { ...P }, ...right];
}

/**
 * Slide a whole straight segment of a wire sideways (a horizontal segment moves up/down, a
 * vertical one left/right). If the segment touches an end of the wire, that end stays put
 * and a short jog is added so the wire stays connected.
 */
function moveWireSegment(orig: Pt[], k: number, P: Pt): Pt[] {
  const n = orig.length, a = orig[k], b = orig[k + 1];
  const horiz = a.y === b.y;
  const A = horiz ? { x: a.x, y: P.y } : { x: P.x, y: a.y };
  const B = horiz ? { x: b.x, y: P.y } : { x: P.x, y: b.y };
  const out = orig.slice(0, k).map((q) => ({ ...q }));
  if (k === 0) out.push({ ...a });
  out.push(A, B);
  if (k + 1 === n - 1) out.push({ ...b });
  return [...out, ...orig.slice(k + 2).map((q) => ({ ...q }))];
}

// Tools chosen from the toolbar or with keys S, W, T, L, A.
type Tool = 'select' | 'wire' | 'text' | 'line' | 'arrow';

// The parts of a pointer event the editor uses. A finger tap is replayed as a click with this shape.
type Ptr = {
  clientX: number; clientY: number; target: EventTarget | null; button: number;
  shiftKey: boolean; pointerId: number; pointerType: string; preventDefault: () => void;
};
// Pan offset (x, y) in screen pixels and zoom factor (z).
type View = { x: number; y: number; z: number };
// What the fingers are doing: one finger (pan, or a tap if it hardly moves), or a two-finger pinch.
type TouchMode =
  | { k: 'one'; sx: number; sy: number; v: View; moved: boolean; down: Ptr }
  | { k: 'pinch'; d0: number; m0: Pt; v: View };
// Keep zoom between 20% and 500%.
const clampZ = (z: number) => Math.min(5, Math.max(0.2, z));

/**
 * Read an image file into a data: URL. Large images are scaled down to at most 1600 px and
 * re-encoded so the drawing stays small enough for autosave. Returns the original pixel size.
 */
async function loadImage(file: File): Promise<{ src: string; w: number; h: number }> {
  const url = await new Promise<string>((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result as string);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
  const img = await new Promise<HTMLImageElement>((res, rej) => {
    const i = new Image();
    i.onload = () => res(i);
    i.onerror = rej;
    i.src = url;
  });
  const W = img.naturalWidth || 200, H = img.naturalHeight || 150;
  const max = 1600;
  let src = url;
  if (file.type !== 'image/svg+xml' && (file.size > 500_000 || Math.max(W, H) > max)) {
    const k = Math.min(1, max / Math.max(W, H));
    const cv = document.createElement('canvas');
    cv.width = Math.round(W * k);
    cv.height = Math.round(H * k);
    const ctx = cv.getContext('2d')!;
    const alpha = /png|gif|webp/.test(file.type);
    if (!alpha) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, cv.width, cv.height);
    }
    ctx.drawImage(img, 0, 0, cv.width, cv.height);
    src = alpha ? cv.toDataURL('image/png') : cv.toDataURL('image/jpeg', 0.85);
  }
  return { src, w: W, h: H };
}

// Text being edited in place: which component and field, the text typed so far, and for a brand new
// text box the component that will be created when editing ends (pending).
type Editing = { id: string; field: string; draft: string; pending?: Comp };

// A wire being drawn: the points fixed so far, and which way the next bend goes
// (h = horizontal first, v = vertical first, null = decide from the mouse direction).
type Wiring = { pts: Pt[]; posture: 'h' | 'v' | null };

/**
 * Rubber-banding: when a part moves, stretch a wire attached to it. The attached end moves with
 * the part and the next corner shifts too, so segments stay horizontal/vertical. A one-segment
 * wire gets a new corner. If both ends are attached, the whole wire just moves.
 */
function rubber(pts: Pt[], ends: [boolean, boolean], dx: number, dy: number): Pt[] {
  if (ends[0] && ends[1]) return pts.map((p) => ({ x: p.x + dx, y: p.y + dy }));
  const n = pts.length;
  const i = ends[0] ? 0 : n - 1;
  const j = ends[0] ? 1 : n - 2;
  const a = pts[i], b = pts[j];
  const moved = { x: a.x + dx, y: a.y + dy };
  if (n === 2) {
    const corner = a.y === b.y ? { x: moved.x, y: b.y } : { x: b.x, y: moved.y };
    return ends[0] ? [moved, corner, b] : [b, corner, moved];
  }
  const out = pts.map((p) => ({ ...p }));
  out[i] = moved;
  if (a.y === b.y) out[j] = { x: b.x, y: b.y + dy };
  else out[j] = { x: b.x + dx, y: b.y };
  return out;
}

/** With Shift held: snap a line direction to horizontal, vertical or 45 degrees. */
function constrain(dx: number, dy: number): [number, number] {
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (ax > ay * 2) return [dx, 0];
  if (ay > ax * 2) return [0, dy];
  const m = Math.max(ax, ay);
  return [Math.sign(dx) * m, Math.sign(dy) * m];
}

/**
 * The rest of a wire while drawing: from the last fixed point L to the cursor p via one corner,
 * going horizontal-first or vertical-first.
 */
function previewPts(L: Pt, p: Pt, posture: 'h' | 'v' | null): Pt[] {
  if (eq(L, p)) return [];
  const h = posture ? posture === 'h' : Math.abs(p.x - L.x) >= Math.abs(p.y - L.y);
  const corner = h ? { x: p.x, y: L.y } : { x: L.x, y: p.y };
  return eq(corner, p) ? [p] : [corner, p];
}

/** The box around everything in a drawing, or null if it is empty. */
function docBounds(d: Doc): Box | null {
  let b: Box | null = null;
  const add = (x: Box) => {
    b = b ? [Math.min(b[0], x[0]), Math.min(b[1], x[1]), Math.max(b[2], x[2]), Math.max(b[3], x[3])] : x;
  };
  d.comps.forEach((c) => add(compBox(c)));
  d.wires.forEach((w) => w.pts.forEach((p) => add([p.x, p.y, p.x, p.y])));
  return b;
}

/** Make the browser download a file (via a temporary link). */
function download(name: string, data: Blob) {
  const url = URL.createObjectURL(data);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** True when keystrokes belong to a text field rather than to the sheet's keyboard shortcuts. */
function typingIn(el: Element | null): boolean {
  if (!el) return false;
  const h = el as HTMLElement;
  if (h.isContentEditable || h.tagName === 'TEXTAREA') return true;
  if (h.tagName === 'INPUT') return !['checkbox', 'radio', 'button', 'file', 'range'].includes((h as HTMLInputElement).type);
  return false;
}

/** Quick check that loaded JSON looks like a drawing. */
function isDoc(x: unknown): x is Doc {
  const d = x as Doc;
  return !!d && Array.isArray(d.comps) && Array.isArray(d.wires);
}

/** The whole app screen. */
export default function Editor() {
  /* ---------- state ---------- */

  // The drawing, its title, and what is selected.
  const [doc, setDoc] = useState<Doc>(EMPTY);
  const [title, setTitle] = useState('untitled');
  const [sel, setSel] = useState<Sel>(NOSEL);
  const [view, setView] = useState({ x: 60, y: 60, z: 1 });  // Pan/zoom of the sheet.
  const [size, setSize] = useState({ w: 800, h: 600 });  // Size of the sheet on screen, in pixels.
  const [cursor, setCursor] = useState<Pt>({ x: 0, y: 0 });  // Grid point under the mouse/pencil (used for previews and pasting).
  const [tool, setTool] = useState<Tool>('select');
  const [saveFull, setSaveFull] = useState(false);  // True when autosave failed because the drawing is too big.
  const imgRef = useRef<HTMLInputElement>(null);  // Hidden file input for inserting images.
  const imgAt = useRef<Pt | null>(null);  // Where the next picked image should go (null = middle of the view).
  // Wire being drawn and part being placed. Each has a state copy (to redraw) and a ref copy (for
  // event handlers, so several quick events in a row all see the latest value).
  const [wiringS, setWiringS] = useState<Wiring | null>(null);
  const [placingS, setPlacingS] = useState<Comp | null>(null);
  const wiringRef = useRef<Wiring | null>(null);
  const placingRef = useRef<Comp | null>(null);
  const setWiring = (w: Wiring | null) => { wiringRef.current = w; setWiringS(w); };
  const setPlacing = (c: Comp | null) => { placingRef.current = c; setPlacingS(c); };
  // In-place text editing, with the same state + ref pattern.
  const [editingS, setEditingS] = useState<Editing | null>(null);
  const editingRef = useRef<Editing | null>(null);
  const setEditing = (e: Editing | null) => { editingRef.current = e; setEditingS(e); };
  const taRef = useRef<HTMLTextAreaElement>(null);  // The in-place text editor box.
  // Touch and Apple Pencil bookkeeping: fingers currently down, what they are doing, the last tap
  // (for double-tap detection), and a Pencil/finger drag out of the palette.
  const touches = useRef(new Map<number, Pt>());
  const touchMode = useRef<TouchMode | null>(null);
  const lastTap = useRef<{ t: number; x: number; y: number } | null>(null);
  const lastCustomDbl = useRef(-Infinity);
  const palDrag = useRef<{ type: string; id: number; sx: number; sy: number; active: boolean } | null>(null);
  const lastPalDrop = useRef(-Infinity);
  // True on touch screens (e.g. an iPad), where handles and pin targets are drawn bigger.
  const [coarse, setCoarse] = useState(false);
  useEffect(() => {
    try {
      // "(pointer: coarse)" matches touch screens such as an iPad.
      setCoarse(window.matchMedia('(pointer: coarse)').matches);
    } catch {}
  }, []);
  /**
   * Focus the in-place text editor immediately. On an iPad the on-screen keyboard only opens if
   * focus happens during the tap itself, which is why the editor box is always mounted.
   */
  const focusEditor = () => {
    try {
      taRef.current?.focus({ preventScroll: true });
    } catch {}
  };
  // Keep receiving a pointer's events even if it leaves the sheet (ignores failures).
  const capture = (id: number) => {
    try {
      svgRef.current?.setPointerCapture(id);
    } catch {}
  };
  const [dragTpl, setDragTpl] = useState<Comp | null>(null);  // Part being dragged in from the palette (drawn as a faint preview under the pointer).
  const [box, setBox] = useState<{ a: Pt; b: Pt } | null>(null);  // Selection box while drag-selecting.
  const [histVer, setHistVer] = useState(0);  // Bumped on undo/redo so the properties box reloads its fields.
  const [panning, setPanning] = useState(false);  // True while panning (shows the "grabbing" cursor).

  // The sheet <svg>, the group holding the drawing (used for export), and the hidden Open... input.
  const svgRef = useRef<SVGSVGElement>(null);
  const contentRef = useRef<SVGGElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // Always-current copies of the drawing and view for event handlers.
  const docRef = useRef(doc);
  docRef.current = doc;
  const viewRef = useRef(view);
  viewRef.current = view;
  // Undo / redo stacks of earlier drawings.
  const past = useRef<Doc[]>([]);
  const future = useRef<Doc[]>([]);
  const lastKey = useRef<string | null>(null);  // Key of the last edit, so rapid edits to the same field share one undo step.
  const modeRef = useRef<Mode>({ k: 'none' });  // The pointer gesture in progress.
  const spaceRef = useRef(false);  // True while the space bar is held (space + drag pans).
  const dragType = useRef<string | null>(null);  // Palette item being mouse-dragged (HTML drag-and-drop).
  // Copied parts and wires (Ctrl+C), kept inside the app.
  const clip = useRef<{ comps: Comp[]; wires: Wire[] } | null>(null);
  // Autosave waits until the saved drawing has been loaded, so it never overwrites it with an empty one.
  const loaded = useRef(false);

  /* ---------- history (undo / redo) ---------- */

  // Show a new drawing without adding an undo step (used while dragging).
  const live = (next: Doc) => {
    docRef.current = next;
    setDoc(next);
  };
  // Change the drawing and add an undo step. Changes with the same key in a row (e.g. typing in a
  // field) share one step. Any redo history is discarded.
  const commit = (next: Doc, key?: string) => {
    if (!(key && key === lastKey.current)) {
      past.current.push(docRef.current);
      if (past.current.length > 300) past.current.shift();
    }
    lastKey.current = key ?? null;
    future.current = [];
    live(next);
  };
  // Record a finished gesture as one undo step, using the drawing from before it started.
  const pushBefore = (before: Doc) => {
    past.current.push(before);
    future.current = [];
    lastKey.current = null;
  };
  // Step back / forward through history. The selection is cleared because it may no longer exist.
  const undo = () => {
    const d = past.current.pop();
    if (!d) return;
    future.current.push(docRef.current);
    lastKey.current = null;
    live(d);
    setSel(NOSEL);
    setHistVer((v) => v + 1);
  };
  const redo = () => {
    const d = future.current.pop();
    if (!d) return;
    past.current.push(docRef.current);
    lastKey.current = null;
    live(d);
    setSel(NOSEL);
    setHistVer((v) => v + 1);
  };

  useEffect(() => {
    try {
      // On first load, restore the autosaved drawing and title.
      const raw = localStorage.getItem(STORE);
      if (raw) {
        const j = JSON.parse(raw);
        if (isDoc(j.doc)) live(j.doc);
        if (typeof j.title === 'string') setTitle(j.title);
      }
    } catch {}
    loaded.current = true;
  }, []);
  useEffect(() => {
    // Autosave 300 ms after the last change. If the browser's storage is full (big images), show a warning.
    if (!loaded.current) return;
    const t = setTimeout(() => {
      try {
        localStorage.setItem(STORE, JSON.stringify({ title, doc }));
        setSaveFull(false);
      } catch {
        setSaveFull(true);
      }
    }, 300);
    return () => clearTimeout(t);
  }, [doc, title]);

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    // Track the sheet's on-screen size (used by Fit, zooming around the centre and the grid).
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setSize({ w: r.width, h: r.height });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    // Mouse wheel / trackpad: zoom around the pointer (a trackpad pinch arrives as Ctrl + wheel);
        // sideways scrolling pans. Added by hand (not via React) so it can stop the page from scrolling.
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const mx = e.clientX - r.left, my = e.clientY - r.top;
      const v = viewRef.current;
      if (e.ctrlKey || Math.abs(e.deltaY) >= Math.abs(e.deltaX)) {
        const f = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
        const z = Math.min(5, Math.max(0.2, v.z * f));
        setView({ x: mx - (mx - v.x) * (z / v.z), y: my - (my - v.y) * (z / v.z), z });
      } else {
        setView({ ...v, x: v.x - e.deltaX });
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  /* ---------- derived data ---------- */

  // Every pin position on the sheet, and where junction dots go.
  const allPins = useMemo(() => doc.comps.flatMap((c) => compPins(c)), [doc.comps]);
  const dots = useMemo(() => junctions(doc.wires, allPins), [doc.wires, allPins]);

  // Convert a screen position (from a pointer event) into sheet coordinates.
  const toWorld = (e: { clientX: number; clientY: number }): Pt => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: (e.clientX - r.left - view.x) / view.z, y: (e.clientY - r.top - view.y) / view.z };
  };

  // Does point p land on a pin or an existing wire? Clicking such a point ends the wire being drawn
  // (except at the wire's own starting point).
  const isConnection = (p: Pt, start: Pt) => {
    if (eq(p, start)) return false;
    if (allPins.some((q) => q.x === p.x && q.y === p.y)) return true;
    return doc.wires.some((w) => onPolyline(p, w.pts));
  };

  /* ---------- actions ---------- */

  // Put a new part on the sheet at p and select it. It gets the next free reference (R3, U2...).
  // Text instead opens an empty text box for typing. With `keep` (Shift) the part stays on the
  // cursor for placing more copies.
  const placeAt = (tpl: Comp, p: Pt, keep: boolean) => {
    const d = docRef.current;
    if (tpl.type === 'text') {
      newText(p);
      setPlacing(null);
      return;
    }
    const c: Comp = { ...positioned(tpl, p), id: uid() };
    // Blocks keep a ref that already ends in a number; everything else is numbered automatically.
    if (c.type !== 'block' || !/\d$/.test(c.ref)) c.ref = nextRef(d, prefixOf(c)) || c.ref;
    commit({ ...d, comps: [...d.comps, c] });
    setSel({ c: [c.id], w: [] });
    if (!keep) setPlacing(null);
  };

  // End the wire being drawn, saving it if it has at least one segment.
  const finishWire = (pts: Pt[]) => {
    const s = simplify(pts);
    if (s.length >= 2) {
      const w: Wire = { id: uid(), pts: s };
      commit({ ...docRef.current, wires: [...docRef.current.wires, w] });
    }
    setWiring(null);
  };

  // A click while drawing a wire: fix the preview up to p as new corners. Clicking a pin or another
  // wire finishes; clicking empty space carries on from there.
  const wireClick = (p: Pt) => {
    const wiring = wiringRef.current, placing = placingRef.current;
    if (!wiring) return;
    const L = wiring.pts[wiring.pts.length - 1];
    const pts = simplify([...wiring.pts, ...previewPts(L, p, wiring.posture)]);
    if (!eq(L, p) && isConnection(p, wiring.pts[0])) finishWire(pts);
    else setWiring({ pts, posture: null });
  };

  // Begin a new wire at p.
  const startWire = (p: Pt) => {
    setSel(NOSEL);
    setWiring({ pts: [p], posture: null });
  };

  /* ---------- in-place text editing ---------- */

  // Start typing a brand new text box at p. It is only added to the drawing if something is typed.
  const newText = (p: Pt) => {
    const c: Comp = { ...makeComp('text'), id: uid(), x: p.x, y: p.y, value: '' };
    setSel(NOSEL);
    setEditing({ id: c.id, field: 'value', draft: '', pending: c });
    focusEditor();
  };
  // Edit a text field of an existing part right on the sheet (falls back to its main text if that
  // field can't be edited in place). Returns false if the part has no editable text.
  const startEdit = (id: string, field: string) => {
    const c = docRef.current.comps.find((x) => x.id === id);
    if (!c) return false;
    if (!editSpot(c, field)) {
      if (field !== 'value' && editSpot(c, 'value')) field = 'value';
      else return false;
    }
    setSel({ c: [id], w: [] });
    setEditing({ id, field, draft: getField(c, field) });
    focusEditor();
    return true;
  };
  // Stop editing and save the result: a new text box is created only if text was typed, an existing
  // text box emptied of text is deleted, and unchanged text adds no undo step.
  const finishEdit = () => {
    const ed = editingRef.current;
    if (!ed) return;
    setEditing(null);
    taRef.current?.blur();  // Hide the iPad keyboard / leave the text box.
    const d = docRef.current;
    if (ed.pending) {
      if (ed.draft.trim()) {
        const c = setField(ed.pending, ed.field, ed.draft.replace(/\s+$/, ''));
        commit({ ...d, comps: [...d.comps, c] });
        setSel({ c: [c.id], w: [] });
      }
      return;
    }
    const c = d.comps.find((x) => x.id === ed.id);
    if (!c || getField(c, ed.field) === ed.draft) return;
    if (c.type === 'text' && !ed.draft.trim()) {
      commit({ ...d, comps: d.comps.filter((x) => x.id !== c.id) });
      setSel(NOSEL);
      return;
    }
    commit({ ...d, comps: d.comps.map((x) => (x.id === c.id ? setField(x, ed.field, ed.draft) : x)) });
  };
  useEffect(() => {
    if (!editingS) return;
    const r = requestAnimationFrame(() => {
      const t = taRef.current;
      if (!t) return;
      // Once the editor box is in place, select its text (focusing it too if that hasn't happened yet).
      if (document.activeElement !== t) t.focus({ preventScroll: true });
      t.select();
    });
    return () => cancelAnimationFrame(r);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editingS?.id, editingS?.field]);

  /* ---------- images ---------- */

  // The sheet point in the middle of the screen.
  const viewCenter = (): Pt => ({ x: (size.w / 2 - view.x) / view.z, y: (size.h / 2 - view.y) / view.z });
  // Add an image file to the sheet (at a point, or the middle of the view), at most 300 px across.
  const insertImage = async (file: File, at?: Pt | null) => {
    if (!file.type.startsWith('image/')) return;
    try {
      const im = await loadImage(file);
      const k = Math.min(1, 300 / Math.max(im.w, im.h));
      const tpl: Comp = {
        id: uid(), type: 'image', x: 0, y: 0, rot: 0, ref: '', value: file.name || 'image',
        w: Math.round(im.w * k), h: Math.round(im.h * k), src: im.src, ar: im.w / im.h,
      };
      const c = positioned(tpl, at || viewCenter());
      const d = docRef.current;
      commit({ ...d, comps: [...d.comps, c] });
      setSel({ c: [c.id], w: [] });
      setTool('select');
    } catch {
      alert('Could not read that image.');
    }
  };
  // Open the file picker; the chosen image goes at `at`.
  const pickImage = (at?: Pt) => {
    imgAt.current = at || null;
    imgRef.current?.click();
  };

  /* ---------- editing the selection ---------- */

  // Delete the selected parts and wires.
  const deleteSel = () => {
    if (!sel.c.length && !sel.w.length) return;
    const d = docRef.current;
    commit({
      comps: d.comps.filter((c) => !sel.c.includes(c.id)),
      wires: d.wires.filter((w) => !sel.w.includes(w.id)),
    });
    setSel(NOSEL);
  };

  // Turn selected parts 90 degrees clockwise (parts that can't rotate are skipped).
  const rotateSel = () => {
    const d = docRef.current;
    const ids = sel.c.filter((id) => {
      const c = d.comps.find((x) => x.id === id);
      return c && isRotatable(c);
    });
    if (!ids.length) return;
    commit({ ...d, comps: d.comps.map((c) => (ids.includes(c.id) ? { ...c, rot: (c.rot + 90) % 360 } : c)) });
  };

  // Add copies of parts/wires shifted by (dx, dy), give the parts fresh references, and select the copies.
  const pasteItems = (items: { comps: Comp[]; wires: Wire[] }, dx: number, dy: number) => {
    let d = docRef.current;
    const nc: Comp[] = [];
    for (const c of items.comps) {
      const n: Comp = { ...c, id: uid(), x: c.x + dx, y: c.y + dy, pins: c.pins && JSON.parse(JSON.stringify(c.pins)) };
      const pre = prefixOf(c);
      if (pre) n.ref = nextRef(d, pre);
      d = { ...d, comps: [...d.comps, n] };
      nc.push(n);
    }
    const nw = items.wires.map((w) => ({ id: uid(), pts: w.pts.map((p) => ({ x: p.x + dx, y: p.y + dy })) }));
    d = { ...d, wires: [...d.wires, ...nw] };
    commit(d);
    setSel({ c: nc.map((c) => c.id), w: nw.map((w) => w.id) });
  };

  // The selected parts and wires themselves.
  const selectedItems = () => ({
    comps: doc.comps.filter((c) => sel.c.includes(c.id)),
    wires: doc.wires.filter((w) => sel.w.includes(w.id)),
  });

  // Ctrl+C: remember the selection (deep copy) for pasting.
  const copy = () => {
    const it = selectedItems();
    if (it.comps.length || it.wires.length) clip.current = JSON.parse(JSON.stringify(it));
  };
  // Ctrl+V: paste the copied items with their top-left corner at the cursor.
  const paste = () => {
    const it = clip.current;
    if (!it) return;
    const b = docBounds({ comps: it.comps, wires: it.wires });
    if (!b) return;
    let mx = Infinity, my = Infinity;
    it.comps.forEach((c) => { mx = Math.min(mx, c.x); my = Math.min(my, c.y); });
    it.wires.forEach((w) => w.pts.forEach((p) => { mx = Math.min(mx, p.x); my = Math.min(my, p.y); }));
    pasteItems(it, snap(cursor.x - mx), snap(cursor.y - my));
  };
  // Ctrl+D: copy the selection 20 units down and right.
  const duplicate = () => {
    const it = selectedItems();
    if (it.comps.length || it.wires.length) pasteItems(it, 20, 20);
  };

  /* ---------- view ---------- */

  // Zoom and pan so the whole drawing fits on screen (max 200%).
  const fit = () => {
    const b = docBounds(doc);
    if (!b) {
      setView({ x: 60, y: 60, z: 1 });
      return;
    }
    const pad = 40;
    const w = b[2] - b[0] + pad * 2, h = b[3] - b[1] + pad * 2;
    const z = Math.min(2, Math.max(0.2, Math.min(size.w / w, size.h / h)));
    setView({ x: (size.w - (b[2] - b[0]) * z) / 2 - b[0] * z, y: (size.h - (b[3] - b[1]) * z) / 2 - b[1] * z, z });
  };
  // Zoom in/out by a factor, keeping the middle of the screen in place.
  const zoomBy = (f: number) => {
    const z = Math.min(5, Math.max(0.2, view.z * f));
    const mx = size.w / 2, my = size.h / 2;
    setView({ x: mx - (mx - view.x) * (z / view.z), y: my - (my - view.y) * (z / view.z), z });
  };

  /* ---------- files and export ---------- */

  // A safe file name from the sheet title, e.g. "My Sheet" -> "My_Sheet.png".
  const fname = (ext: string) => (title.trim() || 'schematic').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '_') + '.' + ext;

  // Save: download the drawing as a .json file.
  const saveFile = () => {
    download(fname('json'), new Blob([JSON.stringify({ app: 'schematic-toilet', version: 1, title, doc }, null, 1)], { type: 'application/json' }));
  };
  // Open: load a .json drawing (as an undoable change), then fit it on screen.
  const openFile = (f: File) => {
    f.text().then((t) => {
      try {
        const j = JSON.parse(t);
        const d = isDoc(j.doc) ? j.doc : isDoc(j) ? j : null;
        if (!d) throw new Error('bad');
        commit(d);
        if (typeof j.title === 'string') setTitle(j.title);
        setSel(NOSEL);
        setTimeout(() => fit(), 0);
      } catch {
        alert('That file does not look like a known schematic.');
      }
    });
  };
  // New: clear the sheet (asks first if it isn't empty; Undo brings it back).
  const newDoc = () => {
    if (doc.comps.length + doc.wires.length && !confirm('Start a new schematic? (You can still Undo.)')) return;
    commit(EMPTY);
    setTitle('untitled');
    setSel(NOSEL);
    setView({ x: 60, y: 60, z: 1 });
  };

  // Make a stand-alone SVG of the drawing for export: copy the drawing group, strip invisible click
  // areas and editor attributes, and crop to the drawing plus a 20-unit margin on white.
  const buildSvg = (): { svg: string; w: number; h: number } | null => {
    const g = contentRef.current;
    if (!g || !(doc.comps.length + doc.wires.length)) {
      alert('Nothing to export yet. Drag a part onto the sheet first.');
      return null;
    }
    const bb = g.getBBox();
    const pad = 20;
    const x = Math.floor(bb.x - pad), y = Math.floor(bb.y - pad);
    const w = Math.ceil(bb.width + pad * 2), h = Math.ceil(bb.height + pad * 2);
    const clone = g.cloneNode(true) as SVGGElement;
    clone.querySelectorAll('.hit').forEach((n) => n.remove());
    clone.querySelectorAll('[data-kind],[data-id]').forEach((n) => {
      n.removeAttribute('data-kind');
      n.removeAttribute('data-id');
    });
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${x} ${y} ${w} ${h}">` +
      `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="#fff"/>` +
      clone.outerHTML +
      `</svg>`;
    return { svg, w, h };
  };
  // Export SVG: download the stand-alone SVG.
  const exportSvg = () => {
    const r = buildSvg();
    if (r) download(fname('svg'), new Blob([r.svg], { type: 'image/svg+xml' }));
  };
  // Export PNG: draw the SVG onto a canvas at 3x size on white and download it.
  const exportPng = () => {
    const r = buildSvg();
    if (!r) return;
    const scale = 3;
    const img = new Image();
    const url = URL.createObjectURL(new Blob([r.svg], { type: 'image/svg+xml' }));
    img.onload = () => {
      const cv = document.createElement('canvas');
      cv.width = r.w * scale;
      cv.height = r.h * scale;
      const ctx = cv.getContext('2d')!;
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, cv.width, cv.height);
      ctx.drawImage(img, 0, 0, cv.width, cv.height);
      URL.revokeObjectURL(url);
      cv.toBlob((b) => b && download(fname('png'), b), 'image/png');
    };
    img.src = url;
  };

  /* ---------- pointer gestures on the sheet ---------- */

  // Begin moving selection s: remember where each part and wire started, and which other wires
  // have an end on a pin of a moving part (those get rubber-banded).
  const startDrag = (s: Sel, start: Pt) => {
    const d = docRef.current;
    const comps = new Map<string, Pt>();
    const pinKeys = new Set<string>();
    d.comps.forEach((c) => {
      if (s.c.includes(c.id)) {
        comps.set(c.id, { x: c.x, y: c.y });
        compPins(c).forEach((p) => pinKeys.add(keyOf(p)));
      }
    });
    const wires = new Map<string, Pt[]>();
    const attached = new Map<string, Attached>();
    d.wires.forEach((w) => {
      if (s.w.includes(w.id)) wires.set(w.id, w.pts);
      else {
        const ends: [boolean, boolean] = [pinKeys.has(keyOf(w.pts[0])), pinKeys.has(keyOf(w.pts[w.pts.length - 1]))];
        if (ends[0] || ends[1]) attached.set(w.id, { pts: w.pts, ends });
      }
    });
    modeRef.current = { k: 'drag', start, before: d, dx: 0, dy: 0, moved: false, comps, wires, attached };
  };

  /**
   * Pointer pressed on the sheet (mouse button, Pencil, or a replayed finger tap). In order:
   * middle button / space+drag pans; right button finishes a wire or cancels placing; then left
   * button: place the part on the cursor, add a wire corner, grab a handle, draw a line, place
   * text, start a wire from a pin, select/drag a part or wire, or start a selection box.
   */
  const onPointerDown = (e: Ptr) => {
    const wiring = wiringRef.current, placing = placingRef.current;
    const w = toWorld(e);
    const p = snapPt(w);
    if (e.button === 1 || (e.button === 0 && spaceRef.current)) {
      e.preventDefault();
      modeRef.current = { k: 'pan', sx: e.clientX, sy: e.clientY, px: view.x, py: view.y };
      setPanning(true);
      capture(e.pointerId);
      return;
    }
    if (e.button === 2) {
      if (wiring) finishWire(wiring.pts);
      else if (placing) setPlacing(null);
      return;
    }
    if (e.button !== 0) return;
    // Leave any text field (this also saves in-place text being edited).
    (document.activeElement as HTMLElement | null)?.blur?.();
    if (placing) {
      placeAt(placing, p, e.shiftKey);
      return;
    }
    if (wiring) {
      wireClick(p);
      return;
    }
    // What was pressed: elements are tagged with data-kind (comp, wire, pin, handle, whandle) and data-id.
    const t = (e.target as Element).closest('[data-kind]');
    const kind = t?.getAttribute('data-kind');
    const id = t?.getAttribute('data-id') || '';
    // A wire corner (v<i>) or segment (s<i>) handle: start reshaping the wire.
    if (kind === 'whandle') {
      const wr = docRef.current.wires.find((x) => x.id === id);
      if (!wr) return;
      modeRef.current = { k: 'wedit', id, h: t!.getAttribute('data-h') || '', before: docRef.current, orig: wr.pts, moved: false };
      capture(e.pointerId);
      return;
    }
    // A part handle: resize a box/image/block, or move a line end or bend.
    if (kind === 'handle') {
      let c = docRef.current.comps.find((x) => x.id === id);
      if (!c) return;
      let h = t!.getAttribute('data-h') || 'se';
      // A line's round midpoint handle: insert a new bend there and drag that bend.
      if (c.type === 'line' && h.startsWith('m')) {
        const i = Number(h.slice(1));
        const ps = linePts(c);
        const bends = [...(c.bends || [])];
        bends.splice(i, 0, { x: (ps[i].x + ps[i + 1].x) / 2, y: (ps[i].y + ps[i + 1].y) / 2 });
        c = { ...c, bends };
        h = 'b' + i;
      }
      modeRef.current = { k: 'resize', id, h, before: docRef.current, orig: c, moved: false };
      capture(e.pointerId);
      return;
    }
    // Line/arrow tool: start a zero-length line here and stretch it as the pointer moves.
    if (tool === 'line' || tool === 'arrow') {
      const c: Comp = { ...makeComp(tool), id: uid(), x: p.x, y: p.y, w: 0, h: 0 };
      const before = docRef.current;
      live({ ...before, comps: [...before.comps, c] });
      setSel({ c: [c.id], w: [] });
      modeRef.current = { k: 'drawline', id: c.id, start: p, before };
      capture(e.pointerId);
      return;
    }
    // Text tool: edit the text that was clicked, or start a new text box. Then go back to Select.
    if (tool === 'text') {
      setTool('select');
      if (kind === 'comp') {
        const ed = (e.target as Element).closest('[data-edit]')?.getAttribute('data-edit') || 'value';
        if (startEdit(id, ed)) return;
      }
      newText(p);
      return;
    }
    // Pressing a pin always starts a wire from it.
    if (kind === 'pin') {
      startWire({ x: Number(t!.getAttribute('data-x')), y: Number(t!.getAttribute('data-y')) });
      return;
    }
    if (tool === 'wire') {
      startWire(p);
      return;
    }
    // A part or wire: select it (Shift toggles it in the selection; clicking something already
    // selected keeps the whole selection) and get ready to drag.
    if (kind === 'comp' || kind === 'wire') {
      const arr = kind === 'comp' ? 'c' : 'w';
      let s: Sel;
      if (e.shiftKey) {
        s = { ...sel, [arr]: sel[arr].includes(id) ? sel[arr].filter((x) => x !== id) : [...sel[arr], id] };
      } else if (sel[arr].includes(id)) s = sel;
      else s = kind === 'comp' ? { c: [id], w: [] } : { c: [], w: [id] };
      setSel(s);
      startDrag(s, w);
      capture(e.pointerId);
      return;
    }
    // Empty space: clear the selection and start a selection box.
    if (!e.shiftKey) setSel(NOSEL);
    modeRef.current = { k: 'box', a: w };
    setBox({ a: w, b: w });
    capture(e.pointerId);
  };

  // Pointer moved: update the cursor, then continue whatever gesture is in progress.
  const onPointerMove = (e: Ptr) => {
    const wiring = wiringRef.current, placing = placingRef.current;
    const w = toWorld(e);
    const p = snapPt(w);
    if (!eq(p, cursor)) setCursor(p);
    const m = modeRef.current;
    if (m.k === 'pan') {
      setView({ ...view, x: m.px + e.clientX - m.sx, y: m.py + e.clientY - m.sy });
      return;
    }
    if (m.k === 'box') {
      setBox({ a: m.a, b: w });
      return;
    }
    if (m.k === 'wedit') {
      const i = Number(m.h.slice(1));
      // Rebuild from the original points each time, so the result depends only on where the pointer is now.
      const pts = m.h[0] === 'v' ? moveWireVertex(m.orig, i, p) : moveWireSegment(m.orig, i, p);
      m.moved = true;
      const d = docRef.current;
      live({ ...d, wires: d.wires.map((w) => (w.id === m.id ? { ...w, pts } : w)) });
      return;
    }
    if (m.k === 'drawline') {
      let dx = p.x - m.start.x, dy = p.y - m.start.y;
      if (e.shiftKey) [dx, dy] = constrain(dx, dy);
      const d = docRef.current;
      live({ ...d, comps: d.comps.map((c) => (c.id === m.id ? { ...c, w: dx, h: dy } : c)) });
      return;
    }
    if (m.k === 'resize') {
      const o = m.orig;
      let next: Comp;
      // Line: move one point (start, bend or end); the line is stored relative to its start.
      if (o.type === 'line') {
        const ps = linePts(o).map((q) => ({ x: o.x + q.x, y: o.y + q.y }));
        const n = ps.length;
        const idx = m.h === 'p1' ? 0 : m.h === 'p2' ? n - 1 : Number(m.h.slice(1)) + 1;
        let q = { ...p };
        if (e.shiftKey) {
          const nb = ps[idx === 0 ? 1 : idx - 1];
          const [dx, dy] = constrain(q.x - nb.x, q.y - nb.y);
          q = { x: nb.x + dx, y: nb.y + dy };
        }
        ps[idx] = q;
        const s0 = ps[0], end = ps[n - 1];
        next = {
          ...o, x: s0.x, y: s0.y, w: end.x - s0.x, h: end.y - s0.y,
          bends: ps.slice(1, -1).map((b) => ({ x: b.x - s0.x, y: b.y - s0.y })),
        };
      // Image: the opposite corner stays put; proportions are kept unless Shift is held.
      } else if (o.type === 'image') {
        const ox = m.h.includes('w') ? o.x + (o.w || 0) : o.x;
        const oy = m.h.includes('n') ? o.y + (o.h || 0) : o.y;
        let nw = Math.max(10, Math.abs(w.x - ox)), nh = Math.max(10, Math.abs(w.y - oy));
        if (!e.shiftKey) {
          const k = Math.max(nw / (o.w || 1), nh / (o.h || 1));
          nw = Math.round((o.w || 1) * k);
          nh = Math.round((o.h || 1) * k);
        }
        nw = Math.round(nw);
        nh = Math.round(nh);
        next = { ...o, x: m.h.includes('w') ? ox - nw : ox, y: m.h.includes('n') ? oy - nh : oy, w: nw, h: nh };
      // Rectangle: move the dragged corner (on the grid); it can flip past the opposite corner.
      } else if (o.type === 'rect') {
        let x1 = o.x, y1 = o.y, x2 = o.x + (o.w || 0), y2 = o.y + (o.h || 0);
        if (m.h.includes('w')) x1 = p.x;
        if (m.h.includes('e')) x2 = p.x;
        if (m.h.includes('n')) y1 = p.y;
        if (m.h.includes('s')) y2 = p.y;
        const nx = Math.min(x1, x2), ny = Math.min(y1, y2);
        next = { ...o, x: nx, y: ny, w: Math.max(10, Math.abs(x2 - x1)), h: Math.max(10, Math.abs(y2 - y1)) };
      } else {
        // Block: set a minimum width/height in 20-unit steps (bottom-right handle only).
        const r20 = (v: number) => Math.max(20, Math.round(v / 20) * 20);
        next = { ...o, w: r20(w.x - o.x), h: r20(w.y - o.y) };
      }
      m.moved = true;
      const d = docRef.current;
      live({ ...d, comps: d.comps.map((c) => (c.id === o.id ? next : c)) });
      return;
    }
    // Moving the selection by whole grid steps; attached wires stretch along.
    if (m.k === 'drag') {
      const dx = snap(w.x - m.start.x), dy = snap(w.y - m.start.y);
      if (dx === m.dx && dy === m.dy) return;  // Nothing changed since the last move.
      m.dx = dx;
      m.dy = dy;
      m.moved = true;
      const d = docRef.current;
      live({
        comps: d.comps.map((c) => {
          const o = m.comps.get(c.id);
          return o ? { ...c, x: o.x + dx, y: o.y + dy } : c;
        }),
        wires: d.wires.map((wr) => {
          const o = m.wires.get(wr.id);
          if (o) return { ...wr, pts: o.map((q) => ({ x: q.x + dx, y: q.y + dy })) };
          const at = m.attached.get(wr.id);
          if (at) return { ...wr, pts: rubber(at.pts, at.ends, dx, dy) };
          return wr;
        }),
      });
      return;
    }
    if (wiring) {
      // Drawing a wire: choose which way the next bend goes from the first direction the pointer moves,
      // and reset that choice if the pointer comes back to the last corner.
      const L = wiring.pts[wiring.pts.length - 1];
      if (eq(L, p)) {
        if (wiring.posture) setWiring({ ...wiring, posture: null });
      } else if (!wiring.posture) {
        setWiring({ ...wiring, posture: Math.abs(p.x - L.x) >= Math.abs(p.y - L.y) ? 'h' : 'v' });
      }
    }
  };

  // Pointer released: finish the gesture in progress.
  const onPointerUp = (e: Ptr) => {
    const m = modeRef.current;
    modeRef.current = { k: 'none' };
    try {
      if (svgRef.current?.hasPointerCapture(e.pointerId)) svgRef.current.releasePointerCapture(e.pointerId);
    } catch {}
    if (m.k === 'pan') setPanning(false);
    if (m.k === 'box') {
      const b = toWorld(e);
      setBox(null);
      if (Math.hypot(b.x - m.a.x, b.y - m.a.y) < 3) return;  // Just a click on empty space (selection already cleared).
      const r = normBox(m.a, b);
      // Like KiCad: dragging left-to-right selects what is fully inside the box,
      // right-to-left selects anything the box touches.
      const crossing = b.x < m.a.x;
      const test = (x: Box) => (crossing ? boxHits(r, x) : boxContains(r, x));
      const c = doc.comps.filter((c) => test(compBox(c))).map((c) => c.id);
      const wsel = doc.wires
        .filter((w) => {
          const segs = w.pts.slice(1).map((q, i) => segBox(w.pts[i], q));
          return crossing ? segs.some((s) => boxHits(r, s)) : segs.every((s) => boxContains(r, s));
        })
        .map((w) => w.id);
      setSel((s) =>
        e.shiftKey ? { c: [...new Set([...s.c, ...c])], w: [...new Set([...s.w, ...wsel])] } : { c, w: wsel }
      );
    }
    if (m.k === 'resize' && m.moved) pushBefore(m.before);
    // Wire reshaped: tidy away points that ended up in a straight line.
    if (m.k === 'wedit' && m.moved) {
      const d = docRef.current;
      live({ ...d, wires: d.wires.map((w) => (w.id === m.id ? { ...w, pts: simplify(w.pts) } : w)).filter((w) => w.pts.length >= 2) });
      pushBefore(m.before);
    }
    // New line finished: drop it if it has no length, otherwise keep it. Back to Select.
    if (m.k === 'drawline') {
      const c = docRef.current.comps.find((x) => x.id === m.id);
      if (!c || (!c.w && !c.h)) {
        live(m.before);
        setSel(NOSEL);
      } else pushBefore(m.before);
      setTool('select');
    }
    // Move finished: tidy the stretched wires and record one undo step.
    if (m.k === 'drag' && m.moved) {
      const d = docRef.current;
      live({ ...d, wires: d.wires.map((w) => ({ ...w, pts: simplify(w.pts) })).filter((w) => w.pts.length >= 2) });
      pushBefore(m.before);
    }
  };

  /* ---------- input router: mouse, Apple Pencil, fingers ---------- */

  // Screen position relative to the sheet's top-left corner.
  const relPt = (x: number, y: number): Pt => {
    const r = svgRef.current!.getBoundingClientRect();
    return { x: x - r.left, y: y - r.top };
  };
  // Detects a Pencil/finger double-tap (two taps within 350 ms and 16 px). Safari doesn't give a
  // reliable dblclick for these, so the editor counts taps itself.
  const isDoubleTap = (e: Ptr) => {
    const now = performance.now(), lt = lastTap.current;
    if (lt && now - lt.t < 350 && Math.hypot(e.clientX - lt.x, e.clientY - lt.y) < 16) {
      lastTap.current = null;
      lastCustomDbl.current = now;
      return true;
    }
    lastTap.current = { t: now, x: e.clientX, y: e.clientY };
    return false;
  };
  /**
   * First stop for every pointer press on the sheet.
   *   - Fingers navigate: one finger pans (or taps), two fingers pinch-zoom.
   *   - The Apple Pencil works like a mouse, plus double-tap to edit text / finish a wire.
   *   - The mouse goes straight to onPointerDown.
   */
  const handleDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.pointerType === 'touch') {
      e.preventDefault();
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      capture(e.pointerId);
      if (touches.current.size === 1) {
        const down: Ptr = {
          clientX: e.clientX, clientY: e.clientY, target: e.target, button: 0, shiftKey: e.shiftKey,
          pointerId: e.pointerId, pointerType: 'touch', preventDefault: () => {},
        };
        touchMode.current = { k: 'one', sx: e.clientX, sy: e.clientY, v: viewRef.current, moved: false, down };
      } else if (touches.current.size === 2) {
        const [a, b] = [...touches.current.values()];
        touchMode.current = {
          k: 'pinch', d0: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)),
          m0: relPt((a.x + b.x) / 2, (a.y + b.y) / 2), v: viewRef.current,
        };
      }
      return;
    }
    if (e.pointerType === 'pen') {
      e.preventDefault();
      if (isDoubleTap(e)) {
        onDoubleClick(e);
        return;
      }
    }
    onPointerDown(e);
  };
  // Fingers: pan once a finger has moved more than 8 px, or pinch-zoom around the point between two
  // fingers. Pencil and mouse go to onPointerMove.
  const handleMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.pointerType === 'touch') {
      if (!touches.current.has(e.pointerId)) return;
      touches.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const tm = touchMode.current;
      if (tm?.k === 'one') {
        const dx = e.clientX - tm.sx, dy = e.clientY - tm.sy;
        if (!tm.moved && Math.hypot(dx, dy) > 8) tm.moved = true;
        if (tm.moved) setView({ ...tm.v, x: tm.v.x + dx, y: tm.v.y + dy });
      } else if (tm?.k === 'pinch' && touches.current.size >= 2) {
        const [a, b] = [...touches.current.values()];
        const m = relPt((a.x + b.x) / 2, (a.y + b.y) / 2);
        const z = clampZ((tm.v.z * Math.hypot(b.x - a.x, b.y - a.y)) / tm.d0);
        // Keep the sheet point that started between the fingers under them while zooming.
        const wx = (tm.m0.x - tm.v.x) / tm.v.z, wy = (tm.m0.y - tm.v.y) / tm.v.z;
        setView({ x: m.x - wx * z, y: m.y - wy * z, z });
      }
      return;
    }
    onPointerMove(e);
  };
  // Fingers: a finger lifted without moving was a tap, so it is replayed as a click (or a double-click).
  // After a pinch, the remaining finger carries on panning. Pencil and mouse go to onPointerUp.
  const handleUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.pointerType === 'touch') {
      touches.current.delete(e.pointerId);
      const tm = touchMode.current;
      if (tm?.k === 'one' && !tm.moved && !touches.current.size && e.type === 'pointerup') {
        if (isDoubleTap(tm.down)) onDoubleClick(tm.down);
        else {
          onPointerDown(tm.down);
          onPointerUp(tm.down);
        }
      }
      if (touches.current.size === 1 && tm?.k === 'pinch') {
        const [rest] = [...touches.current.values()];
        const down: Ptr = {
          clientX: rest.x, clientY: rest.y, target: null, button: 0, shiftKey: false,
          pointerId: -1, pointerType: 'touch', preventDefault: () => {},
        };
        touchMode.current = { k: 'one', sx: rest.x, sy: rest.y, v: viewRef.current, moved: true, down };
      } else if (!touches.current.size) touchMode.current = null;
      return;
    }
    onPointerUp(e);
  };

  /* ---------- dragging parts out of the palette with the Pencil / a finger ---------- */

  // Is a screen position over the sheet?
  const overSheet = (x: number, y: number) => {
    const r = svgRef.current?.getBoundingClientRect();
    return !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  };
  // A Pencil/finger drag from the palette becomes a real drag once it moves 10 px mostly sideways
  // (up/down movement is left to the browser so the palette can scroll). While over the sheet, a
  // faint preview of the part follows the pointer.
  const palMove = (e: PointerEvent) => {
    const d = palDrag.current;
    if (!d || e.pointerId !== d.id) return;
    if (!d.active) {
      const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
      if (Math.abs(dx) < 10 || Math.abs(dx) < Math.abs(dy)) return;
      d.active = true;
    }
    if (overSheet(e.clientX, e.clientY)) {
      setCursor(snapPt(toWorld(e)));
      if (!dragTpl || dragTpl.type !== makeComp(d.type).type) setDragTpl(makeComp(d.type));
    } else if (dragTpl) setDragTpl(null);
  };
  // Dropping on the sheet places the part (or opens the image picker there).
  const palUp = (e: PointerEvent) => {
    const d = palDrag.current;
    if (!d || e.pointerId !== d.id) return;
    palDrag.current = null;
    setDragTpl(null);
    if (!d.active || e.type !== 'pointerup') return;
    lastPalDrop.current = performance.now();
    if (!overSheet(e.clientX, e.clientY)) return;
    const p = snapPt(toWorld(e));
    if (d.type === 'image') pickImage(p);
    else placeAt(makeComp(d.type), p, false);
  };
  // These listen on the whole window, because the Pencil/finger stays "attached" to the palette item
  // where the drag began.
  const palRef = useRef({ palMove, palUp });
  palRef.current = { palMove, palUp };
  useEffect(() => {
    const mv = (e: PointerEvent) => palRef.current.palMove(e);
    const up = (e: PointerEvent) => palRef.current.palUp(e);
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    return () => {
      window.removeEventListener('pointermove', mv);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
  }, []);

  /* ---------- on-screen buttons (an iPad has no keyboard) ---------- */

  // "Undo corner": remove the last fixed point of the wire being drawn (same as Backspace).
  const undoCorner = () => {
    const w = wiringRef.current;
    if (!w) return;
    if (w.pts.length > 1) setWiring({ pts: w.pts.slice(0, -1), posture: null });
    else setWiring(null);
  };
  // "Flip bend": switch whether the next wire bend goes horizontal or vertical first (same as /).
  const flipBend = () => {
    const w = wiringRef.current;
    if (!w) return;
    const L = w.pts[w.pts.length - 1];
    const cur = w.posture ?? (Math.abs(cursor.x - L.x) >= Math.abs(cursor.y - L.y) ? 'h' : 'v');
    setWiring({ ...w, posture: cur === 'h' ? 'v' : 'h' });
  };

  /**
   * Double-click (or double-tap): finish the wire being drawn, remove a line bend, or edit text in
   * place. Double-clicking inside a hollow rectangle edits its label.
   */
  const onDoubleClick = (e: { clientX: number; clientY: number; target: EventTarget | null }) => {
    const wiring = wiringRef.current;
    if (wiring) {
      finishWire(wiring.pts);
      return;
    }
    // Find what is under the pointer by position (pointer capture can make the event target the whole <svg>).
    const t = document.elementFromPoint(e.clientX, e.clientY) || (e.target as Element);
    // Double-clicking a line bend removes it.
    const hd = t.closest('[data-kind="handle"]');
    if (hd && /^b\d+$/.test(hd.getAttribute('data-h') || '')) {
      const id = hd.getAttribute('data-id');
      const i = Number(hd.getAttribute('data-h')!.slice(1));
      const d = docRef.current;
      commit({ ...d, comps: d.comps.map((c) => (c.id === id ? { ...c, bends: (c.bends || []).filter((_, k) => k !== i) } : c)) });
      return;
    }
    const g = t.closest('[data-kind="comp"]');
    let id = g?.getAttribute('data-id');
    if (!id) {
      const w = toWorld(e);
      const r = [...docRef.current.comps]
        .reverse()
        .find((c) => c.type === 'rect' && w.x >= c.x && w.y >= c.y && w.x <= c.x + (c.w || 0) && w.y <= c.y + (c.h || 0));
      if (r) startEdit(r.id, 'value');
      return;
    }
    startEdit(id, t.closest('[data-edit]')?.getAttribute('data-edit') || 'value');
  };

  /* ---------- mouse drag-and-drop (palette items and image files) ---------- */

  // Something is dragged over the sheet: image files are accepted; palette parts show a preview.
  const onDragOver = (e: React.DragEvent) => {
    if (!dragType.current && e.dataTransfer.types.includes('Files')) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
      return;
    }
    if (!dragType.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const p = snapPt(toWorld(e));
    if (!eq(p, cursor)) setCursor(p);
    if (!dragTpl) setDragTpl(makeComp(dragType.current));
  };
  // Dropped: an image file is inserted there; a palette part is placed there.
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const file = [...e.dataTransfer.files].find((f) => f.type.startsWith('image/'));
    if (file && !dragType.current) {
      insertImage(file, snapPt(toWorld(e)));
      return;
    }
    const type = dragType.current || e.dataTransfer.getData('text/plain');
    dragType.current = null;
    setDragTpl(null);
    if (type === 'image') {
      pickImage(snapPt(toWorld(e)));
      return;
    }
    if (!type || !(SYMS[type] || BLOCKS[type] || ['rect', 'line', 'arrow'].includes(type))) return;
    placeAt(makeComp(type), snapPt(toWorld(e)), false);
  };

  /* ---------- keyboard ---------- */

  // Keyboard shortcuts (listed in the "?" bubble). Ignored while typing in a text field.
  const onKey = (e: KeyboardEvent) => {
    const wiring = wiringRef.current, placing = placingRef.current;
    if (typingIn(e.target as Element)) return;
    const k = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    // Hold space and drag to pan.
    if (k === ' ') {
      spaceRef.current = true;
      e.preventDefault();
      return;
    }
    // Ctrl (Cmd on Mac) shortcuts: undo/redo, select all, copy/cut, duplicate, save. Paste is handled by onPaste.
    if (mod) {
      if (k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); }
      else if (k === 'y') { e.preventDefault(); redo(); }
      else if (k === 'a') { e.preventDefault(); setSel({ c: doc.comps.map((c) => c.id), w: doc.wires.map((w) => w.id) }); }
      else if (k === 'c') copy();
      else if (k === 'x') { copy(); deleteSel(); }
      else if (k === 'd') { e.preventDefault(); duplicate(); }
      else if (k === 's') { e.preventDefault(); saveFile(); }
      return;
    }
    switch (k) {
      // Esc: finish the wire, cancel placing, or go back to Select and clear the selection.
      case 'escape':
        if (wiring) finishWire(wiring.pts);
        else if (placing) setPlacing(null);
        else { setTool('select'); setSel(NOSEL); }
        break;
      // S: back to the Select tool, keeping the selection (a wire in progress keeps what was drawn).
      case 's':
        if (wiring) finishWire(wiring.pts);
        setPlacing(null);
        setTool('select');
        break;
      // W: wire tool.
      case 'w':
        setPlacing(null);
        setTool('wire');
        break;
      // L / A: line / arrow tool.
      case 'l':
      case 'a':
        setPlacing(null);
        setWiring(null);
        setTool(k === 'l' ? 'line' : 'arrow');
        break;
      // I: insert an image at the cursor.
      case 'i':
        pickImage(cursor);
        break;
      // T: text tool.
      case 't':
        setPlacing(null);
        setWiring(null);
        setTool('text');
        break;
      // Enter: edit the selected part's text in place.
      case 'enter':
        if (sel.c.length === 1) {
          e.preventDefault();
          startEdit(sel.c[0], 'value');
        }
        break;
      // R: rotate the part being placed, or the selection.
      case 'r':
        if (placing) { if (isRotatable(placing)) setPlacing({ ...placing, rot: (placing.rot + 90) % 360 }); }
        else rotateSel();
        break;
      // Delete / Backspace: remove the last wire corner while wiring, otherwise delete the selection.
      case 'delete':
      case 'backspace':
        e.preventDefault();
        if (wiring) {
          if (wiring.pts.length > 1) setWiring({ pts: wiring.pts.slice(0, -1), posture: null });
          else setWiring(null);
        } else deleteSel();
        break;
      // /: flip which way the next wire bend goes.
      case '/':
        if (wiring) {
          const L = wiring.pts[wiring.pts.length - 1];
          const cur = wiring.posture ?? (Math.abs(cursor.x - L.x) >= Math.abs(cursor.y - L.y) ? 'h' : 'v');
          setWiring({ ...wiring, posture: cur === 'h' ? 'v' : 'h' });
        }
        break;
      // F: fit the drawing on screen.
      case 'f':
        fit();
        break;
      // + / -: zoom in and out.
      case '=':
      case '+':
        zoomBy(1.25);
        break;
      case '-':
        zoomBy(0.8);
        break;
    }
  };
  // The window listener always calls the newest version of the handler.
  const keyRef = useRef(onKey);
  keyRef.current = onKey;
  // Ctrl+V: paste an image from the clipboard if there is one, otherwise the copied parts.
  const onPaste = (e: ClipboardEvent) => {
    if (typingIn(document.activeElement)) return;
    const file = [...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'));
    e.preventDefault();
    if (file) insertImage(file, cursor);
    else paste();
  };
  const pasteRef = useRef(onPaste);
  pasteRef.current = onPaste;
  useEffect(() => {
    // Listen for paste on the whole window.
    const h = (e: ClipboardEvent) => pasteRef.current(e);
    window.addEventListener('paste', h);
    return () => window.removeEventListener('paste', h);
  }, []);
  useEffect(() => {
    // Listen for shortcuts on the whole window; letting go of space ends space-panning.
    const d = (e: KeyboardEvent) => keyRef.current(e);
    const u = (e: KeyboardEvent) => {
      if (e.key === ' ') spaceRef.current = false;
    };
    window.addEventListener('keydown', d);
    window.addEventListener('keyup', u);
    return () => {
      window.removeEventListener('keydown', d);
      window.removeEventListener('keyup', u);
    };
  }, []);

  /* ---------- values used for drawing ---------- */

  // Render with the state copies (handlers use the ref copies).
  const wiring = wiringS, placing = placingS;
  // The part of the sheet visible on screen, in sheet units (the grid only covers this).
  const vx = -view.x / view.z, vy = -view.y / view.z, vw = size.w / view.z, vh = size.h / view.z;
  const gridStep = view.z < 0.45 ? 50 : view.z < 0.9 ? 20 : 10;  // Show fewer grid dots when zoomed out.
  // Faint preview of a part being placed or dragged in.
  const ghostTpl = placing || dragTpl;
  const ghost = ghostTpl ? positioned(ghostTpl, cursor) : null;
  // The wire being drawn, including the preview bend to the cursor.
  const wirePreview = wiring
    ? [...wiring.pts, ...previewPts(wiring.pts[wiring.pts.length - 1], cursor, wiring.posture)]
    : null;
  const selComps = doc.comps.filter((c) => sel.c.includes(c.id));
  const selWires = doc.wires.filter((w) => sel.w.includes(w.id));
  // Mouse cursor for the current tool.
  const svgCursor = panning ? 'grabbing' : tool === 'text' ? 'text' : tool === 'line' || tool === 'arrow' ? 'crosshair' : placing || wiring || tool === 'wire' ? 'crosshair' : 'default';
  const editing = editingS;
  // The part being edited in place and where its text sits.
  const edComp = editing ? editing.pending ?? doc.comps.find((c) => c.id === editing.id) : undefined;
  const spot = editing && edComp ? editSpot(edComp, editing.field) : null;
  // Handles: only shown when exactly one part is selected (and not while editing text).
  const handleComp = sel.c.length === 1 && !sel.w.length && !editing ? doc.comps.find((c) => c.id === sel.c[0]) : undefined;
  const handles: { h: string; x: number; y: number }[] = [];
  const hs = coarse ? 7 : 4;  // Handle half-size in screen px, bigger on touch screens.
  const pinR = coarse ? Math.max(6, 8 / view.z) : 4;  // Half-size of the invisible click target on each pin.
  // The wire to show corner/segment handles for (exactly one wire selected).
  const editWire = sel.w.length === 1 && !sel.c.length && !editing && !wiring ? doc.wires.find((w) => w.id === sel.w[0]) : undefined;
  const mids: { h: string; x: number; y: number }[] = [];  // Round midpoint handles on line segments (drag one to add a bend).
  // Which handles to show: lines get a square on every point (p1 = start, b<i> = bends, p2 = end)
  // plus midpoints on segments long enough to grab; rectangles and images get four corners; blocks
  // get a bottom-right resize corner.
  if (handleComp?.type === 'line') {
    const ps = linePts(handleComp).map((q) => ({ x: handleComp.x + q.x, y: handleComp.y + q.y }));
    ps.forEach((q, i) => handles.push({ h: i === 0 ? 'p1' : i === ps.length - 1 ? 'p2' : 'b' + (i - 1), x: q.x, y: q.y }));
    for (let i = 0; i < ps.length - 1; i++) {
      if (Math.hypot(ps[i + 1].x - ps[i].x, ps[i + 1].y - ps[i].y) * view.z > 30)
        mids.push({ h: 'm' + i, x: (ps[i].x + ps[i + 1].x) / 2, y: (ps[i].y + ps[i + 1].y) / 2 });
    }
  } else if (handleComp?.type === 'rect' || handleComp?.type === 'image') {
    const { x, y } = handleComp, w = handleComp.w || 0, h = handleComp.h || 0;
    handles.push({ h: 'nw', x, y }, { h: 'ne', x: x + w, y }, { h: 'sw', x, y: y + h }, { h: 'se', x: x + w, y: y + h });
  } else if (handleComp?.type === 'block') {
    const lo = blockLayout(handleComp);
    handles.push({ h: 'se', x: handleComp.x + lo.w, y: handleComp.y + lo.h });
  }

  return (
    <div className="app">
      {/* Title bar: app name and the editable sheet name. */}
      <div className="masthead">
        <span className="logo">Schematic&nbsp;Toilet</span>
        <span className="doctitle">
          sheet:{' '}
          <input value={title} onChange={(e) => setTitle(e.target.value)} size={18} aria-label="Sheet title" />
        </span>
      </div>

      {/* Toolbar: file actions | export | tools | edit actions | undo/redo | zoom. */}
      <div className="toolbar">
        <button onClick={newDoc}>New</button>
        <button onClick={() => fileRef.current?.click()}>Open...</button>
        <button onClick={saveFile} title="Ctrl+S">Save</button>
        <span className="sep">|</span>
        <button onClick={exportSvg}>Export SVG</button>
        <button onClick={exportPng}>Export PNG</button>
        <span className="sep">|</span>
        <button className={tool === 'select' && !wiring && !editing ? 'on' : ''} onClick={() => { setTool('select'); setWiring(null); setPlacing(null); }} title="S">
          Select
        </button>
        <button className={tool === 'wire' || wiring ? 'on' : ''} onClick={() => { setTool('wire'); setPlacing(null); }} title="W">
          Wire
        </button>
        <button className={tool === 'text' ? 'on' : ''} onClick={() => { setTool('text'); setWiring(null); setPlacing(null); }} title="T">
          Text
        </button>
        <button className={tool === 'line' ? 'on' : ''} onClick={() => { setTool('line'); setWiring(null); setPlacing(null); }} title="L">
          Line
        </button>
        <button className={tool === 'arrow' ? 'on' : ''} onClick={() => { setTool('arrow'); setWiring(null); setPlacing(null); }} title="A">
          Arrow
        </button>
        <button onClick={() => pickImage()} title="I, or paste / drop an image">
          Image...
        </button>
        <span className="sep">|</span>
        <button onClick={rotateSel} title="R">Rotate</button>
        <button onClick={duplicate} title="Ctrl+D">Duplicate</button>
        <button onClick={deleteSel} title="Del">Delete</button>
        <span className="sep">|</span>
        <button onClick={undo} disabled={!past.current.length} title="Ctrl+Z">Undo</button>
        <button onClick={redo} disabled={!future.current.length} title="Ctrl+Y">Redo</button>
        <span className="sep">|</span>
        <button onClick={() => zoomBy(0.8)}>&minus;</button>
        <button onClick={() => zoomBy(1.25)}>+</button>
        <button onClick={fit} title="F">Fit</button>
        <input
          ref={imgRef}
          type="file"
          accept="image/*"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) insertImage(f, imgAt.current);
            e.target.value = '';
          }}
        />
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) openFile(f);
            e.target.value = '';
          }}
        />
      </div>

      {/* Main area: palette on the left, sheet filling the rest. */}
      <div className="main">
        <Palette
          onPick={(type) => {
            if (performance.now() - lastPalDrop.current < 500) return;
            setWiring(null);
            if (type === 'text' || type === 'line' || type === 'arrow') {
              setPlacing(null);
              setTool(type);
              return;
            }
            if (type === 'image') {
              setPlacing(null);
              pickImage();
              return;
            }
            setTool('select');
            setPlacing(makeComp(type));
          }}
          onDragType={(type) => {
            dragType.current = type;
            if (!type) setDragTpl(null);
          }}
          onPointerDrag={(type, e) => {
            palDrag.current = { type, id: e.pointerId, sx: e.clientX, sy: e.clientY, active: false };
          }}
        />

        {/* The sheet. Everything drawn here is SVG; the editor box, buttons and properties float on top. */}
        <div className="sheet">
          <svg
            ref={svgRef}
            className="canvas"
            style={{ cursor: svgCursor }}
            onPointerDown={handleDown}
            onPointerMove={handleMove}
            onPointerUp={handleUp}
            onPointerCancel={handleUp}
            onPointerLeave={(e) => e.pointerType === 'mouse' && dragTpl && setDragTpl(null)}
            onMouseDown={(e) => {
              if (editingRef.current) e.preventDefault();
            }}
            onDoubleClick={(e) => {
              if (performance.now() - lastCustomDbl.current < 600) return;
              onDoubleClick(e);
            }}
            onContextMenu={(e) => e.preventDefault()}
            onDragOver={onDragOver}
            onDragLeave={() => setDragTpl(null)}
            onDrop={onDrop}
          >
            {/* Dot grid pattern. Dots are drawn at a fixed screen size whatever the zoom. */}
            <defs>
              <pattern id="grid" width={gridStep} height={gridStep} patternUnits="userSpaceOnUse">
                <rect x={0} y={0} width={1.2 / view.z} height={1.2 / view.z} fill="#000" fillOpacity={0.35} />
              </pattern>
            </defs>
            {/* Everything inside here is in sheet coordinates; this transform does the pan and zoom. */}
            <g transform={`translate(${view.x} ${view.y}) scale(${view.z})`}>
              <rect x={vx} y={vy} width={vw} height={vh} fill="url(#grid)" />

              {/* The drawing itself (this group is what gets exported): parts, then wires, then junction dots. */}
              <g ref={contentRef}>
                {doc.comps.map((c) => (
                  <CompView key={c.id} c={c} />
                ))}
                {/* Each wire has a wide invisible copy underneath so it is easy to click. */}
                {doc.wires.map((w) => {
                  const pts = w.pts.map((p) => `${p.x},${p.y}`).join(' ');
                  return (
                    <g key={w.id} data-kind="wire" data-id={w.id}>
                      <polyline className="hit" points={pts} fill="none" stroke="#000" strokeOpacity={0} strokeWidth={9} />
                      <polyline points={pts} fill="none" stroke={w.color || '#000'} strokeWidth={1.5} strokeLinejoin="miter" strokeLinecap="square" />
                    </g>
                  );
                })}
                {dots.map((p) => (
                  <circle key={keyOf(p)} cx={p.x} cy={p.y} r={3} fill={doc.wires.find((w) => w.color && onPolyline(p, w.pts))?.color || '#000'} />
                ))}
              </g>

              {/* Editor-only overlays, never exported. */}
              <g className="ui">
                {/* Dashed box around each selected part (lines show handles instead). */}
                {selComps.filter((c) => c.type !== 'line' || sel.c.length > 1).map((c) => {
                  const b = compBox(c);
                  return (
                    <rect key={c.id} x={b[0] - 5} y={b[1] - 5} width={b[2] - b[0] + 10} height={b[3] - b[1] + 10}
                      fill="none" stroke="#000" strokeWidth={1 / view.z} strokeDasharray={`${4 / view.z} ${3 / view.z}`} pointerEvents="none" />
                  );
                })}
                {/* Selected wires are drawn thicker. */}
                {selWires.map((w) => (
                  <polyline key={w.id} points={w.pts.map((p) => `${p.x},${p.y}`).join(' ')} fill="none" stroke="#000"
                    strokeWidth={4} strokeLinejoin="miter" pointerEvents="none" />
                ))}
                {!placing &&
                  allPins.map((p, i) => (
                    <rect key={i} className="pinhit" data-kind="pin" data-x={p.x} data-y={p.y}
                      x={p.x - pinR} y={p.y - pinR} width={pinR * 2} height={pinR * 2} />
                  ))}
                {/* Dashed preview of the wire being drawn. */}
                {wirePreview && (
                  <polyline points={wirePreview.map((p) => `${p.x},${p.y}`).join(' ')} fill="none" stroke="#000"
                    strokeWidth={1.5} strokeDasharray="5 3" pointerEvents="none" />
                )}
                {/* Small crosshair at the grid point under the cursor while wiring. */}
                {(wiring || tool === 'wire') && !placing && (
                  <g pointerEvents="none">
                    <line x1={cursor.x - 6} y1={cursor.y} x2={cursor.x + 6} y2={cursor.y} stroke="#000" strokeWidth={1 / view.z} />
                    <line x1={cursor.x} y1={cursor.y - 6} x2={cursor.x} y2={cursor.y + 6} stroke="#000" strokeWidth={1 / view.z} />
                  </g>
                )}
                {/* Faint preview of a part being placed. */}
                {ghost && (
                  <g opacity={0.45} pointerEvents="none">
                    <CompView c={ghost} />
                  </g>
                )}
                {/* Line midpoint handles (drag to add a bend). */}
                {mids.map((hd) => (
                  <circle key={hd.h} className="handle" data-kind="handle" data-id={handleComp!.id} data-h={hd.h}
                    cx={hd.x} cy={hd.y} r={(hs - 0.5) / view.z} fill="#fff" stroke="#000" strokeWidth={1 / view.z}
                    style={{ cursor: 'move' }}><title>Drag to add a bend</title></circle>
                ))}
                {/* Wire corner/end handles. */}
                {editWire && editWire.pts.map((q, i) => (
                  <rect key={'v' + i} data-kind="whandle" data-id={editWire.id} data-h={'v' + i}
                    x={q.x - hs / view.z} y={q.y - hs / view.z} width={(hs * 2) / view.z} height={(hs * 2) / view.z}
                    fill="#fff" stroke="#000" strokeWidth={1 / view.z} style={{ cursor: 'move' }} />
                ))}
                {/* Wire segment handles, on straight segments long enough to grab. */}
                {editWire && editWire.pts.slice(0, -1).map((a, i) => {
                  const b = editWire.pts[i + 1];
                  if ((a.x !== b.x && a.y !== b.y) || Math.hypot(b.x - a.x, b.y - a.y) * view.z < 30) return null;
                  return (
                    <circle key={'s' + i} data-kind="whandle" data-id={editWire.id} data-h={'s' + i}
                      cx={(a.x + b.x) / 2} cy={(a.y + b.y) / 2} r={(hs - 0.5) / view.z} fill="#fff" stroke="#000" strokeWidth={1 / view.z}
                      style={{ cursor: a.y === b.y ? 'ns-resize' : 'ew-resize' }}><title>Drag to move this segment</title></circle>
                  );
                })}
                {/* Part handles (resize corners, line points). Drawn last so they sit on top. */}
                {handles.map((hd) => (
                  <rect key={hd.h} className="handle" data-kind="handle" data-id={handleComp!.id} data-h={hd.h}
                    x={hd.x - hs / view.z} y={hd.y - hs / view.z} width={(hs * 2) / view.z} height={(hs * 2) / view.z}
                    fill="#fff" stroke="#000" strokeWidth={1 / view.z} style={{ cursor: hd.h.startsWith('p') ? 'move' : hd.h === 'nw' || hd.h === 'se' ? 'nwse-resize' : 'nesw-resize' }} />
                ))}
                {/* Selection box: solid = select what is inside, dashed (right-to-left) = select what it touches. */}
                {box && (
                  <rect
                    x={Math.min(box.a.x, box.b.x)} y={Math.min(box.a.y, box.b.y)}
                    width={Math.abs(box.b.x - box.a.x)} height={Math.abs(box.b.y - box.a.y)}
                    fill="none" stroke="#000" strokeWidth={1 / view.z}
                    strokeDasharray={box.b.x < box.a.x ? `${5 / view.z} ${3 / view.z}` : undefined}
                    pointerEvents="none"
                  />
                )}
              </g>
            </g>
          </svg>
          {/* Warning shown when the drawing is too big for autosave. */}
          {saveFull && <div className="sheetnote">Autosave full (images too big). Use Save.</div>}
          {/* "?" shortcut bubble (bottom right) and the floating properties box (top right). */}
          <KeysBubble />
          <Props
            key={histVer}
            doc={doc}
            sel={sel}
            onChange={(id, patch, key) => {
              const d = docRef.current;
              commit({ ...d, comps: d.comps.map((c) => (c.id === id ? { ...c, ...patch } : c)) }, key);
            }}
            onColor={(color) => {
              const d = docRef.current;
              const key = 'color:' + [...sel.c, ...sel.w].join(',');
              commit(
                {
                  comps: d.comps.map((c) => (sel.c.includes(c.id) ? { ...c, color } : c)),
                  wires: d.wires.map((w) => (sel.w.includes(w.id) ? { ...w, color } : w)),
                },
                key
              );
            }}
            onRotate={rotateSel}
            onDelete={deleteSel}
          />
          {/* In-place text editor, drawn over the text being edited (whose SVG copy is hidden meanwhile). */}
          {(() => {
            // When not editing, an invisible box stays mounted so it can be focused instantly when editing starts.
            if (!editing || !spot) {
              return (
                <textarea ref={taRef} className="inplace idle" value="" onChange={() => {}} onBlur={finishEdit}
                  tabIndex={-1} aria-hidden spellCheck={false} />
              );
            }
            // Size and place the box to match the text on screen.
            const fs = spot.size * view.z;
            const lh = fs * 1.2;
            const lines = editing.draft.split('\n');
            const w = Math.max(fs * 2.5, Math.max(...lines.map((l) => l.length)) * fs * 0.6 + fs * 1.2);
            const h = lines.length * lh + 6;
            const sx = view.x + spot.x * view.z;
            const left = spot.anchor === 'start' ? sx - 3 : spot.anchor === 'middle' ? sx - w / 2 : sx - w + 3;
            return (
              <>
                {/* Hide the original label while it is being edited. */}
                <style>{`g[data-id="${editing.id}"] text[data-edit="${editing.field}"]{visibility:hidden}`}</style>
                <textarea
                  ref={taRef}
                  className="inplace"
                  value={editing.draft}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  wrap="off"
                  style={{
                    left, top: view.y + spot.y * view.z - fs - 3, width: w, height: h,
                    fontSize: fs, lineHeight: `${lh}px`, textAlign: spot.anchor === 'start' ? 'left' : spot.anchor === 'middle' ? 'center' : 'right',
                  }}
                  onChange={(e) => setEditing({ ...editing, draft: spot.multiline ? e.target.value : e.target.value.replace(/\n/g, '') })}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' || (e.key === 'Enter' && (!spot.multiline || e.ctrlKey || e.metaKey))) {
                      e.preventDefault();
                      finishEdit();
                    }
                  }}
                  onBlur={finishEdit}
                />
              </>
            );
          })()}
          {/* Action bar (top left): touch-friendly buttons for whatever is in progress. */}
          {(wiring || placing || editing || tool !== 'select') && (
            <div className="actbar" onPointerDown={(e) => e.preventDefault()}>
              {wiring ? (
                <>
                  <button onClick={() => finishWire(wiring.pts)}>Finish wire</button>
                  <button onClick={undoCorner}>Undo corner</button>
                  <button onClick={flipBend}>Flip bend</button>
                  <button onClick={() => setWiring(null)}>Cancel</button>
                </>
              ) : placing ? (
                <>
                  {isRotatable(placing) && <button onClick={() => setPlacing({ ...placing, rot: (placing.rot + 90) % 360 })}>Rotate</button>}
                  <button onClick={() => setPlacing(null)}>Cancel</button>
                </>
              ) : editing ? (
                <button onClick={finishEdit}>Done</button>
              ) : (
                <button onClick={() => setTool('select')}>Done</button>
              )}
            </div>
          )}
        </div>

      </div>

    </div>
  );
}
