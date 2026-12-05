'use client';

// The parts list on the left. Parts can be added three ways:
//   - mouse: HTML drag-and-drop onto the sheet (onDragStart), or click then click on the sheet;
//   - Apple Pencil / finger: press and drag sideways onto the sheet (onPointerDrag);
//   - any input: tap the part, then tap the sheet (onPick).
// A search box at the top filters the list by name.

import React, { useState } from 'react';
import { Icon, PALETTE } from '@/lib/symbols';

/** Left-hand parts palette, grouped into labelled boxes by category. */
export default function Palette({
  onPick,
  onDragType,
  onPointerDrag,
}: {
  onPick: (type: string) => void;  // Called when a part is clicked/tapped: the editor then waits for a click on the sheet.
  onDragType: (type: string | null) => void;  // Tells the editor which part is being mouse-dragged (null when the drag ends).
  onPointerDrag: (type: string, e: React.PointerEvent) => void;  // Starts a Pencil/finger drag; the editor tracks the rest of the gesture.
}) {
  // Search text typed in the Find box.
  const [q, setQ] = useState('');
  const query = q.trim().toLowerCase();
  return (
    <div className="palette">
      <div className="find">
        Find:{' '}
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="resistor, esp32..." aria-label="Find part" />
      </div>
      {PALETTE.map((g) => {
        // Show only the parts in this category that match the search (by name or type key).
        const items = g.items.filter((it) => !query || it.name.toLowerCase().includes(query) || it.type.includes(query));
        if (!items.length) return null;  // Hide categories with no matches.
        return (
          <fieldset key={g.cat}>
            <legend>{g.cat}</legend>
            <div className="parts">
              {items.map((it) => (
                <div
                  key={it.type}
                  className="part"
                  draggable
                  title={`${it.name}: drag onto the sheet, or click then click to place`}
                  onDragStart={(e) => {
                    // Mouse drag: carry the part type so the sheet knows what was dropped.
                    e.dataTransfer.setData('text/plain', it.type);
                    e.dataTransfer.effectAllowed = 'copy';
                    onDragType(it.type);
                  }}
                  onDragEnd={() => onDragType(null)}
                  onClick={() => onPick(it.type)}
                  onPointerDown={(e) => {
                    // Pencil or finger: the editor decides whether this becomes a drag or stays a tap.
                    if (e.pointerType !== 'mouse') onPointerDrag(it.type, e);
                  }}
                >
                  <Icon type={it.type} />
                  <span>{it.name}</span>
                </div>
              ))}
            </div>
          </fieldset>
        );
      })}
    </div>
  );
}
