import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reconcile } from '../src/particles/depth.js';
import { isolate, matchScore, sharedPixels } from '../src/particles/footprints.js';
import { compareControls, describe, readControlSeries } from '../src/report/controls.js';
import { compareDensity, coverage, histogram } from '../src/report/measure.js';
import { depthProfile } from '../src/report/profile.js';
import { annotationMap } from '../src/report/raster.js';
import { densityCsv, particleTrace, traceFocus } from '../src/report/trace.js';
import { compareOperators, explainPixel, inspect } from '../src/run/inspect.js';
import { blank, field, indexOf, parsed, plane, policy, regularMap, scan, width } from './synthetic.js';

const region = field().analysis;
const options = policy();

test('同一颗粒的三个焦面合并为一项，在最清晰焦面取面积', () => {
  const capture = parsed();
  const result = inspect(capture, options, 'separable');
  const output = result.fields[0];
  assert.equal(output.histogram.measured, 1);
  assert.equal(output.histogram.pending, 0);
  assert.equal(output.particles.length, 1);
  const [particle] = output.particles;
  assert.equal(particle.representative.plane, 'focus');
  assert.equal(particle.depthMicrons, 0);
  assert.equal(particle.views.length, 3);
  assert.equal(particle.links.length, 2);
  assert.equal(particle.areaMicrons2, particle.representative.shape.area * 9);
  assert.equal(particle.shape, 'compact');
  assert.equal(result.totals.measured, 1);
  assert.equal(result.totals.areaMicrons2, 15 * 13 * 9);
  assert.ok(result.totals.perSquareMillimeter! > 0);
});

test('两后端按有掩膜的焦面逐点核对且节省收集权重的次数', () => {
  const capture = parsed();
  capture.fields[0].planes[0].pixels[indexOf(4, 3)] = null;
  const check = compareOperators(capture, options);
  assert.equal(check.agreement, true);
  assert.equal(check.masks, 0);
  assert.equal(check.totalsAgree, true);
  assert.deepEqual(check.fieldDifferences, []);
  assert.ok(check.checked > 500);
  assert.ok(check.direct.taps > check.separable.taps);
  assert.equal(check.direct.intermediates, 0);
  assert.ok(check.separable.intermediates > 0);
});

test('相近平峰保留待核，待核不会进入任何尺寸桶', () => {
  const specimen = field();
  specimen.planes[0] = plane('upper', 40, 850);
  const report = inspect(parsed(scan('tie', [specimen])), options, 'separable');
  const group = report.fields[0].particles[0];
  assert.equal(group.status, 'pending');
  assert.ok(group.reasons.includes('similar-focus'));
  assert.equal(group.diameterMicrons, null);
  assert.equal(group.depthMicrons, null);
  assert.equal(group.areaMicrons2, null);
  assert.equal(report.totals.pending, 1);
  assert.equal(report.totals.measured, 0);
  assert.equal(report.totals.bins.reduce((sum, bucket) => sum + bucket.compact + bucket.elongated, 0), 0);
});

test('边缘焦面峰值不推出未知范围的焦距', () => {
  const sample = field();
  sample.planes[2] = plane('focus', 0, 400);
  sample.planes[0] = plane('upper', 40, 950);
  const result = inspect(parsed(scan('outlier', [sample])), options, 'separable');
  const group = result.fields[0].particles[0];
  assert.equal(group.representative.plane, 'upper');
  assert.ok(group.reasons.includes('unsampled-focus'));
  assert.equal(group.depthMicrons, null);
  assert.equal(result.totals.measured, 0);
});

test('支撑面积剔除任一焦面未覆盖的像素，按坐标并集扣一次', () => {
  const a = regularMap('a', -3, []);
  const b = regularMap('b', 3, []);
  a.valid[indexOf(4, 5)] = 0;
  b.valid[indexOf(4, 5)] = 0;
  b.valid[indexOf(6, 5)] = 0;
  b.valid[indexOf(0, 0)] = 0;
  const result = coverage(region, 2, 3, [a, b]);
  assert.equal(result.regionPixels, 19 * 17);
  assert.equal(result.unsupportedPixels, 2);
  assert.equal(result.supportedPixels, 15 * 13 - 2);
  assert.equal(result.borderPixels, 19 * 17 - 15 * 13);
  assert.equal(result.areaMicrons2, (15 * 13 - 2) * 9);
  assert.deepEqual(result.unsupportedByPlane, [{ plane: 'a', pixels: 1 }, { plane: 'b', pixels: 2 }]);
});

test('同一平面双分支在邻焦面连成一片时不会计成一颗确定颗粒', () => {
  const maps = [
    regularMap('low', -5, [[7, 8, 1], [7, 9, 1], [9, 8, 1], [9, 9, 1]]),
    regularMap('best', 0, [[7, 8, 3], [8, 8, 3], [9, 8, 3], [7, 9, 3], [9, 9, 3]]),
    regularMap('high', 5, []),
  ];
  const spaces = maps.map(map => isolate(map, region, options));
  assert.deepEqual(spaces.map(space => space.entries.length), [2, 1, 0]);
  assert.equal(sharedPixels(spaces[0].entries[0], spaces[1].entries[0]), 2);
  assert.equal(matchScore(spaces[0].entries[0], spaces[1].entries[0], 2), 0.4);
  const result = reconcile('a', spaces, maps, 3, options);
  assert.equal(result.particles.length, 1);
  assert.equal(result.particles[0].views.length, 3);
  assert.deepEqual(result.particles[0].reasons, ['fork']);
  assert.equal(histogram(result.particles, options.bins).measured, 0);
});

test('两侧还可证但剩余焦面恰有缺口，峰值不能进可计量面积', () => {
  const maps = [
    regularMap('missing', -10, []), regularMap('before', -5, []),
    regularMap('best', 0, [[9, 8, 1], [10, 8, 0.9]]), regularMap('after', 5, []),
  ];
  maps[0].valid[indexOf(9, 8)] = 0;
  const spaces = maps.map(map => isolate(map, region, options));
  const result = reconcile('a', spaces, maps, 3, options);
  assert.equal(result.particles.length, 1);
  assert.deepEqual(result.particles[0].reasons, ['outside-coverage']);
  assert.equal(result.particles[0].views.length, 1);
});

test('视场超过容量时整体暂缓，不报告截掉候选后的密度', () => {
  const points: [number, number, number][] = [];
  for (const y of [4, 8, 12]) {
    for (const x of [4, 8, 12]) points.push([x, y, 1], [x + 1, y, 1]);
  }
  const maps = [regularMap('dense', 0, points), regularMap('blank', 3, [])];
  const limited = policy({ maxCandidates: 4 });
  const spaces = maps.map(map => isolate(map, region, limited));
  assert.ok(spaces[0].limitReached);
  assert.deepEqual(spaces[0].entries, []);
  assert.deepEqual(reconcile('a', spaces, maps, 3, limited),
    { withheld: true, reason: 'plane-capacity', particles: [] });
});

test('标记光栅区分物体、背景和缺测边缘，且可以回查同一候选', () => {
  const capture = parsed();
  capture.fields[0].planes[1].pixels[indexOf(6, 6)] = null;
  const report = inspect(capture, options, 'direct');
  const item = report.fields[0].particles[0];
  const box = { left: 5, top: 5, right: 13, bottom: 12 };
  const cropped = annotationMap(capture, options, 'direct', { field: 'a', plane: 'focus', box });
  assert.equal(cropped.lines.length, 7);
  assert.ok(cropped.lines.some(row => row.runs.some(run => run.value === 'missing:missing')));
  assert.ok(cropped.lines.some(row => row.runs.some(run => run.value.endsWith(item.id))));
  assert.ok(cropped.annotated >= item.representative.shape.area);
  assert.ok(cropped.invalid > 0);
  assert.ok(cropped.responseMass > 0);
  const trace = particleTrace(capture, options, 'direct', 'a', item.id);
  assert.equal(trace.particle.id, item.id);
  assert.equal(trace.trace.readings.length, 3);
  assert.deepEqual(trace.trace.readings.map(row => row.zMicrons), [-40, 0, 40]);
  assert.throws(() => annotationMap(capture, options, 'direct',
    { field: 'a', plane: 'focus', box: { ...box, right: width + 1 } }), /观察区/);
});

test('原始读数和归一化窗口可独立查询，未采样处反映为空', () => {
  const capture = parsed();
  capture.fields[0].planes[1].pixels[indexOf(9, 8)] = null;
  const pixel = explainPixel(capture, options, 'separable', 'a', 'focus', 9, 8);
  assert.equal(pixel.raw, null);
  assert.equal(pixel.calibrated, null);
  assert.equal(pixel.response, null);
  const trace = traceFocus(capture, options, 'separable', { field: 'a', x: 9, y: 8, radius: 0 });
  assert.equal(trace.readings[1].valid, 0);
  assert.equal(trace.readings[1].average, null);
  assert.equal(trace.readings[1].details[0].rejection, 'missing');
  assert.throws(() => traceFocus(capture, options, 'direct', { field: 'z', x: 9, y: 8, radius: 0 }), /视场/);
});

test('按高度分层时端点仅可计入一层，并保留待核数量', () => {
  const capture = parsed();
  const report = inspect(capture, options, 'separable');
  const result = depthProfile(capture, report, [-1, 0, 10]);
  const [field] = result.byField;
  assert.deepEqual(field.slices.map(row => row.measured), [0, 0, 1, 0]);
  assert.deepEqual(result.range, { from: -40, to: 40 });
  assert.equal(field.slices[2].diameters.p25, report.fields[0].particles[0].diameterMicrons);
  assert.deepEqual(field.slices[3].diameters, { p25: null, median: null, p75: null });
  assert.throws(() => depthProfile(capture, report, [40]), /分界需递增/);
});

test('逐视场 CSV 包含明确面积和状态，空观察结果不当作密度零', () => {
  const supported = inspect(parsed(), options, 'separable');
  const none = parsed(blank('no-support'));
  none.sensor.flat.fill(null);
  const withheld = inspect(none, options, 'separable');
  assert.match(densityCsv(supported), /a,195,1755,1,0,complete/);
  assert.equal(withheld.totals.areaMicrons2, 0);
  assert.equal(withheld.totals.perSquareMillimeter, null);
  assert.deepEqual(withheld.totals.omittedFields, ['a']);
  const difference = compareDensity(withheld.totals, supported.totals);
  assert.equal(difference.comparable, false);
  assert.equal(difference.reason, 'empty-support');
});

test('成对空白校对保留负差，分别用实际可观测面积', () => {
  const series = readControlSeries({ schema: 1, minArea: 100, minCoverage: 0.8, runs: [
    { material: 'a', treatment: scan('a-treated'), blank: blank('a-blank') },
    { material: 'b', treatment: blank('b-treated'), blank: scan('b-blank') },
  ] });
  const result = compareControls(series, options, 'separable');
  assert.deepEqual(result.usable, ['a', 'b']);
  assert.deepEqual(result.omitted, []);
  assert.ok(result.pairs[0].netPerSquareMillimeter! > 0);
  assert.ok(result.pairs[1].netPerSquareMillimeter! < 0);
  assert.equal(result.pairs[0].treatment.count, 1);
  assert.equal(result.pairs[0].blank.count, 0);
  assert.equal(result.netPerSquareMillimeter.mean, 0);
  assert.ok(result.netPerSquareMillimeter.acrossMaterialSD! > 0);
  assert.deepEqual(describe([]), { mean: null, minimum: null, maximum: null, acrossMaterialSD: null });
});

test('空白组有效面积不足时该试样不参加整组汇总', () => {
  const discarded = blank('inadequate');
  discarded.sensor.dark.fill(null);
  const series = readControlSeries({ schema: 1, minArea: 100, minCoverage: 0.8, runs: [
    { material: 'a', treatment: scan('density'), blank: discarded },
  ] });
  const result = compareControls(series, options, 'separable');
  assert.equal(result.pairs[0].sufficientArea, false);
  assert.equal(result.pairs[0].blank.excluded[0].reason, 'no-area');
  assert.equal(result.pairs[0].netPerSquareMillimeter, null);
  assert.deepEqual(result.omitted, ['a']);
  assert.equal(result.bySize[0].compact.mean, null);
});
