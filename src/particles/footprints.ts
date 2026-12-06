import { inside, type Policy, type Rectangle } from '../acquisition/stack.js';
import { roundReading, type Response } from '../operators/focus.js';

export interface Peak {
  x: number;
  y: number;
  value: number;
  support: number;
}

export interface Shape {
  area: number;
  mass: number;
  centerX: number;
  centerY: number;
  elongation: number;
  orientation: number;
  box: Rectangle;
}

export interface Footprint {
  key: string;
  plane: string;
  zMicrons: number;
  peak: Peak;
  shape: Shape;
  pixels: number[];
  incomplete: boolean;
  edge: boolean;
}

export interface Components {
  entries: Footprint[];
  weakRegions: number;
  areaRejected: number;
  limitReached: boolean;
}

function neighbors(index: number, width: number, height: number): number[] {
  const column = index % width;
  const row = Math.floor(index / width);
  const result: number[] = [];
  if (column > 0) result.push(index - 1);
  if (column + 1 < width) result.push(index + 1);
  if (row > 0) result.push(index - width);
  if (row + 1 < height) result.push(index + width);
  return result;
}

interface Accumulator {
  peakIndex: number;
  pixels: number[];
  incomplete: boolean;
}

function flood(start: number, response: Response, region: Rectangle, visited: Uint8Array, threshold: number): Accumulator {
  const accepted = [start];
  let peakIndex = start;
  let incomplete = false;
  visited[start] = 1;
  for (let cursor = 0; cursor < accepted.length; cursor++) {
    const index = accepted[cursor];
    const value = response.values[index];
    const peak = response.values[peakIndex];
    if (value > peak || (value === peak && index < peakIndex)) peakIndex = index;
    for (const next of neighbors(index, response.width, response.height)) {
      const x = next % response.width;
      const y = Math.floor(next / response.width);
      if (!inside(region, x, y)) continue;
      if (!response.valid[next]) {
        incomplete = true;
      } else if (!visited[next] && response.values[next] >= threshold) {
        visited[next] = 1;
        accepted.push(next);
      }
    }
  }
  return { peakIndex, pixels: accepted, incomplete };
}

export function describeShape(indices: readonly number[], map: Response): Shape {
  if (!indices.length) throw new RangeError('不能计算空足迹');
  const width = map.width;
  let left = width;
  let top = map.height;
  let right = 0;
  let bottom = 0;
  let m = 0;
  let sx = 0;
  let sy = 0;
  for (const i of indices) {
    const x = i % width;
    const y = Math.floor(i / width);
    const weight = map.values[i];
    left = Math.min(left, x);
    right = Math.max(right, x + 1);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y + 1);
    m += weight;
    sx += weight * x;
    sy += weight * y;
  }
  if (m <= 0) throw new RangeError('足迹响应质量须为正');
  const centerX = sx / m;
  const centerY = sy / m;
  let xx = 0;
  let yy = 0;
  let xy = 0;
  for (const i of indices) {
    const dx = i % width - centerX;
    const dy = Math.floor(i / width) - centerY;
    const weight = map.values[i] / m;
    xx += weight * dx * dx;
    yy += weight * dy * dy;
    xy += weight * dx * dy;
  }
  const spread = Math.hypot(xx - yy, 2 * xy);
  const elongation = (xx + yy + spread + 0.5) / Math.max(0.5, xx + yy - spread + 0.5);
  const orientation = spread < 1e-12 ? 0 : Math.atan2(2 * xy, xx - yy) / 2;
  return { area: indices.length, mass: roundReading(m), centerX: roundReading(centerX), centerY: roundReading(centerY),
    elongation: roundReading(elongation), orientation: roundReading(orientation), box: { left, top, right, bottom } };
}

function footprint(result: Accumulator, map: Response, region: Rectangle, policy: Policy): Footprint {
  const index = result.peakIndex;
  const value = map.values[index];
  const pixels = result.pixels.filter(pixel => map.values[pixel] >= value * policy.footprintFraction);
  pixels.sort((a, b) => a - b);
  const shape = describeShape(pixels, map);
  const peak = { x: index % map.width, y: Math.floor(index / map.width),
    value, support: roundReading(map.support[index]) };
  const box = shape.box;
  const edge = box.left < region.left + policy.edgeInset || box.top < region.top + policy.edgeInset
    || box.right > region.right - policy.edgeInset || box.bottom > region.bottom - policy.edgeInset;
  return { key: map.plane + ':' + index, plane: map.plane, zMicrons: map.zMicrons, peak, shape, pixels,
    incomplete: result.incomplete, edge };
}

export function isolate(map: Response, region: Rectangle, policy: Policy): Components {
  const visited = new Uint8Array(map.values.length);
  const threshold = policy.minResponse * policy.footprintFraction;
  const entries: Footprint[] = [];
  let weakRegions = 0;
  let areaRejected = 0;
  for (let y = region.top; y < region.bottom; y++) {
    for (let x = region.left; x < region.right; x++) {
      const index = y * map.width + x;
      if (visited[index] || !map.valid[index] || map.values[index] < threshold) continue;
      const result = flood(index, map, region, visited, threshold);
      if (map.values[result.peakIndex] < policy.minResponse) {
        weakRegions++;
        continue;
      }
      const item = footprint(result, map, region, policy);
      if (item.shape.area < policy.minimumArea) {
        areaRejected++;
        continue;
      }
      entries.push(item);
      if (entries.length > policy.maxCandidates) return { entries: [], weakRegions, areaRejected, limitReached: true };
    }
  }
  return { entries, weakRegions, areaRejected, limitReached: false };
}

export function sharedPixels(a: Footprint, b: Footprint): number {
  let ai = 0;
  let bi = 0;
  let shared = 0;
  while (ai < a.pixels.length && bi < b.pixels.length) {
    if (a.pixels[ai] === b.pixels[bi]) {
      shared++;
      ai++;
      bi++;
    } else if (a.pixels[ai] < b.pixels[bi]) {
      ai++;
    } else {
      bi++;
    }
  }
  return shared;
}

export function matchScore(a: Footprint, b: Footprint, proximity: number): number {
  const distance = Math.hypot(a.shape.centerX - b.shape.centerX, a.shape.centerY - b.shape.centerY);
  if (distance > proximity) return 0;
  const shared = sharedPixels(a, b);
  if (shared === 0) return 0;
  return shared / (a.pixels.length + b.pixels.length - shared);
}
