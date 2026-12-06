import type { Rectangle } from '../acquisition/stack.js';
import { roundReading, type Response } from '../operators/focus.js';
import type { Particle } from '../particles/depth.js';

export interface Coverage {
  regionPixels: number;
  borderPixels: number;
  supportedPixels: number;
  unsupportedPixels: number;
  areaMicrons2: number;
  coverageFraction: number;
  unsupportedByPlane: { plane: string; pixels: number }[];
}

export interface Bin {
  lower: number;
  upper: number | null;
  compact: number;
  elongated: number;
}

export interface Histogram {
  bins: Bin[];
  measured: number;
  pending: number;
}

export function coverage(region: Rectangle, inset: number, pitch: number, maps: Response[]): Coverage {
  if (maps.length === 0) throw new RangeError('必须有焦面响应');
  const unsupportedByPlane = maps.map(map => ({ plane: map.plane, pixels: 0 }));
  let supportedPixels = 0;
  let unsupportedPixels = 0;
  const width = maps[0].width;
  for (let y = region.top + inset; y < region.bottom - inset; y++) {
    for (let x = region.left + inset; x < region.right - inset; x++) {
      let usable = true;
      const index = y * width + x;
      for (let i = 0; i < maps.length; i++) {
        if (maps[i].valid[index]) continue;
        unsupportedByPlane[i].pixels++;
        usable = false;
      }
      if (usable) supportedPixels++;
      else unsupportedPixels++;
    }
  }
  const regionPixels = (region.right - region.left) * (region.bottom - region.top);
  const eligible = supportedPixels + unsupportedPixels;
  return {
    regionPixels, borderPixels: regionPixels - eligible, supportedPixels, unsupportedPixels,
    areaMicrons2: roundReading(supportedPixels * pitch * pitch),
    coverageFraction: eligible === 0 ? 0 : roundReading(supportedPixels / eligible),
    unsupportedByPlane,
  };
}

export function emptyBins(edges: readonly number[]): Bin[] {
  return [...edges, null].map((upper, i) => ({
    lower: i === 0 ? 0 : edges[i - 1], upper, compact: 0, elongated: 0,
  }));
}

function chooseBin(value: number, bins: Bin[]): Bin {
  const bin = bins.find(bucket => value >= bucket.lower && (bucket.upper === null || value < bucket.upper));
  if (!bin) throw new RangeError('粒径超出统计区间');
  return bin;
}

export function histogram(groups: readonly Particle[], edges: readonly number[]): Histogram {
  const bins = emptyBins(edges);
  let measured = 0;
  let pending = 0;
  for (const row of groups) {
    if (row.status === 'pending') {
      pending++;
      continue;
    }
    if (row.diameterMicrons === null || row.shape === null) throw new RangeError('可计量记录缺少尺寸或形态');
    chooseBin(row.diameterMicrons, bins)[row.shape]++;
    measured++;
  }
  return { bins, measured, pending };
}

interface MeasurableField {
  id: string;
  coverage: Coverage;
  histogram: Histogram;
  withheld: boolean;
}

export interface Totals extends Histogram {
  areaMicrons2: number;
  perSquareMillimeter: number | null;
  usableFields: string[];
  omittedFields: string[];
}

export function totals(fields: readonly MeasurableField[], edges: readonly number[]): Totals {
  const bins = emptyBins(edges);
  const usableFields: string[] = [];
  const omittedFields: string[] = [];
  let measured = 0;
  let pending = 0;
  let area = 0;
  for (const field of fields) {
    if (field.withheld || field.coverage.areaMicrons2 === 0) {
      omittedFields.push(field.id);
      pending += field.histogram.measured + field.histogram.pending;
      continue;
    }
    usableFields.push(field.id);
    measured += field.histogram.measured;
    pending += field.histogram.pending;
    area += field.coverage.areaMicrons2;
    for (let i = 0; i < bins.length; i++) {
      bins[i].compact += field.histogram.bins[i].compact;
      bins[i].elongated += field.histogram.bins[i].elongated;
    }
  }
  return { bins, measured, pending, areaMicrons2: roundReading(area), usableFields, omittedFields,
    perSquareMillimeter: area ? roundReading(1_000_000 * measured / area) : null };
}

export interface DensityComparison {
  leftMeasured: number;
  rightMeasured: number;
  leftAreaMicrons2: number;
  rightAreaMicrons2: number;
  comparable: boolean;
  changePerSquareMillimeter: number | null;
  reason: 'empty-support' | 'bins-differ' | null;
}

export function compareDensity(left: Totals, right: Totals): DensityComparison {
  let reason: DensityComparison['reason'] = null;
  if (left.perSquareMillimeter === null || right.perSquareMillimeter === null) reason = 'empty-support';
  else if (JSON.stringify(left.bins.map(bin => bin.upper)) !== JSON.stringify(right.bins.map(bin => bin.upper))) {
    reason = 'bins-differ';
  }
  return { leftMeasured: left.measured, rightMeasured: right.measured,
    leftAreaMicrons2: left.areaMicrons2, rightAreaMicrons2: right.areaMicrons2,
    comparable: reason === null, reason,
    changePerSquareMillimeter: reason === null ? roundReading(right.perSquareMillimeter! - left.perSquareMillimeter!) : null };
}
