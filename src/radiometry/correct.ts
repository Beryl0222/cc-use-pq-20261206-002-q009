import type { Plane, Policy, Sensor } from '../acquisition/stack.js';

export enum Missing {
  Present = 0,
  Dark = 1,
  Flat = 2,
  WeakFlat = 3,
  Capture = 4,
  Saturated = 5,
}

export const reasonNames = ['present', 'dark', 'flat', 'weak-flat', 'missing', 'saturated'] as const;

export interface Correction {
  gains: Float64Array;
  mask: Uint8Array;
  reference: number;
  calibrationAvailable: number;
}

export interface Radiance {
  id: string;
  zMicrons: number;
  width: number;
  height: number;
  signal: Float64Array;
  rejected: Uint8Array;
  counts: Record<(typeof reasonNames)[number], number>;
}

function orderedMedian(values: number[]): number {
  if (values.length === 0) return 0;
  values.sort((a, b) => a - b);
  const hi = values.length >> 1;
  return values.length % 2 ? values[hi] : (values[hi - 1] + values[hi]) / 2;
}

export function makeCorrection(sensor: Sensor, policy: Policy): Correction {
  const count = sensor.width * sensor.height;
  const gains = new Float64Array(count);
  const mask = new Uint8Array(count);
  const accepted: number[] = [];
  for (let i = 0; i < count; i++) {
    const dark = sensor.dark[i];
    const flat = sensor.flat[i];
    if (dark === null || dark >= sensor.saturation) {
      mask[i] = Missing.Dark;
    } else if (flat === null || flat >= sensor.saturation) {
      mask[i] = Missing.Flat;
    } else if (flat - dark < policy.minFlat) {
      mask[i] = Missing.WeakFlat;
    } else {
      gains[i] = flat - dark;
      accepted.push(gains[i]);
    }
  }
  const reference = orderedMedian(accepted);
  for (let i = 0; i < count; i++) {
    if (mask[i] === Missing.Present) gains[i] = reference / gains[i];
  }
  return { gains, mask, reference, calibrationAvailable: accepted.length };
}

function countsFor(mask: Uint8Array): Radiance['counts'] {
  const buckets = new Uint32Array(reasonNames.length);
  for (const status of mask) buckets[status]++;
  return {
    present: buckets[Missing.Present],
    dark: buckets[Missing.Dark],
    flat: buckets[Missing.Flat],
    'weak-flat': buckets[Missing.WeakFlat],
    missing: buckets[Missing.Capture],
    saturated: buckets[Missing.Saturated],
  };
}

export function correctPlane(sensor: Sensor, source: Plane, plan: Correction, policy: Policy): Radiance {
  const rejected = plan.mask.slice();
  const signal = new Float64Array(rejected.length);
  const ratio = policy.exposureReference / source.exposure;
  for (let i = 0; i < rejected.length; i++) {
    if (rejected[i]) continue;
    const raw = source.pixels[i];
    if (raw === null) {
      rejected[i] = Missing.Capture;
      continue;
    }
    if (raw >= sensor.saturation) {
      rejected[i] = Missing.Saturated;
      continue;
    }
    const scaled = (raw - sensor.dark[i]!) * plan.gains[i] * ratio / plan.reference;
    signal[i] = Math.max(0, scaled);
  }
  return { id: source.id, width: sensor.width, height: sensor.height, zMicrons: source.zMicrons,
    signal, rejected, counts: countsFor(rejected) };
}
