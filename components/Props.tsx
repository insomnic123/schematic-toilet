'use client';

// The floating "Properties" box shown in the top-right of the sheet while something is selected,
// plus the "?" keyboard-shortcut bubble. It edits the document only through the callbacks it is
// given, so the editor stays in charge of undo history.

import React, { useEffect, useRef, useState } from 'react';
import type { BlockPins, Comp, Doc } from '@/lib/types';
import { isRotatable, linePts, SYMS } from '@/lib/symbols';

// The current selection: ids of selected components (c) and wires (w).
type Sel = { c: string[]; w: string[] };

// The four pin lists of a block, with the label shown above each text box.
const SIDES: { k: keyof BlockPins; label: string }[] = [
  { k: 'left', label: 'Left pins' },
  { k: 'right', label: 'Right pins' },
  { k: 'top', label: 'Top pins' },
  { k: 'bottom', label: 'Bottom pins' },
];

/**
 * Turn the text of a pin box into a pin list: one name per line, trimmed.
 * Blank lines in the middle stay (they become gaps); trailing blank lines are dropped.
 */
function parsePins(s: string): string[] {
  const a = s.split('\n').map((x) => x.trim());
  while (a.length && !a[a.length - 1]) a.pop();
  return a;
}

// Font sizes offered for text boxes and rectangle labels.
const SIZES = [9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 40];

/**
 * A text box listing a block's pins for one side, one per line.
 * It keeps its own text while you type (so a trailing newline doesn't vanish mid-edit) and only
 * picks up outside changes, such as a pin renamed on the sheet, when it isn't focused.
 */
function PinsBox({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(value.join('\n'));
  useEffect(() => {
    if (document.activeElement !== ref.current) setText(value.join('\n'));
  }, [value]);
  return (
    <textarea
      ref={ref}
      rows={Math.min(8, Math.max(2, value.length + 1))}
      value={text}
      spellCheck={false}
      onChange={(e) => {
        setText(e.target.value);
        onChange(parsePins(e.target.value));
      }}
    />
  );
}

/** A plain <input type="color"> for the selection's colour, with a "reset" button back to black. */
function ColorRow({ value, onColor }: { value?: string; onColor: (c: string | undefined) => void }) {
  return (
    <div className="colorrow">
      Colour{' '}
      <input type="color" value={value || '#000000'} onChange={(e) => onColor(e.target.value)} aria-label="Colour" />
      {value && value !== '#000000' && (
        <button onClick={() => onColor(undefined)} title="Back to black">
          reset
        </button>
      )}
    </div>
  );
}

// Parse a positive whole number from an input, or undefined if empty/invalid ("auto").
const num = (v: string) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * The properties box. What it shows depends on the selection:
 *   - one component: its type, editable fields for that type, colour, and Rotate/Delete buttons;
 *   - one wire, or several items: a count (for several), colour for all of them, and Delete;
 *   - nothing: the box is hidden.
 */
export default function Props({
  doc,
  sel,
  onChange,
  onColor,
  onRotate,
  onDelete,
}: {
  doc: Doc;
  sel: Sel;
  // Update one component. `key` groups rapid edits (e.g. typing) into a single undo step.
  onChange: (id: string, patch: Partial<Comp>, key: string) => void;
  onColor: (color: string | undefined) => void;  // Set the colour of everything selected (undefined = back to black).
  onRotate: () => void;
  onDelete: () => void;
}) {
  const n = sel.c.length + sel.w.length;  // Total number of selected things.
  // The single selected component, if exactly one is selected.
  const c = sel.c.length === 1 && !sel.w.length ? doc.comps.find((x) => x.id === sel.c[0]) : undefined;

  if (c) {
    const d = SYMS[c.type];
    // Human-readable type shown at the top of the box.
    const kind =
      c.type === 'block' ? 'Block' : c.type === 'rect' ? 'Rectangle' : c.type === 'image' ? 'Image'
        : c.type === 'line' ? (c.arrow && c.arrow !== 'none' ? 'Arrow' : 'Line') : d?.name ?? c.type;
    const drawing = c.type === 'line' || c.type === 'image';  // Lines and images have no text value to edit.
    const hasRef = c.type === 'block' || !!d?.prefix;  // Only parts with a reference prefix (R, C, U...) show the Ref field.
    // The main text field is called different things for different types.
    const valueLabel =
      c.type === 'block' ? 'Name' : c.type === 'text' ? 'Text' : c.type === 'rect' ? 'Label'
        : c.type === 'netlabel' ? 'Net' : 'Value';
    const multi = c.type === 'text' || c.type === 'rect';  // Text boxes and rectangle labels can span several lines.
    const hasSize = multi;
    return (
      <div className="props">
        <fieldset>
          <legend>Properties</legend>
          <table>
            <tbody>
              <tr>
                <td>Type</td>
                <td>
                  <b>{kind}</b>
                </td>
              </tr>
              {hasRef && (
                <tr>
                  <td>Ref</td>
                  <td>
                    <input value={c.ref} onChange={(e) => onChange(c.id, { ref: e.target.value }, c.id + ':ref')} />
                  </td>
                </tr>
              )}
              {/* Main text: a multi-line box for text/rect labels, a one-line input otherwise. */}
              {!drawing && (
              <tr>
                <td>{valueLabel}</td>
                <td>
                  {multi ? (
                    <textarea
                      id="prop-value"
                      rows={Math.min(6, Math.max(2, c.value.split('\n').length))}
                      value={c.value}
                      onChange={(e) => onChange(c.id, { value: e.target.value }, c.id + ':value')}
                    />
                  ) : (
                    <input
                      id="prop-value"
                      value={c.value}
                      onChange={(e) => onChange(c.id, { value: e.target.value }, c.id + ':value')}
                    />
                  )}
                </td>
              </tr>
              )}
              {/* Line / arrow options: which ends get arrows, solid or dashed, thickness, and total length. */}
              {c.type === 'line' && (
                <>
                  <tr>
                    <td>Ends</td>
                    <td>
                      <select value={c.arrow || 'none'} onChange={(e) => onChange(c.id, { arrow: e.target.value as Comp['arrow'] }, '')}>
                        <option value="none">plain line</option>
                        <option value="end">arrow at end</option>
                        <option value="start">arrow at start</option>
                        <option value="both">arrows both ends</option>
                      </select>
                    </td>
                  </tr>
                  <tr>
                    <td>Style</td>
                    <td>
                      <select value={c.dashed ? 'dashed' : 'solid'} onChange={(e) => onChange(c.id, { dashed: e.target.value === 'dashed' }, '')}>
                        <option value="solid">solid</option>
                        <option value="dashed">dashed</option>
                      </select>
                    </td>
                  </tr>
                  <tr>
                    <td>Thickness</td>
                    <td>
                      <select value={c.stroke || 1.5} onChange={(e) => onChange(c.id, { stroke: Number(e.target.value) }, '')}>
                        {[1, 1.5, 2, 3, 4].map((z) => (
                          <option key={z} value={z}>{z}px</option>
                        ))}
                      </select>
                    </td>
                  </tr>
                  <tr>
                    <td>Length</td>
                    <td>{Math.round(linePts(c).reduce((t, q, i, ps) => (i ? t + Math.hypot(q.x - ps[i - 1].x, q.y - ps[i - 1].y) : 0), 0))}</td>
                  </tr>
                </>
              )}
              {/* Image options: size (kept in proportion), grayscale, border, and the original file name. */}
              {c.type === 'image' && (
                <>
                  <tr>
                    <td>Size</td>
                    <td className="wh">
                      <input type="number" min={10} value={c.w ?? ''}
                        onChange={(e) => {
                          const w = num(e.target.value);
                          if (w) onChange(c.id, { w, h: c.ar ? Math.round(w / c.ar) : c.h }, c.id + ':w');
                        }} />
                      &times;
                      <input type="number" min={10} value={c.h ?? ''}
                        onChange={(e) => {
                          const h = num(e.target.value);
                          if (h) onChange(c.id, { h, w: c.ar ? Math.round(h * c.ar) : c.w }, c.id + ':h');
                        }} />
                    </td>
                  </tr>
                  <tr>
                    <td>Look</td>
                    <td>
                      <label className="chk">
                        <input type="checkbox" checked={!!c.gray} onChange={(e) => onChange(c.id, { gray: e.target.checked }, '')} /> grayscale
                      </label>
                      <label className="chk">
                        <input type="checkbox" checked={!!c.border} onChange={(e) => onChange(c.id, { border: e.target.checked }, '')} /> border
                      </label>
                    </td>
                  </tr>
                  <tr>
                    <td>File</td>
                    <td className="small">{c.value}</td>
                  </tr>
                </>
              )}
              {/* Rotation for symbols that can turn. */}
              {isRotatable(c) && (
                <tr>
                  <td>Rotation</td>
                  <td>
                    <select value={c.rot} onChange={(e) => onChange(c.id, { rot: Number(e.target.value) }, '')}>
                      {[0, 90, 180, 270].map((r) => (
                        <option key={r} value={r}>
                          {r}&deg;
                        </option>
                      ))}
                    </select>
                  </td>
                </tr>
              )}
              {/* Font size for text boxes and rectangle labels. */}
              {hasSize && (
                <tr>
                  <td>Font size</td>
                  <td>
                    <select value={c.size || 12} onChange={(e) => onChange(c.id, { size: Number(e.target.value) }, '')}>
                      {SIZES.map((z) => (
                        <option key={z} value={z}>{z}</option>
                      ))}
                    </select>
                  </td>
                </tr>
              )}
              {/* Width x height. For blocks this is a minimum: the box never shrinks below what its pins need. */}
              {(c.type === 'rect' || c.type === 'block') && (
                <tr>
                  <td>{c.type === 'block' ? 'Min size' : 'Size'}</td>
                  <td className="wh">
                    <input type="number" step={c.type === 'block' ? 20 : 10} min={10} value={c.w ?? ''} placeholder="auto"
                      onChange={(e) => onChange(c.id, { w: num(e.target.value) }, c.id + ':w')} />
                    &times;
                    <input type="number" step={c.type === 'block' ? 20 : 10} min={10} value={c.h ?? ''} placeholder="auto"
                      onChange={(e) => onChange(c.id, { h: num(e.target.value) }, c.id + ':h')} />
                  </td>
                </tr>
              )}
              {/* Rectangle border style. */}
              {c.type === 'rect' && (
                <tr>
                  <td>Border</td>
                  <td>
                    <select value={c.dashed ? 'dashed' : 'solid'} onChange={(e) => onChange(c.id, { dashed: e.target.value === 'dashed' }, '')}>
                      <option value="solid">solid</option>
                      <option value="dashed">dashed</option>
                    </select>
                  </td>
                </tr>
              )}
              <tr>
                <td>Position</td>
                <td>
                  {c.x}, {c.y}
                </td>
              </tr>
            </tbody>
          </table>
        </fieldset>
        {/* Block pin editor: one text box per side. */}
        {c.type === 'block' && c.pins && (
          <fieldset>
            <legend>Pins</legend>
            <p className="small">One pin per line. A blank line leaves a gap.</p>
            {SIDES.map(({ k, label }) => (
              <label key={k} className="pinbox">
                {label}
                <PinsBox
                  key={c.id + k}
                  value={c.pins![k]}
                  onChange={(v) => onChange(c.id, { pins: { ...c.pins!, [k]: v } }, c.id + ':pins:' + k)}
                />
              </label>
            ))}
          </fieldset>
        )}
        {/* Colour picker (images keep their own colours). */}
        {c.type !== 'image' && <ColorRow value={c.color} onColor={onColor} />}
        <div className="btnrow">
          {isRotatable(c) && <button onClick={onRotate}>Rotate (R)</button>}
          {/* "Auto size" appears once a block has been resized; it removes the custom size. */}
          {c.type === 'block' && (c.w || c.h) ? (
            <button onClick={() => onChange(c.id, { w: undefined, h: undefined }, '')}>Auto size</button>
          ) : null}
          <button onClick={onDelete}>Delete</button>
        </div>
      </div>
    );
  }

  // Several things selected, or a single wire: just colour and delete.
  if (n) {
    // The picker starts on the colour of the first selected item.
    const first = sel.c.length
      ? doc.comps.find((x) => x.id === sel.c[0])?.color
      : doc.wires.find((x) => x.id === sel.w[0])?.color;
    const onlyWire = sel.w.length === 1 && !sel.c.length;
    return (
      <div className="props">
        <fieldset>
          <legend>{onlyWire ? 'Wire' : 'Selection'}</legend>
          {!onlyWire && (
            <p>
              {sel.c.length} part{sel.c.length === 1 ? '' : 's'}, {sel.w.length} wire{sel.w.length === 1 ? '' : 's'}
            </p>
          )}
          <ColorRow value={first} onColor={onColor} />
          <div className="btnrow">
            {sel.c.length > 0 && <button onClick={onRotate}>Rotate (R)</button>}
            <button onClick={onDelete}>Delete</button>
          </div>
        </fieldset>
      </div>
    );
  }

  // Nothing selected: no box at all.
  return null;
}

/**
 * A small "?" circle in the bottom-right corner of the sheet. Hovering it (or tapping it on an
 * iPad, which focuses it) pops up the list of keyboard shortcuts. CSS does the showing and hiding.
 */
export function KeysBubble() {
  return (
    <div className="keysbubble" tabIndex={0} aria-label="Keyboard shortcuts">
      <span className="q">?</span>
      <div className="pop">
        <b>Keys</b>
        <table className="keys">
          <tbody>
            {[
              ['S', 'select tool'],
              ['W', 'wire tool'],
              ['T', 'text tool'],
              ['L / A', 'line / arrow (drag)'],
              ['I', 'insert image'],
              ['Ctrl+V', 'paste image'],
              ['Shift', 'straight lines, free image resize'],
              ['Drag handle', 'move a wire corner / segment, or a line bend'],
              ['Drag ○', 'add a bend to a line'],
              ['Dbl-click bend', 'remove it'],
              ['Dbl-click', 'edit text in place'],
              ['Enter', 'edit selected'],
              ['Esc', 'finish / cancel'],
              ['/', 'flip wire bend'],
              ['Bksp', 'undo last corner'],
              ['R', 'rotate'],
              ['Del', 'delete'],
              ['Ctrl+D', 'duplicate'],
              ['Ctrl+C/V', 'copy / paste'],
              ['Ctrl+Z/Y', 'undo / redo'],
              ['F', 'fit to screen'],
              ['Wheel', 'zoom'],
              ['Space+drag', 'pan'],
              ['Shift+click', 'add to selection'],
            ].map(([k, v]) => (
              <tr key={k}>
                <td>
                  <code>{k}</code>
                </td>
                <td>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="small">Box left-to-right selects what's inside; right-to-left selects what it touches.</p>
      </div>
    </div>
  );
}
