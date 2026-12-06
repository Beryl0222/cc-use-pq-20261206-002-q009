import { demand, inside, integer, type Backend, type FrameSet, type Policy, type Rectangle } from '../acquisition/stack.js';
import { compileFocus, focusResponse, roundReading } from '../operators/focus.js';
import { correctPlane, makeCorrection, reasonNames } from '../radiometry/correct.js';
import { isolate } from '../particles/footprints.js';
import { reconcile } from '../particles/depth.js';

export interface MapRequest {
  field: string;
  box: Rectangle;
  plane: string;
}

function checkBox(outer: Rectangle, box: Rectangle): void {
  for (const index of [box.left, box.right, box.top, box.bottom]) {
    integer(index, 'box', 0, 1024);
  }
  demand(box.left < box.right && box.top < box.bottom, 'box', '区间起止不合法');
  demand(inside(outer, box.left, box.top) && inside(outer, box.right - 1, box.bottom - 1),
    'box', '窗口超出观察区');
  demand((box.right - box.left) * (box.bottom - box.top) <= 16_384, 'box', '一次只可读回 16384 个像素');
}

interface PixelRun {
  from: number;
  to: number;
  value: string;
}

function runs(row: string[], offset: number): PixelRun[] {
  const result: PixelRun[] = [];
  for (let i = 0; i < row.length; i++) {
    const value = row[i];
    const last = result[result.length - 1];
    if (last?.value === value) last.to = offset + i + 1;
    else result.push({ from: offset + i, to: offset + i + 1, value });
  }
  return result;
}

export function annotationMap(capture: FrameSet, policy: Policy, backend: Backend, request: MapRequest) {
  const field = capture.fields.find(field => field.id === request.field);
  const position = field?.planes.findIndex(plane => plane.id === request.plane) ?? -1;
  demand(field && position >= 0, 'plane', '找不到该视场和焦面');
  checkBox(field.analysis, request.box);
  const plan = compileFocus(capture.sensor.width, capture.sensor.height, policy, backend);
  const correction = makeCorrection(capture.sensor, policy);
  const corrected = field.planes.map(plane => correctPlane(capture.sensor, plane, correction, policy));
  const maps = corrected.map(plane => focusResponse(plane, plan));
  const footprints = maps.map(map => isolate(map, field.analysis, policy));
  const depth = reconcile(field.id, footprints, maps, capture.sensor.pitchMicrons, policy);
  const selected = maps[position];
  const source = corrected[position];
  const ownership = new Map<number, string>();
  const particleByNode = new Map<string, { id: string; status: string }>();
  for (const group of depth.particles) {
    for (const view of group.views) {
      if (view.plane === request.plane) particleByNode.set(view.key, group);
    }
  }
  for (const view of footprints[position].entries) {
    const parent = particleByNode.get(view.key);
    if (!parent) continue;
    for (const pixel of view.pixels) ownership.set(pixel, parent.status + ':' + parent.id);
  }
  const lines = [];
  let invalid = 0;
  let annotated = 0;
  let responseMass = 0;
  const { left, top, right, bottom } = request.box;
  for (let y = top; y < bottom; y++) {
    const values: string[] = [];
    for (let x = left; x < right; x++) {
      const index = y * selected.width + x;
      const owner = ownership.get(index);
      if (!selected.valid[index]) {
        invalid++;
        values.push(source.rejected[index] ? 'missing:' + reasonNames[source.rejected[index]] : 'kernel-support');
      } else if (owner) {
        annotated++;
        responseMass += selected.values[index];
        values.push(owner);
      } else {
        values.push('background');
      }
    }
    lines.push({ y, runs: runs(values, left) });
  }
  return { field: field.id, plane: selected.plane, box: request.box, lines,
    invalid, annotated, responseMass: roundReading(responseMass), withheld: depth.withheld };
}
