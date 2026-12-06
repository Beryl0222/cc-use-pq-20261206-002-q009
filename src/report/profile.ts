import { demand, lexical, real, type FrameSet } from '../acquisition/stack.js';
import { roundReading } from '../operators/focus.js';
import type { Report } from '../run/inspect.js';

interface Range {
  from: number;
  to: number;
}

function intervals(breaks: number[], min: number, max: number): Range[] {
  demand(min <= max, 'range', '区间上下界错误');
  let position = min;
  const result: Range[] = [];
  for (const next of breaks) {
    demand(next > position && next < max, 'breaks', '分界需递增并位于取样范围内');
    result.push({ from: position, to: next });
    position = next;
  }
  result.push({ from: position, to: max });
  return result;
}

function quantile(sorted: number[], fraction: number): number | null {
  if (!sorted.length) return null;
  const index = fraction * (sorted.length - 1);
  const start = Math.floor(index);
  const next = start + 1;
  if (next >= sorted.length) return sorted[start];
  return roundReading(sorted[start] + (index - start) * (sorted[next] - sorted[start]));
}

interface Bucket {
  range: Range;
  items: { id: string; diameter: number; area: number }[];
  unavailable: number;
}

export function depthProfile(capture: FrameSet, report: Report, custom: unknown) {
  demand(Array.isArray(custom) && custom.length <= 24, 'breaks', '最多 24 个分界');
  const boundaries = custom.map((value, i) => real(value, 'breaks[' + i + ']', -10_000, 10_000));
  const heights = capture.fields.flatMap(field => field.planes.map(plane => plane.zMicrons));
  const min = Math.min(...heights);
  const max = Math.max(...heights);
  const slices = intervals(boundaries, min, max);
  const omitted: string[] = [];
  const all: Record<string, Bucket[]> = Object.create(null) as Record<string, Bucket[]>;
  for (const field of report.fields) {
    if (field.withheld) {
      omitted.push(field.id);
      continue;
    }
    const buckets = slices.map(range => ({ range, items: [], unavailable: 0 }) as Bucket);
    for (const row of field.particles) {
      const z = row.depthMicrons ?? row.representative.zMicrons;
      const index = buckets.findIndex((bucket, i) =>
        z >= bucket.range.from && (z < bucket.range.to || (i + 1 === slices.length && z === bucket.range.to)));
      demand(index >= 0, 'depth', '候选高度超出影像包取样范围');
      const bucket = buckets[index];
      if (row.diameterMicrons !== null && row.areaMicrons2 !== null) {
        bucket.items.push({ id: row.id, diameter: row.diameterMicrons, area: row.areaMicrons2 });
      } else {
        bucket.unavailable++;
      }
    }
    all[field.id] = buckets;
  }
  const byField = Object.keys(all).sort(lexical).map(field => ({
    field, slices: all[field].map(bucket => {
      const values = bucket.items.map(row => row.diameter).sort((a, b) => a - b);
      return {
        ...bucket.range, measured: bucket.items.length, pendingAtRepresentative: bucket.unavailable,
        diameters: { p25: quantile(values, 0.25), median: quantile(values, 0.5), p75: quantile(values, 0.75) },
        areaMicrons2: roundReading(bucket.items.reduce((sum, row) => sum + row.area, 0)),
        ids: bucket.items.map(row => row.id).sort(lexical),
      };
    }),
  }));
  return { byField, omitted, range: { from: min, to: max } };
}
