import { parsePolicy, parseStack, type Field, type FrameSet, type Plane, type Policy } from '../src/acquisition/stack.js';
import type { Response } from '../src/operators/focus.js';
import type { Particle } from '../src/particles/depth.js';

export const width = 19;
export const height = 17;
export const indexOf = (x: number, y: number) => y * width + x;

export function plane(id: string, zMicrons: number, amount: number, exposure = 1, x = 9, y = 8): Plane {
  const pixels = Array.from({ length: width * height }, (_, index) => {
    const dx = Math.abs(index % width - x);
    const dy = Math.abs(Math.floor(index / width) - y);
    const intensity = dx === 0 && dy === 0 ? amount : dx <= 1 && dy <= 1 ? amount * 0.86 : 0;
    return Math.round(40 + exposure * (1000 - intensity));
  });
  return { id, zMicrons, exposure, pixels };
}

export function field(id = 'a', center = 860): Field {
  return { id, analysis: { left: 0, top: 0, right: width, bottom: height },
    planes: [plane('upper', 40, 400), plane('lower', -40, 380), plane('focus', 0, center)] };
}

export function scan(id = 'capture-a', fields = [field()]): FrameSet {
  const size = width * height;
  return {
    schema: 1, id,
    sensor: { width, height, pitchMicrons: 3, saturation: 4095,
      dark: new Array<number>(size).fill(40), flat: new Array<number>(size).fill(1040) },
    fields,
  };
}

export function blank(id: string): FrameSet {
  const capture = scan(id);
  for (const plane of capture.fields[0].planes) plane.pixels.fill(1040);
  return capture;
}

export function policy(overrides: Partial<Policy> = {}): Policy {
  return parsePolicy({ minResponse: 0.055, ...overrides });
}

export function regularMap(id: string, z: number, values: [number, number, number][]): Response {
  const map = { plane: id, zMicrons: z, width, height, values: new Float64Array(width * height),
    support: new Float64Array(width * height).fill(1), valid: new Uint8Array(width * height).fill(1),
    work: { taps: 0, centers: width * height, intermediates: 0 } };
  for (const [x, y, val] of values) map.values[indexOf(x, y)] = val;
  return map;
}

export function measuredMark(id: string, x: number, zMicrons: number, y = 5): Particle {
  const peak = { x, y, value: 1, support: 1 };
  const shape = { area: 3, mass: 3, centerX: x, centerY: y, elongation: 1, orientation: 0,
    box: { left: x, right: x + 1, top: y, bottom: y + 1 } };
  const representative = { key: id, plane: 'focus', zMicrons, peak, shape, incomplete: false, edge: false };
  return { id, links: [], views: [representative], reasons: [], representative,
    status: 'measured', depthMicrons: zMicrons, areaMicrons2: 27, diameterMicrons: 5.4, shape: 'compact' };
}

export function parsed(capture = scan()): FrameSet {
  return parseStack(capture);
}
