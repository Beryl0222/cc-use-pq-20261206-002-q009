import type { Backend, Policy } from '../acquisition/stack.js';
import type { Radiance } from '../radiometry/correct.js';

export interface Kernel {
  weights: number[];
  radius: number;
  sum: number;
  total: number;
}

export interface Work {
  taps: number;
  intermediates: number;
  centers: number;
}

export interface Response {
  plane: string;
  zMicrons: number;
  width: number;
  height: number;
  values: Float64Array;
  support: Float64Array;
  valid: Uint8Array;
  work: Work;
}

interface Moments {
  sum: Float64Array;
  weight: Float64Array;
}

interface Axis {
  starts: Int32Array;
  stops: Int32Array;
}

interface BoundKernel {
  kernel: Kernel;
  x: Axis;
  y: Axis;
}

export interface FocusPlan {
  width: number;
  height: number;
  inner: BoundKernel;
  outer: BoundKernel;
  minSupport: number;
  backend: Backend;
}

export function kernel(weights: readonly number[]): Kernel {
  const sum = weights.reduce((total, value) => total + value, 0);
  return { weights: [...weights], radius: (weights.length - 1) / 2, sum, total: sum * sum };
}

function bounds(length: number, radius: number): Axis {
  const starts = new Int32Array(length);
  const stops = new Int32Array(length);
  for (let i = 0; i < length; i++) {
    starts[i] = Math.max(0, i - radius);
    stops[i] = Math.min(length, i + radius + 1);
  }
  return { starts, stops };
}

function bind(weights: readonly number[], width: number, height: number): BoundKernel {
  const window = kernel(weights);
  return { kernel: window, x: bounds(width, window.radius), y: bounds(height, window.radius) };
}

export function compileFocus(width: number, height: number, policy: Policy, backend: Backend): FocusPlan {
  return { width, height, backend, minSupport: policy.minSupport,
    inner: bind(policy.inner, width, height), outer: bind(policy.outer, width, height) };
}

function moments(size: number): Moments {
  return { sum: new Float64Array(size), weight: new Float64Array(size) };
}

function direct(source: Radiance, plan: BoundKernel, work: Work): Moments {
  const { width, height, rejected, signal } = source;
  const { radius, weights } = plan.kernel;
  const output = moments(signal.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const center = y * width + x;
      if (rejected[center]) continue;
      let sum = 0;
      let weight = 0;
      for (let dy = plan.y.starts[y]; dy < plan.y.stops[y]; dy++) {
        const row = dy * width;
        const vertical = weights[dy - y + radius];
        for (let dx = plan.x.starts[x]; dx < plan.x.stops[x]; dx++) {
          work.taps++;
          if (rejected[row + dx]) continue;
          const tap = vertical * weights[dx - x + radius];
          sum += tap * signal[row + dx];
          weight += tap;
        }
      }
      output.sum[center] = sum;
      output.weight[center] = weight;
    }
  }
  return output;
}

function across(source: Radiance, plan: BoundKernel, work: Work): Moments {
  const { width, height, signal, rejected } = source;
  const { radius, weights } = plan.kernel;
  const output = moments(signal.length);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let weight = 0;
      for (let dx = plan.x.starts[x]; dx < plan.x.stops[x]; dx++) {
        work.taps++;
        if (rejected[row + dx]) continue;
        const tap = weights[dx - x + radius];
        sum += tap * signal[row + dx];
        weight += tap;
      }
      output.sum[row + x] = sum;
      output.weight[row + x] = weight;
    }
  }
  work.intermediates += signal.length * 2;
  return output;
}

function down(source: Radiance, plan: BoundKernel, work: Work, rows: Moments): Moments {
  const { width, height, rejected } = source;
  const { radius, weights } = plan.kernel;
  const output = moments(rejected.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const center = y * width + x;
      if (rejected[center]) continue;
      let sum = 0;
      let weight = 0;
      for (let dy = plan.y.starts[y]; dy < plan.y.stops[y]; dy++) {
        work.taps++;
        const tap = weights[dy - y + radius];
        sum += tap * rows.sum[dy * width + x];
        weight += tap * rows.weight[dy * width + x];
      }
      output.sum[center] = sum;
      output.weight[center] = weight;
    }
  }
  return output;
}

function filter(source: Radiance, plan: BoundKernel, work: Work, backend: Backend): Moments {
  return backend === 'direct' ? direct(source, plan, work)
    : down(source, plan, work, across(source, plan, work));
}

export function roundReading(value: number): number {
  const result = Math.round(value * 1e9) / 1e9;
  return result === 0 ? 0 : result;
}

export function focusResponse(source: Radiance, plan: FocusPlan): Response {
  if (source.width !== plan.width || source.height !== plan.height) {
    throw new RangeError('视场尺寸和焦面核计划不匹配');
  }
  const work = { taps: 0, intermediates: 0, centers: 0 };
  const inner = filter(source, plan.inner, work, plan.backend);
  const outer = filter(source, plan.outer, work, plan.backend);
  const size = source.signal.length;
  const values = new Float64Array(size);
  const support = new Float64Array(size);
  const valid = new Uint8Array(size);
  for (let i = 0; i < size; i++) {
    if (source.rejected[i]) continue;
    const fraction = Math.min(inner.weight[i] / plan.inner.kernel.total, outer.weight[i] / plan.outer.kernel.total);
    support[i] = fraction;
    if (fraction < plan.minSupport) continue;
    valid[i] = 1;
    work.centers++;
    values[i] = roundReading(outer.sum[i] / outer.weight[i] - inner.sum[i] / inner.weight[i]);
  }
  return { plane: source.id, zMicrons: source.zMicrons, width: source.width, height: source.height,
    values, support, valid, work };
}

export interface PixelResponse {
  x: number;
  y: number;
  response: number | null;
  support: number;
}

export function readingAt(map: Response, x: number, y: number): PixelResponse {
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= map.width || y < 0 || y >= map.height) {
    throw new RangeError('像素在视场之外');
  }
  const index = y * map.width + x;
  return { x, y, response: map.valid[index] ? map.values[index] : null, support: roundReading(map.support[index]) };
}

export function responseDelta(a: Response, b: Response): { checked: number; masks: number; delta: number } {
  if (a.width !== b.width || a.height !== b.height || a.plane !== b.plane || a.zMicrons !== b.zMicrons) {
    throw new RangeError('只可核对同一焦面的同尺寸响应');
  }
  let checked = 0;
  let masks = 0;
  let delta = 0;
  for (let i = 0; i < a.values.length; i++) {
    if (a.valid[i] !== b.valid[i] || a.support[i] !== b.support[i]) masks++;
    if (!a.valid[i] || !b.valid[i]) continue;
    checked++;
    delta = Math.max(delta, Math.abs(a.values[i] - b.values[i]));
  }
  return { checked, masks, delta };
}
