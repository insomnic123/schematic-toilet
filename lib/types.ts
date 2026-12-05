// Core data types for a schematic. Everything on the sheet is either a component (Comp)
// or a wire (Wire); a Doc is the whole drawing and is what gets saved, undone and exported.

// A point in "world" coordinates (sheet units; 1 unit = 1 screen pixel at 100% zoom).
export type Pt = { x: number; y: number };

// Pin names for a rectangular block (microcontroller, module, IC), listed per side,
// top-to-bottom for left/right and left-to-right for top/bottom. An empty string leaves a gap.
export type BlockPins = {
  left: string[];
  right: string[];
  top: string[];
  bottom: string[];
};

// Anything placed on the sheet: a schematic symbol, a block, text, a rectangle, a line or an image.
// Only some fields apply to each type; the optional ones are noted below.
export type Comp = {
  id: string;  // Unique id, used for selection and React keys.
  type: string;  // Which kind of thing this is: a key into SYMS (e.g. "resistor"), or "block", "rect", "line", "image".
  x: number;  // Position: the symbol origin, a block/rect/image top-left corner, or a line start point.
  y: number;
  rot: number;  // Rotation in degrees, always 0, 90, 180 or 270.
  ref: string;  // Reference designator shown on the sheet, e.g. "R1" or "U2" (empty for text, lines...).
  value: string;  // Main text: a value ("10k"), a block name, a net name, note text or a rect label.
  pins?: BlockPins;  // Blocks only: pin names per side.
  w?: number;  // Width: rect/image size, a block minimum width, or a line end offset (end = x + w).
  h?: number;  // Height, with the same meanings as w (line end = y + h).
  size?: number;  // Font size for text boxes and rectangle labels.
  dashed?: boolean;  // Dashed border (rectangles) or dashed stroke (lines).
  arrow?: 'none' | 'end' | 'start' | 'both';  // Lines only: which ends get an arrowhead.
  stroke?: number;  // Lines only: stroke thickness in px.
  src?: string;  // Images only: the picture, stored inline as a data: URL.
  ar?: number;  // Images only: original width / height, used to keep proportions when resizing.
  gray?: boolean;  // Images only: draw in grayscale.
  border?: boolean;  // Images only: draw a black border.
  color?: string;  // Colour for the whole part (lines, text, fills drawn in currentColor). Black if unset.
  bends?: Pt[];  // Lines only: bend points between start and end, relative to (x, y).
};

// An electrical wire: a polyline through grid points. Normally every segment is horizontal or vertical.
export type Wire = { id: string; pts: Pt[]; color?: string };

// The whole drawing.
export type Doc = { comps: Comp[]; wires: Wire[] };
