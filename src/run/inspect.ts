import { validateRegion, type Backend, type Field, type FrameSet, type Policy } from '../acquisition/stack.js';
import { compileFocus, focusResponse, responseDelta, readingAt, type FocusPlan, type Work } from '../operators/focus.js';
import { correctPlane, makeCorrection, type Correction, type Radiance } from '../radiometry/correct.js';
import { isolate } from '../particles/footprints.js';
import { reconcile } from '../particles/depth.js';
import { coverage, histogram, totals } from '../report/measure.js';

interface PlaneReport {
  id: string;
  zMicrons: number;
  counts: Radiance['counts'];
  work: Work;
  regions: number;
  weakRegions: number;
  areaRejected: number;
}

function fieldReport(field: Field, capture: FrameSet, correction: Correction, plan: FocusPlan, policy: Policy) {
  validateRegion(field.analysis, policy.edgeInset, field.id);
  const maps = [];
  const components = [];
  const planes: PlaneReport[] = [];
  for (const row of field.planes) {
    const corrected = correctPlane(capture.sensor, row, correction, policy);
    const map = focusResponse(corrected, plan);
    const component = isolate(map, field.analysis, policy);
    maps.push(map);
    components.push(component);
    planes.push({ id: row.id, zMicrons: row.zMicrons, counts: corrected.counts, work: map.work,
      regions: component.entries.length, weakRegions: component.weakRegions, areaRejected: component.areaRejected });
  }
  const analysis = coverage(field.analysis, policy.edgeInset, capture.sensor.pitchMicrons, maps);
  const depth = reconcile(field.id, components, maps, capture.sensor.pitchMicrons, policy);
  return {
    id: field.id, planes, coverage: analysis, particles: depth.particles,
    histogram: histogram(depth.particles, policy.bins), withheld: depth.withheld, reason: depth.reason,
  };
}

export type FieldReport = ReturnType<typeof fieldReport>;

function sumWork(fields: FieldReport[]): Work {
  const total = { centers: 0, intermediates: 0, taps: 0 };
  for (const field of fields) {
    for (const plane of field.planes) {
      total.centers += plane.work.centers;
      total.intermediates += plane.work.intermediates;
      total.taps += plane.work.taps;
    }
  }
  return total;
}

export function inspect(capture: FrameSet, policy: Policy, backend: Backend) {
  const correction = makeCorrection(capture.sensor, policy);
  const plan = compileFocus(capture.sensor.width, capture.sensor.height, policy, backend);
  const fields = capture.fields.map(field => fieldReport(field, capture, correction, plan, policy));
  return {
    schema: 1, capture: capture.id, backend, policy,
    calibration: { reference: correction.reference, available: correction.calibrationAvailable,
      pixels: correction.mask.length, pitchMicrons: capture.sensor.pitchMicrons },
    fields, totals: totals(fields, policy.bins), work: sumWork(fields),
  } as const;
}

export type Report = ReturnType<typeof inspect>;

function normalizeField(field: FieldReport) {
  return { ...field, planes: field.planes.map(({ work: _work, ...plane }) => plane) };
}

export function compareOperators(capture: FrameSet, policy: Policy) {
  const direct = inspect(capture, policy, 'direct');
  const separable = inspect(capture, policy, 'separable');
  const full = compileFocus(capture.sensor.width, capture.sensor.height, policy, 'direct');
  const split = compileFocus(capture.sensor.width, capture.sensor.height, policy, 'separable');
  const correction = makeCorrection(capture.sensor, policy);
  let checked = 0;
  let masks = 0;
  let delta = 0;
  for (const field of capture.fields) {
    for (const plane of field.planes) {
      const input = correctPlane(capture.sensor, plane, correction, policy);
      const difference = responseDelta(focusResponse(input, full), focusResponse(input, split));
      checked += difference.checked;
      masks += difference.masks;
      delta = Math.max(delta, difference.delta);
    }
  }
  const fieldDifferences = direct.fields.filter((field, index) =>
    JSON.stringify(normalizeField(field)) !== JSON.stringify(normalizeField(separable.fields[index])))
    .map(field => field.id);
  const totalsAgree = JSON.stringify(direct.totals) === JSON.stringify(separable.totals);
  return { agreement: masks === 0 && delta <= 1e-9 && fieldDifferences.length === 0 && totalsAgree,
    checked, masks, delta, fieldDifferences, totalsAgree, direct: direct.work, separable: separable.work };
}

export function explainPixel(capture: FrameSet, policy: Policy, backend: Backend,
  fieldId: string, planeId: string, x: number, y: number) {
  const field = capture.fields.find(field => field.id === fieldId);
  const plane = field?.planes.find(plane => plane.id === planeId);
  if (!plane) throw new RangeError('找不到该焦面');
  const correction = makeCorrection(capture.sensor, policy);
  const plan = compileFocus(capture.sensor.width, capture.sensor.height, policy, backend);
  const corrected = correctPlane(capture.sensor, plane, correction, policy);
  const focus = focusResponse(corrected, plan);
  const result = readingAt(focus, x, y);
  const index = y * capture.sensor.width + x;
  return {
    field: fieldId, plane: planeId, x, y, raw: plane.pixels[index], dark: capture.sensor.dark[index],
    flat: capture.sensor.flat[index], calibrated: corrected.rejected[index] ? null : corrected.signal[index],
    rejected: corrected.rejected[index], support: result.support, response: result.response,
  };
}
