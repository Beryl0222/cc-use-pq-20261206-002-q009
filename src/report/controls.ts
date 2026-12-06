import { demand, identifier, lexical, obj, parseStack, real, type Backend, type FrameSet, type Policy } from '../acquisition/stack.js';
import { roundReading } from '../operators/focus.js';
import { inspect, type Report } from '../run/inspect.js';
import type { Bin } from './measure.js';

interface Lane {
  material: string;
  treatment: FrameSet;
  blank: FrameSet;
}

interface ControlSeries {
  schema: 1;
  minArea: number;
  minCoverage: number;
  runs: Lane[];
}

interface BinCounts {
  lower: number;
  upper: number | null;
  compact: number;
  elongated: number;
}

interface Sums {
  bins: BinCounts[];
  count: number;
  pending: number;
  area: number;
  selected: string[];
  excluded: { field: string; reason: string }[];
}

function checkedRun(value: unknown, index: number): Lane {
  const row = obj(value, 'series.runs[' + index + ']');
  const material = identifier(row.material, 'series.runs.material');
  const treatment = parseStack(row.treatment);
  const blank = parseStack(row.blank);
  demand(treatment.sensor.pitchMicrons === blank.sensor.pitchMicrons,
    'series.runs', '同一试样的处理组与空白组须使用相同像素尺度');
  return { material, treatment, blank };
}

function samplePixels(capture: FrameSet): number {
  const planes = capture.fields.reduce((sum, field) => sum + field.planes.length, 0);
  return planes * capture.sensor.width * capture.sensor.height;
}

export function readControlSeries(value: unknown): ControlSeries {
  const top = obj(value, 'series');
  demand(top.schema === 1, 'series.schema', '未知版本');
  demand(Array.isArray(top.runs) && top.runs.length >= 1 && top.runs.length <= 24,
    'series.runs', '记录数须在 1 至 24 之间');
  const runs = top.runs.map(checkedRun);
  const materials = new Set<string>();
  const captures = new Set<string>();
  let samples = 0;
  for (const run of runs) {
    demand(!materials.has(run.material), 'series.runs.material', '试样编号重复');
    materials.add(run.material);
    for (const capture of [run.treatment, run.blank]) {
      demand(!captures.has(capture.id), 'series.runs', '不能将同一影像包重复计入试样');
      captures.add(capture.id);
      samples += samplePixels(capture);
    }
  }
  demand(samples <= 12_000_000, 'series.runs', '合计采样量超出上限');
  runs.sort((a, b) => lexical(a.material, b.material));
  return { schema: 1, runs, minArea: real(top.minArea, 'series.minArea', 0.01, 1e12),
    minCoverage: real(top.minCoverage, 'series.minCoverage', 0.1, 1) };
}

function blankBin(bin: Bin): BinCounts {
  return { lower: bin.lower, upper: bin.upper, compact: 0, elongated: 0 };
}

function areaScore(report: Report, threshold: number): Sums {
  const bins = report.totals.bins.map(blankBin);
  let area = 0;
  let count = 0;
  let pending = 0;
  const selected: string[] = [];
  const excluded: Sums['excluded'] = [];
  for (const field of report.fields) {
    const reject = field.withheld ? field.reason : field.coverage.areaMicrons2 <= 0 ? 'no-area'
      : field.coverage.coverageFraction < threshold ? 'insufficient-coverage' : null;
    if (reject) {
      excluded.push({ field: field.id, reason: reject });
      continue;
    }
    selected.push(field.id);
    area += field.coverage.areaMicrons2;
    count += field.histogram.measured;
    pending += field.histogram.pending;
    for (let i = 0; i < bins.length; i++) {
      bins[i].compact += field.histogram.bins[i].compact;
      bins[i].elongated += field.histogram.bins[i].elongated;
    }
  }
  return { bins, area: roundReading(area), count, pending, selected, excluded };
}

function difference(a: number, b: number, areaA: number, areaB: number): number {
  return roundReading(1e6 * (a / areaA - b / areaB));
}

function pairDensity(run: Lane, controls: ControlSeries, policy: Policy, backend: Backend) {
  const sample = areaScore(inspect(run.treatment, policy, backend), controls.minCoverage);
  const blank = areaScore(inspect(run.blank, policy, backend), controls.minCoverage);
  const enough = sample.area >= controls.minArea && blank.area >= controls.minArea;
  const bins = sample.bins.map((bin, i) => ({
    lower: bin.lower,
    upper: bin.upper,
    compact: enough ? difference(bin.compact, blank.bins[i].compact, sample.area, blank.area) : null,
    elongated: enough ? difference(bin.elongated, blank.bins[i].elongated, sample.area, blank.area) : null,
  }));
  return { material: run.material, treatment: sample, blank, sufficientArea: enough, bins,
    netPerSquareMillimeter: enough ? difference(sample.count, blank.count, sample.area, blank.area) : null };
}

export function describe(values: number[]) {
  if (values.length === 0) return { mean: null, minimum: null, maximum: null, acrossMaterialSD: null };
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const squared = values.reduce((sum, value) => sum + (value - mean) ** 2, 0);
  return { mean: roundReading(mean), minimum: Math.min(...values), maximum: Math.max(...values),
    acrossMaterialSD: values.length > 1 ? roundReading(Math.sqrt(squared / (values.length - 1))) : null };
}

export function compareControls(series: ControlSeries, policy: Policy, backend: Backend) {
  const pairs = series.runs.map(run => pairDensity(run, series, policy, backend));
  const usable = pairs.filter(row => row.netPerSquareMillimeter !== null);
  const bySize = policy.bins.concat([Infinity]).map((upper, index) => ({
    lower: index ? policy.bins[index - 1] : 0,
    upper: Number.isFinite(upper) ? upper : null,
    compact: describe(usable.map(row => row.bins[index].compact!)),
    elongated: describe(usable.map(row => row.bins[index].elongated!)),
  }));
  return {
    pairs, usable: usable.map(row => row.material), omitted: pairs.filter(row => !row.sufficientArea).map(row => row.material),
    netPerSquareMillimeter: describe(usable.map(row => row.netPerSquareMillimeter!)), bySize,
    aggregation: '按试样等权。保留负差值。仅表示已扫描面积的颗粒密度差，不推算单次使用释放量。',
  };
}
