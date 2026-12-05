// The symbol library and everything about how parts look on the sheet:
//   - SYMS: standard schematic symbols (resistor, LED, transistor...), each drawn in SVG around (0,0);
//   - BLOCKS: rectangular microcontrollers / modules / ICs whose layout is computed from their pin names;
//   - views (CompView and friends) that render any component, plus palette icons;
//   - helpers the editor uses: pin positions, bounding boxes, reference numbering, in-place text editing spots.
// All drawing uses currentColor so a part's colour can be changed by setting `color` on its group.
import React from 'react';
import type { BlockPins, Comp, Doc, Pt } from './types';
import { Box, rotBox, rotPt } from './geom';

// Font used for every label on the sheet (and in exports).
export const FONT = 'Arial, Helvetica, sans-serif';
// Rough width of a (possibly multi-line) string in px at a given font size. Used for layout, not exact.
export const textW = (s: string, size = 11) => Math.max(0, ...s.split('\n').map((l) => l.length)) * size * 0.58;
// Number of lines in a string.
export const nLines = (s: string) => s.split('\n').length;
// Round up to the next multiple of 20 (block sizes and pin pitches use a 20-unit step).
const ceil20 = (v: number) => Math.ceil(v / 20) * 20;

/* ---------- small SVG drawing helpers ---------- */

// A straight line from (x1,y1) to (x2,y2); stroke and colour come from the enclosing group.
const L = (x1: number, y1: number, x2: number, y2: number) => (
  <line x1={x1} y1={y1} x2={x2} y2={y2} />
);

/**
 * A filled triangular arrowhead with its tip at (tx,ty), pointing along direction (dx,dy).
 * `size` is the head length; the base is half as wide.
 */
function head(tx: number, ty: number, dx: number, dy: number, size = 5) {
  const l = Math.hypot(dx, dy) || 1;
  // (ux,uy) = unit direction, (px,py) = perpendicular, (bx,by) = centre of the base.
  const ux = dx / l, uy = dy / l, px = -uy, py = ux;
  const bx = tx - ux * size, by = ty - uy * size, w = size * 0.5;
  return (
    <polygon
      points={`${tx},${ty} ${bx + px * w},${by + py * w} ${bx - px * w},${by - py * w}`}
      fill="currentColor"
      stroke="none"
    />
  );
}
// A line with an arrowhead at its end (used inside symbols, e.g. the LED light arrows).
const arrow = (x1: number, y1: number, x2: number, y2: number) => (
  <>
    {L(x1, y1, x2, y2)}
    {head(x2, y2, x2 - x1, y2 - y1, 4)}
  </>
);

// Line height for multi-line text, as a multiple of the font size.
export const LINE_H = 1.2;
/**
 * An SVG text label. Multi-line strings become one <tspan> per line.
 * `edit` tags the element with data-edit so a double-click knows which field to edit in place
 * ("ref", "value", or a block pin such as "pin:left:3").
 */
export const T = (
  x: number,
  y: number,
  s: string,
  anchor: 'start' | 'middle' | 'end' = 'middle',
  size = 11,
  edit?: string
) => {
  const lines = s.split('\n');
  return (
    <text
      x={x}
      y={y}
      fontSize={size}
      fontFamily={FONT}
      textAnchor={anchor}
      fill="currentColor"
      stroke="none"
      data-edit={edit}
      style={{ whiteSpace: 'pre' }}
    >
      {lines.length === 1
        ? s
        : lines.map((ln, i) => (
            <tspan key={i} x={x} dy={i ? size * LINE_H : 0}>
              {ln || ' '}
            </tspan>
          ))}
    </text>
  );
};

/* ---------- standard symbols ---------- */

// How a standard symbol is defined.
export type SymDef = {
  name: string;  // Name shown in the palette.
  cat: string;  // Palette category it is listed under.
  prefix: string;  // Reference prefix for auto numbering (R -> R1, R2...). Empty means no reference.
  value: string;  // Default value text for a new part (e.g. "10k").
  pins: Pt[];  // Pin end points relative to the origin, before rotation. All on the 10-unit grid.
  bbox: Box | ((c: Comp) => Box);  // Unrotated bounding box (fixed, or computed for text whose size depends on content).
  body: (c: Comp) => React.ReactNode;  // SVG drawing of the symbol around (0,0); may use the component (e.g. to show its value).
  rotatable?: boolean;  // false = R does nothing (ground, power, labels...).
  labels?: boolean;  // false = no automatic ref/value labels (the body draws its own text, or none).
};

// Pin positions shared by most two-lead parts: 30 units left and right of centre.
const TWO: Pt[] = [
  { x: -30, y: 0 },
  { x: 30, y: 0 },
];

// Triangle-and-leads shared by the diode, LED and Zener (each adds its own bar).
const diodeBody = (
  <>
    {L(-30, 0, -8, 0)}
    <polygon points="-8,-8 -8,8 8,0" />
    {L(8, 0, 30, 0)}
  </>
);

// Every standard symbol, keyed by type. Two-lead parts are drawn horizontally with pins at x = -30 and +30.
export const SYMS: Record<string, SymDef> = {
  // IEC resistor: a rectangle between two leads.
  resistor: {
    name: 'Resistor', cat: 'Passive', prefix: 'R', value: '10k', pins: TWO, bbox: [-30, -7, 30, 7],
    body: () => (
      <>
        {L(-30, 0, -15, 0)}
        <rect x={-15} y={-6} width={30} height={12} />
        {L(15, 0, 30, 0)}
      </>
    ),
  },
  // US resistor: a zigzag between two leads.
  resistor_us: {
    name: 'Resistor (US)', cat: 'Passive', prefix: 'R', value: '10k', pins: TWO, bbox: [-30, -7, 30, 7],
    body: () => <polyline points="-30,0 -15,0 -12.5,-6 -7.5,6 -2.5,-6 2.5,6 7.5,-6 12.5,6 15,0 30,0" />,
  },
  // Two parallel plates.
  capacitor: {
    name: 'Capacitor', cat: 'Passive', prefix: 'C', value: '100n', pins: TWO, bbox: [-30, -11, 30, 11],
    body: () => (
      <>
        {L(-30, 0, -4, 0)}
        {L(-4, -10, -4, 10)}
        {L(4, -10, 4, 10)}
        {L(4, 0, 30, 0)}
      </>
    ),
  },
  // Electrolytic: one straight and one curved plate, with a + mark on the positive side.
  cap_polar: {
    name: 'Electrolytic', cat: 'Passive', prefix: 'C', value: '10u', pins: TWO, bbox: [-30, -13, 30, 11],
    body: () => (
      <>
        {L(-30, 0, -4, 0)}
        {L(-4, -10, -4, 10)}
        <path d="M 7 -10 Q 2 0 7 10" />
        {L(4.5, 0, 30, 0)}
        {L(-15, -9, -9, -9)}
        {L(-12, -12, -12, -6)}
      </>
    ),
  },
  // Four half-circle coil loops.
  inductor: {
    name: 'Inductor', cat: 'Passive', prefix: 'L', value: '10u', pins: TWO, bbox: [-30, -7, 30, 2],
    body: () => (
      <>
        {L(-30, 0, -20, 0)}
        <path d="M -20 0 a5 5 0 0 1 10 0 a5 5 0 0 1 10 0 a5 5 0 0 1 10 0 a5 5 0 0 1 10 0" />
        {L(20, 0, 30, 0)}
      </>
    ),
  },
  // Potentiometer: a resistor with a wiper arrow coming up from a third pin underneath.
  pot: {
    name: 'Potentiometer', cat: 'Passive', prefix: 'RV', value: '10k',
    pins: [...TWO, { x: 0, y: 30 }], bbox: [-30, -7, 30, 30],
    body: () => (
      <>
        {L(-30, 0, -15, 0)}
        <rect x={-15} y={-6} width={30} height={12} />
        {L(15, 0, 30, 0)}
        {arrow(0, 30, 0, 7)}
      </>
    ),
  },
  // Photoresistor: a small resistor inside a circle, with two light arrows pointing in.
  ldr: {
    name: 'Photoresistor', cat: 'Passive', prefix: 'LDR', value: '', pins: TWO, bbox: [-30, -27, 30, 17],
    body: () => (
      <>
        {L(-30, 0, -11, 0)}
        <rect x={-11} y={-5} width={22} height={10} />
        {L(11, 0, 30, 0)}
        <circle cx={0} cy={0} r={16} />
        {arrow(-16, -26, -7, -12)}
        {arrow(-5, -26, 4, -12)}
      </>
    ),
  },
  // A rectangle with the wire running straight through it.
  fuse: {
    name: 'Fuse', cat: 'Passive', prefix: 'F', value: '1A', pins: TWO, bbox: [-30, -6, 30, 6],
    body: () => (
      <>
        {L(-30, 0, 30, 0)}
        <rect x={-13} y={-5} width={26} height={10} />
      </>
    ),
  },
  // Quartz crystal: a rectangle between two plates.
  crystal: {
    name: 'Crystal', cat: 'Passive', prefix: 'Y', value: '16MHz', pins: TWO, bbox: [-30, -13, 30, 13],
    body: () => (
      <>
        {L(-30, 0, -9, 0)}
        {L(-9, -10, -9, 10)}
        <rect x={-5} y={-12} width={10} height={24} />
        {L(9, -10, 9, 10)}
        {L(9, 0, 30, 0)}
      </>
    ),
  },

  // Diode: triangle pointing to a bar (cathode on the right).
  diode: {
    name: 'Diode', cat: 'Semiconductors', prefix: 'D', value: '1N4148', pins: TWO, bbox: [-30, -9, 30, 9],
    body: () => (
      <>
        {diodeBody}
        {L(8, -8, 8, 8)}
      </>
    ),
  },
  // LED: a diode with two arrows pointing away (light coming out).
  led: {
    name: 'LED', cat: 'Semiconductors', prefix: 'D', value: 'LED', pins: TWO, bbox: [-30, -22, 30, 9],
    body: () => (
      <>
        {diodeBody}
        {L(8, -8, 8, 8)}
        {arrow(0, -10, 8, -18)}
        {arrow(6, -8, 14, -16)}
      </>
    ),
  },
  // Zener: a diode whose bar has bent ends.
  zener: {
    name: 'Zener', cat: 'Semiconductors', prefix: 'D', value: '5V1', pins: TWO, bbox: [-30, -11, 30, 11],
    body: () => (
      <>
        {diodeBody}
        <polyline points="4,-10 8,-8 8,8 12,10" />
      </>
    ),
  },
  // NPN transistor in a circle. Pins: base (left), collector (top), emitter (bottom, arrow pointing out).
  npn: {
    name: 'NPN', cat: 'Semiconductors', prefix: 'Q', value: '2N3904',
    pins: [{ x: -30, y: 0 }, { x: 10, y: -30 }, { x: 10, y: 30 }], bbox: [-30, -30, 22, 30],
    body: () => (
      <>
        <circle cx={3} cy={0} r={19} />
        {L(-30, 0, -8, 0)}
        {L(-8, -12, -8, 12)}
        <polyline points="-8,-5 10,-17 10,-30" />
        <polyline points="-8,5 10,17 10,30" />
        {head(7, 15, 18, 12, 6)}
      </>
    ),
  },
  // PNP transistor: as NPN but the emitter arrow points in towards the base.
  pnp: {
    name: 'PNP', cat: 'Semiconductors', prefix: 'Q', value: '2N3906',
    pins: [{ x: -30, y: 0 }, { x: 10, y: -30 }, { x: 10, y: 30 }], bbox: [-30, -30, 22, 30],
    body: () => (
      <>
        <circle cx={3} cy={0} r={19} />
        {L(-30, 0, -8, 0)}
        {L(-8, -12, -8, 12)}
        <polyline points="-8,-5 10,-17 10,-30" />
        <polyline points="-8,5 10,17 10,30" />
        {head(-4, 8, -18, -12, 6)}
      </>
    ),
  },
  // N-channel MOSFET. Pins: gate (left), drain (top), source (bottom).
  nmos: {
    name: 'N-MOSFET', cat: 'Semiconductors', prefix: 'Q', value: '2N7000',
    pins: [{ x: -30, y: 0 }, { x: 10, y: -30 }, { x: 10, y: 30 }], bbox: [-30, -30, 22, 30],
    body: () => (
      <>
        {L(-30, 0, -12, 0)}
        {L(-12, -11, -12, 11)}
        {L(-6, -14, -6, -7)}
        {L(-6, -3, -6, 3)}
        {L(-6, 7, -6, 14)}
        <polyline points="-6,-11 10,-11 10,-30" />
        <polyline points="-6,11 10,11 10,30" />
        <polyline points="-6,0 10,0 10,11" />
        {head(-6, 0, -1, 0, 6)}
      </>
    ),
  },
  // Op-amp triangle. Pins: inverting input (top left), non-inverting (bottom left), output (right).
  opamp: {
    name: 'Op-amp', cat: 'Semiconductors', prefix: 'U', value: 'LM358',
    pins: [{ x: -40, y: -10 }, { x: -40, y: 10 }, { x: 40, y: 0 }], bbox: [-40, -25, 40, 25],
    body: () => (
      <>
        <polygon points="-20,-25 -20,25 25,0" />
        {L(-40, -10, -20, -10)}
        {L(-40, 10, -20, 10)}
        {L(25, 0, 40, 0)}
        {L(-16, -10, -10, -10)}
        {L(-16, 10, -10, 10)}
        {L(-13, 7, -13, 13)}
      </>
    ),
  },

  // Ground: three shrinking bars under a single pin. Text-free and not rotatable.
  ground: {
    name: 'Ground', cat: 'Power', prefix: '', value: 'GND', pins: [{ x: 0, y: 0 }], bbox: [-11, 0, 11, 20],
    rotatable: false, labels: false,
    body: () => (
      <>
        {L(0, 0, 0, 10)}
        {L(-10, 10, 10, 10)}
        {L(-6, 14, 6, 14)}
        {L(-2, 18, 2, 18)}
      </>
    ),
  },
  // Power rail flag (VCC): a bar with the voltage written above; the value is the label.
  power: {
    name: 'Power (VCC)', cat: 'Power', prefix: '', value: '5V', pins: [{ x: 0, y: 0 }],
    bbox: (c) => {
      const w = Math.max(11, textW(c.value) / 2 + 2);
      return [-w, -26, w, 0];
    },
    rotatable: false, labels: false,
    body: (c) => (
      <>
        {L(0, 0, 0, -10)}
        {L(-10, -10, 10, -10)}
        {T(0, -14, c.value, 'middle', 11, 'value')}
      </>
    ),
  },
  // Battery: two cells of long (+) and short (-) plates, with a + mark.
  battery: {
    name: 'Battery', cat: 'Power', prefix: 'BT', value: '9V', pins: TWO, bbox: [-30, -14, 30, 13],
    body: () => (
      <>
        {L(-30, 0, -9, 0)}
        {L(-9, -12, -9, 12)}
        {L(-4, -6, -4, 6)}
        {L(1, -12, 1, 12)}
        {L(6, -6, 6, 6)}
        {L(6, 0, 30, 0)}
        {L(-19, -9, -15, -9)}
        {L(-17, -11, -17, -7)}
      </>
    ),
  },
  // DC voltage source: a circle with + and - inside.
  vsource: {
    name: 'DC Source', cat: 'Power', prefix: 'V', value: '5V', pins: TWO, bbox: [-30, -15, 30, 15],
    body: () => (
      <>
        {L(-30, 0, -14, 0)}
        <circle cx={0} cy={0} r={14} />
        {L(14, 0, 30, 0)}
        {L(-9, 0, -3, 0)}
        {L(-6, -3, -6, 3)}
        {L(3, 0, 9, 0)}
      </>
    ),
  },
  // AC source: a circle with a sine wave inside.
  acsource: {
    name: 'AC Source', cat: 'Power', prefix: 'V', value: '120VAC', pins: TWO, bbox: [-30, -15, 30, 15],
    body: () => (
      <>
        {L(-30, 0, -14, 0)}
        <circle cx={0} cy={0} r={14} />
        {L(14, 0, 30, 0)}
        <path d="M -8 0 q 4 -9 8 0 q 4 9 8 0" />
      </>
    ),
  },

  // Single-pole switch: two contacts with an open lever.
  switch: {
    name: 'Switch', cat: 'Switches & Output', prefix: 'SW', value: '', pins: TWO, bbox: [-30, -13, 30, 4],
    body: () => (
      <>
        {L(-30, 0, -12, 0)}
        <circle cx={-12} cy={0} r={2} fill="#fff" />
        <circle cx={12} cy={0} r={2} fill="#fff" />
        {L(12, 0, 30, 0)}
        {L(-10, -1, 13, -12)}
      </>
    ),
  },
  // Push button: two contacts bridged by a bar on a plunger.
  button: {
    name: 'Push button', cat: 'Switches & Output', prefix: 'SW', value: '', pins: TWO, bbox: [-30, -18, 30, 4],
    body: () => (
      <>
        {L(-30, 0, -12, 0)}
        <circle cx={-12} cy={0} r={2} fill="#fff" />
        <circle cx={12} cy={0} r={2} fill="#fff" />
        {L(12, 0, 30, 0)}
        {L(-15, -7, 15, -7)}
        {L(0, -7, 0, -16)}
        {L(-5, -16, 5, -16)}
      </>
    ),
  },
  // Lamp: a circle with an X.
  lamp: {
    name: 'Lamp', cat: 'Switches & Output', prefix: 'LP', value: '', pins: TWO, bbox: [-30, -11, 30, 11],
    body: () => (
      <>
        {L(-30, 0, -10, 0)}
        <circle cx={0} cy={0} r={10} />
        {L(10, 0, 30, 0)}
        {L(-7, -7, 7, 7)}
        {L(-7, 7, 7, -7)}
      </>
    ),
  },
  // Motor: a circle with an M.
  motor: {
    name: 'Motor', cat: 'Switches & Output', prefix: 'M', value: '', pins: TWO, bbox: [-30, -15, 30, 15],
    body: () => (
      <>
        {L(-30, 0, -14, 0)}
        <circle cx={0} cy={0} r={14} />
        {L(14, 0, 30, 0)}
        {T(0, 5, 'M', 'middle', 13)}
      </>
    ),
  },
  // Buzzer: a dome over two leads.
  speaker: {
    name: 'Buzzer', cat: 'Switches & Output', prefix: 'BZ', value: '', pins: TWO, bbox: [-30, -16, 30, 4],
    body: () => (
      <>
        {L(-30, 0, -8, 0)}
        {L(-8, 0, -8, -6)}
        {L(8, 0, 8, -6)}
        {L(8, 0, 30, 0)}
        <path d="M -15 -6 L 15 -6 A 15 10 0 0 0 -15 -6 Z" />
      </>
    ),
  },

  // Net label: names the wire it is attached to. A single pin at the origin, text to the right.
  // Its size depends on the text, so bbox is a function.
  netlabel: {
    name: 'Net label', cat: 'Annotate', prefix: '', value: 'SDA', pins: [{ x: 0, y: 0 }],
    bbox: (c) => [0, -13, Math.max(10, textW(c.value) + 4), 2],
    rotatable: false, labels: false,
    body: (c) => (
      <>
        {L(0, 0, 0, -3)}
        {T(2, -4, c.value, 'start', 11, 'value')}
      </>
    ),
  },
  // Free text note (possibly several lines). No pins; size depends on the text and font size.
  text: {
    name: 'Text', cat: 'Annotate', prefix: '', value: 'Abc', pins: [],
    bbox: (c) => {
      const z = c.size || 12;
      return [0, -z, Math.max(10, textW(c.value, z)), (nLines(c.value) - 1) * z * LINE_H + z * 0.3];
    },
    rotatable: false, labels: false,
    body: (c) => T(0, 0, c.value, 'start', c.size || 12, 'value'),
  },
};

/* ---------- blocks (microcontrollers, modules, ICs) ---------- */

// A preset block: palette name, reference prefix, title written in the box, and default pins.
export type BlockDef = { name: string; prefix: string; title: string; pins: BlockPins };

// Pin names with a prefix over a number range, e.g. range("D", 0, 3) -> D0 D1 D2 D3.
const range = (p: string, a: number, b: number) =>
  Array.from({ length: b - a + 1 }, (_, i) => p + (a + i));

// The preset blocks offered in the palette. Every one is just a "block" component with these pins.
export const BLOCKS: Record<string, BlockDef> = {
  // Arduino Uno: power and analog pins on the left, digital pins on the right ('' leaves a gap).
  arduino_uno: {
    name: 'Arduino Uno', prefix: 'U', title: 'Arduino Uno',
    pins: {
      left: ['RST', '3V3', '5V', 'GND', 'VIN', '', ...range('A', 0, 5)],
      right: range('D', 0, 13),
      top: [], bottom: [],
    },
  },
  // Arduino Mega 2560 (a useful subset of its pins).
  arduino_mega: {
    name: 'Arduino Mega', prefix: 'U', title: 'Arduino Mega 2560',
    pins: {
      left: ['5V', '3V3', 'GND', 'VIN', '', ...range('A', 0, 7)],
      right: [...range('D', 2, 13), 'D20 SDA', 'D21 SCL'],
      top: [], bottom: [],
    },
  },
  // ESP32 DevKit, pins in the order they appear along each header.
  esp32: {
    name: 'ESP32 DevKit', prefix: 'U', title: 'ESP32 DevKit',
    pins: {
      left: ['EN', 'VP', 'VN', 'D34', 'D35', 'D32', 'D33', 'D25', 'D26', 'D27', 'D14', 'D12', 'D13', 'GND', 'VIN'],
      right: ['D23', 'D22', 'TX0', 'RX0', 'D21', 'D19', 'D18', 'D5', 'TX2', 'RX2', 'D4', 'D2', 'D15', 'GND', '3V3'],
      top: [], bottom: [],
    },
  },
  // Raspberry Pi Pico.
  pico: {
    name: 'Raspberry Pi Pico', prefix: 'U', title: 'Raspberry Pi Pico',
    pins: {
      left: range('GP', 0, 15),
      right: ['VBUS', 'VSYS', 'GND', '3V3', 'ADC_VREF', 'GP28', 'GP27', 'GP26', 'RUN', 'GP22', 'GP21', 'GP20', 'GP19', 'GP18', 'GP17', 'GP16'],
      top: [], bottom: [],
    },
  },
  // A small I2C sensor module.
  sensor: {
    name: 'I2C sensor', prefix: 'U', title: 'MPU6050',
    pins: { left: ['VCC', 'GND'], right: ['SCL', 'SDA', 'INT'], top: [], bottom: [] },
  },
  // A servo or motor module with signal / power / ground on the left.
  servo: {
    name: 'Servo / motor', prefix: 'M', title: 'Servo',
    pins: { left: ['SIG', 'V+', 'GND'], right: [], top: [], bottom: [] },
  },
  // An 8-pin IC (shown as a 555 timer).
  ic8: {
    name: 'IC (8-pin)', prefix: 'U', title: 'NE555',
    pins: { left: ['GND', 'TRIG', 'OUT', 'RST'], right: ['VCC', 'DIS', 'THR', 'CV'], top: [], bottom: [] },
  },
  // A pin header / connector.
  header: {
    name: 'Header', prefix: 'J', title: 'Conn',
    pins: { left: ['1', '2', '3', '4'], right: [], top: [], bottom: [] },
  },
  // The "Custom block" starting point: one input and one output.
  block: {
    name: 'Custom block', prefix: 'U', title: 'Block',
    pins: { left: ['IN'], right: ['OUT'], top: [], bottom: [] },
  },
};

/**
 * One drawn pin of a block, in block-local coordinates (origin = top-left of the box).
 * (x,y) is the outer end where wires connect, (ix,iy) where the pin meets the box edge,
 * and side/idx say which list it came from (idx counts gaps too, so edits map back correctly).
 */
export type BlockPin = { x: number; y: number; ix: number; iy: number; name: string; side: 'l' | 'r' | 't' | 'b'; idx: number };

/**
 * Work out a block's size and where its pins go.
 * Width fits the left labels + title + right labels (and top/bottom pins); height fits the longest
 * side. Pins are 20 units apart and stick out 20 units, so their ends land on the grid.
 * A user-set width/height (c.w / c.h) can only make the block bigger, never smaller than it needs.
 */
export function blockLayout(c: Comp) {
  const p = c.pins || { left: [], right: [], top: [], bottom: [] };
  // Width of the longest pin name in a list.
  const maxW = (a: string[]) => a.reduce((m, s) => Math.max(m, textW(s, 10)), 0);
  const lw = p.left.some(Boolean) ? maxW(p.left) + 8 : 0;
  const rw = p.right.some(Boolean) ? maxW(p.right) + 8 : 0;
  const titleW = textW(c.value, 11);
  // Top/bottom pins are spaced wide enough for their horizontal labels.
  const tbPitch = Math.max(20, ceil20(Math.max(maxW(p.top), maxW(p.bottom)) + 8));
  const tbCount = Math.max(p.top.length, p.bottom.length);
  // Extra room inside the box for top/bottom pin labels.
  const topPad = p.top.length ? 20 : 0;
  const botPad = p.bottom.length ? 20 : 0;
  const rows = Math.max(p.left.length, p.right.length, 1);
  const w = ceil20(Math.max(lw + rw + titleW + 24, tbCount * tbPitch + 20, 60, c.w || 0));
  const h = Math.max(topPad + botPad + rows * 20 + 20, ceil20(c.h || 0));
  const pins: BlockPin[] = [];
  // Left and right pins run down the sides; empty names are gaps (no pin drawn).
  p.left.forEach((n, i) => {
    const y = topPad + 20 + i * 20;
    if (n) pins.push({ x: -20, y, ix: 0, iy: y, name: n, side: 'l', idx: i });
  });
  p.right.forEach((n, i) => {
    const y = topPad + 20 + i * 20;
    if (n) pins.push({ x: w + 20, y, ix: w, iy: y, name: n, side: 'r', idx: i });
  });
  // Top/bottom pins are centred along the edge.
  const tb = (arr: string[], side: 't' | 'b') => {
    const x0 = (w - (arr.length - 1) * tbPitch) / 2;
    arr.forEach((n, i) => {
      const x = x0 + i * tbPitch;
      if (!n) return;
      if (side === 't') pins.push({ x, y: -20, ix: x, iy: 0, name: n, side, idx: i });
      else pins.push({ x, y: h + 20, ix: x, iy: h, name: n, side, idx: i });
    });
  };
  tb(p.top, 't');
  tb(p.bottom, 'b');
  // Bounding box including pin stubs and the reference label above the box.
  const box: Box = [
    pins.some((q) => q.side === 'l') ? -20 : 0,
    p.top.length ? -32 : -16,
    pins.some((q) => q.side === 'r') ? w + 20 : w,
    pins.some((q) => q.side === 'b') ? h + 20 : h,
  ];
  // refY: where the reference (U1...) sits; higher up if there are top pins in the way.
  return { w, h, pins, refY: p.top.length ? -24 : -5, box };
}

/* ---------- model helpers used by the editor ---------- */

/** The symbol definition for a type, if it is a standard symbol. */
export function defOf(type: string): SymDef | undefined {
  return SYMS[type];
}
/** The reference prefix for a part: from its symbol, or for blocks from the letters of its current ref. */
export function prefixOf(c: Comp): string {
  if (c.type === 'block') return (c.ref.match(/^[A-Za-z_]+/) || [''])[0];
  return SYMS[c.type]?.prefix ?? '';
}
/** Can this part be rotated with R? Blocks, rectangles, lines, images and some symbols cannot. */
export function isRotatable(c: Comp) {
  if (c.type === 'block' || c.type === 'rect' || c.type === 'line' || c.type === 'image') return false;
  return SYMS[c.type]?.rotatable !== false;
}
/** A symbol's unrotated bounding box for this particular component. */
function symBox(d: SymDef, c: Comp): Box {
  return typeof d.bbox === 'function' ? d.bbox(c) : d.bbox;
}

/** World positions of a component's pins (where wires connect), after rotation. */
export function compPins(c: Comp): { x: number; y: number; name?: string }[] {
  if (c.type === 'rect' || c.type === 'line' || c.type === 'image') return [];
  if (c.type === 'block') {
    return blockLayout(c).pins.map((p) => ({ x: c.x + p.x, y: c.y + p.y, name: p.name }));
  }
  const d = SYMS[c.type];
  if (!d) return [];
  return d.pins.map((p) => {
    const r = rotPt(p, c.rot);
    return { x: c.x + r.x, y: c.y + r.y };
  });
}

/** World-space bounding box of a component (body and pins; labels approximated). Used for selection and fit. */
export function compBox(c: Comp): Box {
  if (c.type === 'rect' || c.type === 'image' || c.type === 'line') {
    const xs = [c.x, c.x + (c.w || 0)], ys = [c.y, c.y + (c.h || 0)];
    // Lines also stretch the box to cover their bend points.
    if (c.type === 'line') (c.bends || []).forEach((b) => { xs.push(c.x + b.x); ys.push(c.y + b.y); });
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  if (c.type === 'block') {
    const b = blockLayout(c).box;
    return [c.x + b[0], c.y + b[1], c.x + b[2], c.y + b[3]];
  }
  const d = SYMS[c.type];
  if (!d) return [c.x, c.y, c.x, c.y];
  const b = rotBox(symBox(d, c), c.rot);
  return [c.x + b[0], c.y + b[1], c.x + b[2], c.y + b[3]];
}

/** The next free reference for a prefix, e.g. "R4" when R1-R3 exist. */
export function nextRef(doc: Doc, prefix: string): string {
  if (!prefix) return '';
  const re = new RegExp('^' + prefix + '(\\d+)$');
  let max = 0;
  for (const c of doc.comps) {
    const m = c.ref.match(re);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return prefix + (max + 1);
}

/** A fresh template for a palette item (no id or position yet). "line" and "arrow" both make lines. */
export function makeComp(type: string): Comp {
  if (type === 'line' || type === 'arrow')
    return { id: '', type: 'line', x: 0, y: 0, rot: 0, ref: '', value: '', w: 100, h: 0, stroke: 1.5, arrow: type === 'arrow' ? 'end' : 'none' };
  if (type === 'rect') return { id: '', type: 'rect', x: 0, y: 0, rot: 0, ref: '', value: '', w: 160, h: 100, size: 12 };
  const b = BLOCKS[type];
  if (b) {
    return {
      id: '', type: 'block', x: 0, y: 0, rot: 0, ref: b.prefix, value: b.title,
      pins: {
        left: [...b.pins.left], right: [...b.pins.right],
        top: [...b.pins.top], bottom: [...b.pins.bottom],
      },
    };
  }
  const d = SYMS[type];
  return { id: '', type, x: 0, y: 0, rot: 0, ref: d?.prefix ?? '', value: d?.value ?? '' };
}

/**
 * Place a template at point p: symbols put their origin there; blocks, rectangles and images are
 * centred on p (rounded so they stay on the grid); lines are centred too.
 */
export function positioned(tpl: Comp, p: Pt): Comp {
  if (tpl.type === 'line') return { ...tpl, x: p.x - Math.round((tpl.w || 0) / 20) * 10, y: p.y - Math.round((tpl.h || 0) / 20) * 10 };
  if (tpl.type === 'image') return { ...tpl, x: Math.round(p.x - (tpl.w || 0) / 2), y: Math.round(p.y - (tpl.h || 0) / 2) };
  if (tpl.type === 'rect') return { ...tpl, x: p.x - Math.round((tpl.w || 0) / 20) * 10, y: p.y - Math.round((tpl.h || 0) / 20) * 10 };
  if (tpl.type === 'block') {
    const lo = blockLayout(tpl);
    return { ...tpl, x: p.x - lo.w / 2, y: p.y - Math.round(lo.h / 40) * 20 };
  }
  return { ...tpl, x: p.x, y: p.y };
}

/* ---------- rendering ---------- */

/** Draws a block: white box, pin stubs with names inside, the title in the middle and the ref above. */
function BlockView({ c }: { c: Comp }) {
  const lo = blockLayout(c);
  return (
    <g data-kind="comp" data-id={c.id} transform={`translate(${c.x} ${c.y})`} color={c.color || '#000'}>
      <rect x={0} y={0} width={lo.w} height={lo.h} fill="#fff" stroke="currentColor" strokeWidth={1.5} />
      {lo.pins.map((p, i) => (
        <g key={i}>
          <line x1={p.ix} y1={p.iy} x2={p.x} y2={p.y} stroke="currentColor" strokeWidth={1.5} />
          {(() => {
            const s = pinLabelSpot(lo, p);
            return T(s.x, s.y, p.name, s.anchor, 10, `pin:${SIDE[p.side]}:${p.idx}`);
          })()}
        </g>
      ))}
      {T(lo.w / 2, lo.h / 2 + 4, c.value, 'middle', 11, 'value')}
      {T(0, lo.refY, c.ref, 'start', 11, 'ref')}
    </g>
  );
}

// Maps a pin side letter to its BlockPins list name.
const SIDE = { l: 'left', r: 'right', t: 'top', b: 'bottom' } as const;
type Anchor = 'start' | 'middle' | 'end';
type Lo = ReturnType<typeof blockLayout>;

/** Where a block pin's name is written, inside the box next to the pin. */
function pinLabelSpot(lo: Lo, p: BlockPin): { x: number; y: number; anchor: Anchor } {
  if (p.side === 'l') return { x: 5, y: p.y + 3.5, anchor: 'start' };
  if (p.side === 'r') return { x: lo.w - 5, y: p.y + 3.5, anchor: 'end' };
  if (p.side === 't') return { x: p.x, y: 13, anchor: 'middle' };
  return { x: p.x, y: lo.h - 5, anchor: 'middle' };
}

/** A hollow rectangle with an optional label in its top-left corner. Only the border is clickable. */
function RectView({ c }: { c: Comp }) {
  const w = c.w || 0, h = c.h || 0, z = c.size || 12;
  return (
    <g data-kind="comp" data-id={c.id} transform={`translate(${c.x} ${c.y})`} color={c.color || '#000'}>
      <rect className="hit" x={0} y={0} width={w} height={h} fill="none" stroke="currentColor" strokeOpacity={0} strokeWidth={9} />
      <rect x={0} y={0} width={w} height={h} fill="none" stroke="currentColor" strokeWidth={1.5}
        strokeDasharray={c.dashed ? '6 4' : undefined} />
      {T(6, 6 + z, c.value, 'start', z, 'value')}
    </g>
  );
}

/** All points of a line relative to its start: start, bends..., end. */
export function linePts(c: Comp): Pt[] {
  return [{ x: 0, y: 0 }, ...(c.bends || []), { x: c.w || 0, y: c.h || 0 }];
}

/**
 * A free line or arrow (not an electrical wire). Arrowheads point along the first/last segment,
 * and the line is shortened slightly under each head so it doesn't poke through the tip.
 * A wide invisible copy of the line makes it easy to click.
 */
function LineView({ c }: { c: Comp }) {
  const pts = linePts(c).map((q) => ({ ...q }));
  const n = pts.length;
  const sw = c.stroke || 1.5;
  const hs = 5 + sw * 2.5;
  const a = c.arrow || 'none';
  const unit = (from: Pt, to: Pt) => {
    const l = Math.hypot(to.x - from.x, to.y - from.y) || 1;
    return { x: (to.x - from.x) / l, y: (to.y - from.y) / l };
  };
  // Direction at the end, and at the start (pointing outwards).
  const ue = unit(pts[n - 2], pts[n - 1]);
  const us = unit(pts[1], pts[0]);
  const atStart = a === 'start' || a === 'both', atEnd = a === 'end' || a === 'both';
  const tipS = { ...pts[0] }, tipE = { ...pts[n - 1] };
  if (atStart) { pts[0] = { x: pts[0].x - us.x * hs * 0.7, y: pts[0].y - us.y * hs * 0.7 }; }
  if (atEnd) { pts[n - 1] = { x: pts[n - 1].x - ue.x * hs * 0.7, y: pts[n - 1].y - ue.y * hs * 0.7 }; }
  const str = (ps: Pt[]) => ps.map((q) => `${q.x},${q.y}`).join(' ');
  return (
    <g data-kind="comp" data-id={c.id} transform={`translate(${c.x} ${c.y})`} color={c.color || '#000'}>
      <polyline className="hit" points={str(linePts(c))} fill="none" stroke="currentColor" strokeOpacity={0} strokeWidth={10} />
      <polyline points={str(pts)} fill="none" stroke="currentColor" strokeWidth={sw} strokeLinejoin="round"
        strokeDasharray={c.dashed ? `${sw * 4} ${sw * 3}` : undefined} />
      {atEnd && head(tipE.x, tipE.y, ue.x, ue.y, hs)}
      {atStart && head(tipS.x, tipS.y, us.x, us.y, hs)}
    </g>
  );
}

/** An inserted picture, optionally grayscale and with a border. */
function ImageView({ c }: { c: Comp }) {
  const w = c.w || 0, h = c.h || 0;
  return (
    <g data-kind="comp" data-id={c.id} transform={`translate(${c.x} ${c.y})`} color={c.color || '#000'}>
      <image href={c.src} x={0} y={0} width={w} height={h} preserveAspectRatio="none"
        style={c.gray ? { filter: 'grayscale(1)' } : undefined} />
      {c.border && <rect x={0} y={0} width={w} height={h} fill="none" stroke="currentColor" strokeWidth={1.5} />}
    </g>
  );
}

/**
 * Where a symbol's reference and value labels go: stacked above it when the (rotated) symbol is
 * wider than tall, otherwise to its right. Both slots are always computed so an empty value can
 * still be edited in place.
 */
function labelSpots(c: Comp, d: SymDef): Record<'ref' | 'value', { x: number; y: number; anchor: Anchor }> {
  const b = rotBox(symBox(d, c), c.rot);
  const horiz = b[2] - b[0] >= b[3] - b[1];
  // A part with only a ref (e.g. a switch) keeps the ref close to the body.
  const both = !!c.value || !c.ref;
  if (horiz) {
    const cx = (b[0] + b[2]) / 2;
    return {
      ref: { x: cx, y: b[1] - 4 - (both ? 12 : 0), anchor: 'middle' },
      value: { x: cx, y: b[1] - 4, anchor: 'middle' },
    };
  }
  const cy = (b[1] + b[3]) / 2 + 4;
  return {
    ref: { x: b[2] + 5, y: cy - (both ? 6 : 0), anchor: 'start' },
    value: { x: b[2] + 5, y: cy + (both ? 6 : 0), anchor: 'start' },
  };
}

// Where to put the in-place text editor: position, alignment, font size, and whether Enter adds lines.
export type Spot = { x: number; y: number; anchor: Anchor; size: number; multiline: boolean };

/**
 * Where a component's editable text field sits on the sheet (world coordinates), or null if that
 * field can't be edited in place. Fields: "ref", "value", or "pin:<side>:<index>" for block pins.
 */
export function editSpot(c: Comp, field: string): Spot | null {
  const at = (x: number, y: number, anchor: Anchor, size: number, multiline = false): Spot => ({
    x: c.x + x, y: c.y + y, anchor, size, multiline,
  });
  if (c.type === 'rect') return at(6, 6 + (c.size || 12), 'start', c.size || 12, true);
  if (c.type === 'block') {
    const lo = blockLayout(c);
    if (field === 'value') return at(lo.w / 2, lo.h / 2 + 4, 'middle', 11);
    if (field === 'ref') return at(0, lo.refY, 'start', 11);
    const m = field.match(/^pin:(\w+):(\d+)$/);
    if (m) {
      const p = lo.pins.find((q) => SIDE[q.side] === m[1] && q.idx === Number(m[2]));
      if (!p) return null;
      const s = pinLabelSpot(lo, p);
      return at(s.x, s.y, s.anchor, 10);
    }
    return null;
  }
  const d = SYMS[c.type];
  if (!d) return null;
  if (c.type === 'text') return at(0, 0, 'start', c.size || 12, true);
  if (c.type === 'netlabel') return at(2, -4, 'start', 11);
  if (c.type === 'power') return at(0, -14, 'middle', 11);
  if (d.labels === false) return null;
  if (field !== 'ref' && field !== 'value') return null;
  const s = labelSpots(c, d)[field];
  return at(s.x, s.y, s.anchor, 11);
}

/** Read a text field by name ("ref", "value" or "pin:<side>:<index>"). */
export function getField(c: Comp, field: string): string {
  if (field === 'ref') return c.ref;
  if (field === 'value') return c.value;
  const m = field.match(/^pin:(\w+):(\d+)$/);
  if (m && c.pins) return c.pins[m[1] as keyof BlockPins]?.[Number(m[2])] ?? '';
  return '';
}
/** Return a copy of the component with a text field changed. */
export function setField(c: Comp, field: string, v: string): Comp {
  if (field === 'ref') return { ...c, ref: v };
  if (field === 'value') return { ...c, value: v };
  const m = field.match(/^pin:(\w+):(\d+)$/);
  if (m && c.pins) {
    const k = m[1] as keyof BlockPins;
    const arr = [...c.pins[k]];
    arr[Number(m[2])] = v.trim();
    return { ...c, pins: { ...c.pins, [k]: arr } };
  }
  return c;
}

/**
 * Draws any component. Standard symbols get: an invisible hit box (for clicking), the symbol body
 * rotated in place, and ref/value labels that stay upright. Other types use their own view.
 */
export function CompView({ c }: { c: Comp }) {
  if (c.type === 'block') return <BlockView c={c} />;
  if (c.type === 'rect') return <RectView c={c} />;
  if (c.type === 'line') return <LineView c={c} />;
  if (c.type === 'image') return <ImageView c={c} />;
  const d = SYMS[c.type];
  if (!d) return null;
  const b = rotBox(symBox(d, c), c.rot);
  let labels: React.ReactNode = null;
  if (d.labels !== false) {
    const s = labelSpots(c, d);
    labels = (
      <>
        {T(s.ref.x, s.ref.y, c.ref, s.ref.anchor, 11, 'ref')}
        {T(s.value.x, s.value.y, c.value, s.value.anchor, 11, 'value')}
      </>
    );
  }
  return (
    <g data-kind="comp" data-id={c.id} transform={`translate(${c.x} ${c.y})`} color={c.color || '#000'}>
      <rect
        className="hit"
        x={b[0] - 3}
        y={b[1] - 3}
        width={b[2] - b[0] + 6}
        height={b[3] - b[1] + 6}
        fill="#fff"
        fillOpacity={0}
        stroke="none"
      />
      <g
        transform={c.rot ? `rotate(${c.rot})` : undefined}
        stroke="currentColor"
        strokeWidth={1.5}
        fill="none"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {d.body(c)}
      </g>
      {labels}
    </g>
  );
}

/* ---------- palette ---------- */

/** The small picture next to each palette item: the real symbol scaled down, or a generic icon. */
export function Icon({ type }: { type: string }) {
  if (type === 'line' || type === 'arrow') {
    return (
      <svg color="#000" width={44} height={30} viewBox="0 0 44 30" aria-hidden>
        <line x1={7} y1={24} x2={type === 'arrow' ? 33 : 37} y2={type === 'arrow' ? 9 : 6} stroke="currentColor" strokeWidth={1.6} />
        {type === 'arrow' && head(37, 6, 30, -18, 8)}
      </svg>
    );
  }
  if (type === 'image') {
    return (
      <svg color="#000" width={44} height={30} viewBox="0 0 44 30" aria-hidden>
        <g stroke="currentColor" strokeWidth={1.4} fill="none">
          <rect x={6} y={4} width={32} height={22} />
          <polyline points="6,24 16,14 23,20 28,15 38,24" />
          <circle cx={30} cy={10} r={2.5} />
        </g>
      </svg>
    );
  }
  if (type === 'rect') {
    return (
      <svg color="#000" width={44} height={30} viewBox="0 0 44 30" aria-hidden>
        <rect x={6} y={5} width={32} height={20} fill="none" stroke="currentColor" strokeWidth={1.4} />
      </svg>
    );
  }
  if (BLOCKS[type]) {
    return (
      <svg color="#000" width={44} height={30} viewBox="0 0 44 30" aria-hidden>
        <g stroke="currentColor" strokeWidth={1.2} fill="none">
          <rect x={10} y={3} width={24} height={24} fill="#fff" />
          {[9, 15, 21].map((y) => (
            <React.Fragment key={y}>
              <line x1={4} y1={y} x2={10} y2={y} />
              <line x1={34} y1={y} x2={40} y2={y} />
            </React.Fragment>
          ))}
        </g>
      </svg>
    );
  }
  const d = SYMS[type];
  if (!d) return null;
  const c = makeComp(type);
  const b = symBox(d, c);
  const pad = 3;
  return (
    <svg
      color="#000"
      width={44}
      height={30}
      viewBox={`${b[0] - pad} ${b[1] - pad} ${b[2] - b[0] + pad * 2} ${b[3] - b[1] + pad * 2}`}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden
    >
      <g stroke="currentColor" strokeWidth={1.8} fill="none" strokeLinecap="round" strokeLinejoin="round">
        {d.body(c)}
      </g>
    </svg>
  );
}

/**
 * Palette contents: standard symbols grouped by category (in definition order), then the blocks,
 * then the annotation tools.
 */
export const PALETTE: { cat: string; items: { type: string; name: string }[] }[] = (() => {
  const cats: string[] = [];
  const map: Record<string, { type: string; name: string }[]> = {};
  for (const [type, d] of Object.entries(SYMS)) {
    if (!map[d.cat]) {
      map[d.cat] = [];
      cats.push(d.cat);
    }
    map[d.cat].push({ type, name: d.name });
  }
  const out = cats.filter((c) => c !== 'Annotate').map((cat) => ({ cat, items: map[cat] }));
  out.push({ cat: 'Modules & ICs', items: Object.entries(BLOCKS).map(([type, b]) => ({ type, name: b.name })) });
  out.push({
    cat: 'Annotate',
    items: [
      { type: 'text', name: 'Text' },
      { type: 'rect', name: 'Rectangle' },
      { type: 'line', name: 'Line' },
      { type: 'arrow', name: 'Arrow' },
      { type: 'image', name: 'Image' },
      { type: 'netlabel', name: 'Net label' },
    ],
  });
  return out;
})();
