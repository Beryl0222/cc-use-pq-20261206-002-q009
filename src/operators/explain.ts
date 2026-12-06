import { demand, integer, type Backend, type FrameSet, type Policy } from '../acquisition/stack.js';
import { correctPlane, makeCorrection, reasonNames, type Radiance } from '../radiometry/correct.js';
import { compileFocus, focusResponse, kernel, readingAt, roundReading, type Kernel } from './focus.js';

type Source = (typeof reasonNames)[number] | 'beyond-sensor';

interface Contribution {
  x: number;
  y: number;
  weight: number;
  status: Source;
  radiance: number | null;
  weighted: number | null;
}

interface WindowTrace {
  radius: number;
  nominal: number;
  used: number;
  sum: number;
  mean: number | null;
  masked: { status: Source; weight: number }[];
  contributions: Contribution[];
}

function contribution(plane: Radiance, x: number, y: number, weight: number): Contribution {
  if (x < 0 || y < 0 || x >= plane.width || y >= plane.height) {
    return { x, y, weight, status: 'beyond-sensor', radiance: null, weighted: null };
  }
  const index = y * plane.width + x;
  if (plane.rejected[index]) {
    return { x, y, weight, status: reasonNames[plane.rejected[index]], radiance: null, weighted: null };
  }
  const radiance = plane.signal[index];
  return { x, y, weight, status: 'present', radiance, weighted: radiance * weight };
}

function accumulate(plane: Radiance, x: number, y: number, window: Kernel): WindowTrace {
  const contributions: Contribution[] = [];
  const masked = new Map<Source, number>();
  let used = 0;
  let sum = 0;
  for (let row = 0; row < window.weights.length; row++) {
    for (let column = 0; column < window.weights.length; column++) {
      const weight = window.weights[row] * window.weights[column];
      const item = contribution(plane, x + column - window.radius, y + row - window.radius, weight);
      contributions.push(item);
      if (item.weighted === null) masked.set(item.status, (masked.get(item.status) ?? 0) + weight);
      else {
        used += weight;
        sum += item.weighted;
      }
    }
  }
  return { radius: window.radius, nominal: window.total, used, sum, mean: used ? sum / used : null,
    masked: [...masked].map(([status, weight]) => ({ status, weight })), contributions };
}

export function explainWindow(capture: FrameSet, policy: Policy, backend: Backend,
  field: string, plane: string, x: number, y: number) {
  const selected = capture.fields.find(row => row.id === field)?.planes.find(row => row.id === plane);
  demand(selected, 'plane', '找不到该视场和焦面');
  integer(x, 'x', 0, capture.sensor.width - 1);
  integer(y, 'y', 0, capture.sensor.height - 1);
  const correction = makeCorrection(capture.sensor, policy);
  const input = correctPlane(capture.sensor, selected, correction, policy);
  const plan = compileFocus(input.width, input.height, policy, backend);
  const current = readingAt(focusResponse(input, plan), x, y);
  const inner = accumulate(input, x, y, kernel(policy.inner));
  const outer = accumulate(input, x, y, kernel(policy.outer));
  const support = Math.min(inner.used / inner.nominal, outer.used / outer.nominal);
  const status = reasonNames[input.rejected[y * input.width + x]];
  const value = status === 'present' && support >= policy.minSupport
    ? roundReading(outer.mean! - inner.mean!) : null;
  return { field, plane, x, y, current, status, support: roundReading(support), reconstructed: value,
    residual: value === null || current.response === null ? null : roundReading(current.response - value),
    inner, outer };
}
