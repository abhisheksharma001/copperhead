/**
 * Tiny schematics written as text, for connectivity tests: one-pin parts that
 * connect exactly where they stand, on a grid of 2.54 mm.
 */

const G = 2.54;
export const ROOT_UUID = '11111111-1111-1111-1111-111111111111';
const FX = '(effects (font (size 1.27 1.27)))';

let serial = 0;
/** Not derived from position, as in KiCad: moving a thing keeps its uuid only if the test passes it. */
export const uuid = (): string => `22222222-2222-2222-2222-${String(++serial).padStart(12, '0')}`;

export interface PartOptions {
  id?: string;
  value?: string;
  lib?: string;
  rot?: number;
  mirror?: 'x' | 'y';
  fields?: Record<string, string>;
  dnp?: boolean;
  /** Reference in each instance of the sheet, by instance path below the root. */
  refs?: Record<string, string>;
}

export function part(ref: string, x: number, y: number, o: PartOptions = {}): string {
  const refs = o.refs ?? { '': ref };
  const paths = Object.entries(refs).map(([p, r]) => `(path "/${ROOT_UUID}${p}" (reference "${r}") (unit 1))`);
  const fields = Object.entries({ Value: o.value ?? 'P', ...o.fields });
  return `(symbol (lib_id "${o.lib ?? 'T:P'}") (at ${x * G} ${y * G} ${o.rot ?? 0}) ${o.mirror ? `(mirror ${o.mirror})` : ''} (unit 1)
 (in_bom yes) (on_board yes) (dnp ${o.dnp ? 'yes' : 'no'}) (uuid "${o.id ?? uuid()}")
 (property "Reference" "${ref}" (at 0 0 0) ${FX})
 ${fields.map(([k, v]) => `(property "${k}" "${v}" (at 0 0 0) ${FX})`).join('\n ')}
 (instances (project "" ${paths.join(' ')})))`;
}

export const power = (net: string, x: number, y: number): string => part(`#PWR${++serial}`, x, y, { lib: 'T:PWR', value: net });
export const flag = (x: number, y: number): string => part(`#FLG${++serial}`, x, y, { lib: 'T:PWR_FLAG', value: 'PWR_FLAG' });

const line = (kind: string, x1: number, y1: number, x2: number, y2: number): string =>
  `(${kind} (pts (xy ${x1 * G} ${y1 * G}) (xy ${x2 * G} ${y2 * G})) (stroke (width 0) (type default)) (uuid "${uuid()}"))`;
export const wire = (x1: number, y1: number, x2: number, y2: number): string => line('wire', x1, y1, x2, y2);
export const bus = (x1: number, y1: number, x2: number, y2: number): string => line('bus', x1, y1, x2, y2);
/** From a bus at (x, y) to a wire one step right and down. */
export const entry = (x: number, y: number): string =>
  `(bus_entry (at ${x * G} ${y * G}) (size ${G} ${G}) (stroke (width 0) (type default)) (uuid "${uuid()}"))`;
export const junction = (x: number, y: number): string =>
  `(junction (at ${x * G} ${y * G}) (diameter 0) (color 0 0 0 0) (uuid "${uuid()}"))`;

export const label = (name: string, x: number, y: number): string => `(label "${name}" (at ${x * G} ${y * G} 0) ${FX} (uuid "${uuid()}"))`;
export const glabel = (name: string, x: number, y: number): string =>
  `(global_label "${name}" (shape input) (at ${x * G} ${y * G} 0) ${FX} (uuid "${uuid()}"))`;
export const hlabel = (name: string, x: number, y: number): string =>
  `(hierarchical_label "${name}" (shape input) (at ${x * G} ${y * G} 0) ${FX} (uuid "${uuid()}"))`;

export function sheet(name: string, file: string, id: string, pins: Array<[string, number, number]>, page = '2'): string {
  const at = pins[0] ? `${pins[0][1] * G} ${pins[0][2] * G}` : '0 0';
  return `(sheet (at ${at}) (size 25.4 25.4) (stroke (width 0) (type solid)) (fill (color 0 0 0 0)) (uuid "${id}")
 (property "Sheetname" "${name}" (at 0 0 0) ${FX})
 (property "Sheetfile" "${file}" (at 0 0 0) ${FX})
 ${pins.map(([p, x, y]) => `(pin "${p}" input (at ${x * G} ${y * G} 180) ${FX} (uuid "${uuid()}"))`).join('\n ')}
 (instances (project "" (path "/${ROOT_UUID}" (page "${page}")))))`;
}

const lib = (name: string, unit: string, extra: string, pins: string): string =>
  `(symbol "T:${name}" ${extra} (in_bom yes) (on_board yes) (property "Reference" "U" (at 0 0 0) ${FX}) (property "Value" "${name}" (at 0 0 0) ${FX})
 (symbol "${unit}" ${pins}))`;
const pin = (type: string, x: number, y: number, name: string, number: string, hide = ''): string =>
  `(pin ${type} line (at ${x * G} ${y * G} 0) (length 0) ${hide} (name "${name}" ${FX}) (number "${number}" ${FX}))`;

/** `T:P` has one pin on its anchor; `T:L` has pin 1 two right and one up of it, and pin 2 one left and two down. */
export function schematic(items: string[], id = ROOT_UUID): string {
  return `(kicad_sch (version 20231120) (generator "copperhead-test") (uuid "${id}") (paper "A4")
(lib_symbols
${lib('P', 'P_1_1', '', pin('passive', 0, 0, 'A', '1'))}
${lib('L', 'L_1_1', '', `${pin('passive', 2, 1, 'A', '1')} ${pin('passive', -1, -2, 'B', '2')}`)}
${lib('PWR', 'PWR_1_1', '(power)', pin('power_in', 0, 0, '', '1'))}
${lib('PWR_FLAG', 'PWR_FLAG_0_0', '(power)', pin('power_out', 0, 0, 'pwr', '1'))}
${lib('HID', 'HID_1_1', '', pin('power_in', 0, 0, 'VCC', '1', 'hide'))}
)
${items.join('\n')}
(sheet_instances (path "/" (page "1"))))
`;
}
