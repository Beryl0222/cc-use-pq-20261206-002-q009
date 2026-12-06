import { demand, integer, type Field, type FrameSet, type Policy, type Rectangle } from '../acquisition/stack.js';
import { roundReading } from '../operators/focus.js';
import { correctPlane, makeCorrection, Missing, reasonNames } from './correct.js';

interface RegionIssue {
  reason: (typeof reasonNames)[number];
  pixels: number;
  box: Rectangle;
  touchesOuterEdge: boolean;
}

interface Run {
  start: number;
  stop: number;
  reason: Missing;
  row: number;
}

function segments(mask: Uint8Array, width: number, region: Rectangle): Run[] {
  const runs: Run[] = [];
  for (let y = region.top; y < region.bottom; y++) {
    let x = region.left;
    while (x < region.right) {
      const reason = mask[y * width + x];
      if (reason === Missing.Present) {
        x++;
        continue;
      }
      const start = x++;
      while (x < region.right && mask[y * width + x] === reason) x++;
      runs.push({ row: y, start, stop: x, reason });
    }
  }
  return runs;
}

class Regions {
  private readonly parents: number[] = [];
  private readonly weights: number[] = [];

  add(): void {
    this.parents.push(this.parents.length);
    this.weights.push(1);
  }

  root(index: number): number {
    let root = index;
    while (root !== this.parents[root]) root = this.parents[root];
    while (index !== root) {
      const parent = this.parents[index];
      this.parents[index] = root;
      index = parent;
    }
    return root;
  }

  merge(a: number, b: number): void {
    let parent = this.root(a);
    let child = this.root(b);
    if (parent === child) return;
    if (this.weights[parent] < this.weights[child]) [parent, child] = [child, parent];
    this.parents[child] = parent;
    this.weights[parent] += this.weights[child];
  }
}

function rowsByIndex(runs: Run[], region: Rectangle): number[][] {
  const indices: number[][] = Array.from({ length: region.bottom - region.top }, () => []);
  runs.forEach((run, i) => indices[run.row - region.top].push(i));
  return indices;
}

function joinRows(before: number[], after: number[], regions: Regions, runs: Run[]): void {
  let left = 0;
  let right = 0;
  while (left < before.length && right < after.length) {
    const a = runs[before[left]];
    const b = runs[after[right]];
    if (a.start < b.stop && a.stop > b.start && a.reason === b.reason) {
      regions.merge(before[left], after[right]);
    }
    if (a.stop <= b.stop) left++;
    else right++;
  }
}

function expandBox(box: Rectangle, run: Run): Rectangle {
  return { left: Math.min(box.left, run.start), top: Math.min(box.top, run.row),
    right: Math.max(box.right, run.stop), bottom: Math.max(box.bottom, run.row + 1) };
}

export function badRegions(mask: Uint8Array, width: number, region: Rectangle): RegionIssue[] {
  const runs = segments(mask, width, region);
  const regions = new Regions();
  runs.forEach(() => regions.add());
  const rows = rowsByIndex(runs, region);
  for (let i = 1; i < rows.length; i++) joinRows(rows[i - 1], rows[i], regions, runs);
  const grouped = new Map<number, RegionIssue>();
  runs.forEach((run, i) => {
    const root = regions.root(i);
    const touchesOuterEdge = run.start === region.left || run.stop === region.right
      || run.row === region.top || run.row + 1 === region.bottom;
    const current = grouped.get(root);
    if (current) {
      current.pixels += run.stop - run.start;
      current.box = expandBox(current.box, run);
      current.touchesOuterEdge ||= touchesOuterEdge;
    } else {
      grouped.set(root, { reason: reasonNames[run.reason], pixels: run.stop - run.start,
        box: { left: run.start, top: run.row, right: run.stop, bottom: run.row + 1 }, touchesOuterEdge });
    }
  });
  return [...grouped.values()].sort((a, b) => b.pixels - a.pixels || a.box.top - b.box.top || a.box.left - b.box.left);
}

function sampleQuantiles(signal: Float64Array, rejected: Uint8Array, width: number, region: Rectangle) {
  const population: number[] = [];
  for (let y = region.top; y < region.bottom; y++) {
    for (let x = region.left; x < region.right; x++) {
      const index = y * width + x;
      if (!rejected[index]) population.push(signal[index]);
    }
  }
  if (!population.length) return null;
  population.sort((a, b) => a - b);
  const quantile = (at: number) => roundReading(population[Math.floor(at * (population.length - 1))]);
  return { low: quantile(0.1), middle: quantile(0.5), high: quantile(0.9) };
}

function usableCount(mask: Uint8Array, region: Rectangle, width: number): number {
  let usable = 0;
  for (let y = region.top; y < region.bottom; y++) {
    for (let x = region.left; x < region.right; x++) usable += Number(mask[y * width + x] === 0);
  }
  return usable;
}

function inspectField(field: Field, capture: FrameSet, policy: Policy, maximum: number,
  calibration: ReturnType<typeof makeCorrection>) {
  const repeat = new Uint8Array(calibration.mask.length);
  const width = capture.sensor.width;
  const area = (field.analysis.right - field.analysis.left) * (field.analysis.bottom - field.analysis.top);
  const planes = field.planes.map(plane => {
    const corrected = correctPlane(capture.sensor, plane, calibration, policy);
    const affected = badRegions(corrected.rejected, width, field.analysis);
    for (let i = 0; i < repeat.length; i++) repeat[i] += Number(corrected.rejected[i] !== 0);
    const usable = usableCount(corrected.rejected, field.analysis, width);
    return { plane: plane.id, zMicrons: plane.zMicrons, usable, availability: roundReading(usable / area),
      ranges: sampleQuantiles(corrected.signal, corrected.rejected, width, field.analysis),
      badRegionCount: affected.length, largest: affected.slice(0, maximum) };
  });
  const recurring = new Uint8Array(repeat.length);
  for (let i = 0; i < repeat.length; i++) {
    if (repeat[i] === field.planes.length) recurring[i] = Missing.Capture;
  }
  const alwaysMissing = area - usableCount(recurring, field.analysis, width);
  return { field: field.id, area, planes, alwaysMissing };
}

export function captureHealth(capture: FrameSet, policy: Policy, limit = 8) {
  demand(capture.fields.length, 'capture', '没有可检查视场');
  const maximum = integer(limit, 'limit', 1, 64);
  const calibration = makeCorrection(capture.sensor, policy);
  return { capture: capture.id, calibration: { reference: calibration.reference, available: calibration.calibrationAvailable },
    fields: capture.fields.map(field => inspectField(field, capture, policy, maximum, calibration)) };
}
