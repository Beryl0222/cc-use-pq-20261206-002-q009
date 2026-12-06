import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePolicy, parseStack } from '../src/acquisition/stack.js';
import { explainWindow } from '../src/operators/explain.js';
import { compileFocus, focusResponse, kernel, readingAt, responseDelta } from '../src/operators/focus.js';
import { badRegions, captureHealth } from '../src/radiometry/health.js';
import { makeCorrection, Missing, correctPlane } from '../src/radiometry/correct.js';
import { blank, parsed, policy, scan, indexOf, width, height } from './synthetic.js';

test('接收乱序焦面而且不原地改输入', () => {
  const source = scan();
  const copy = structuredClone(source);
  const capture = parseStack(source);
  assert.deepEqual(capture.fields[0].planes.map(row => row.id), ['lower', 'focus', 'upper']);
  assert.deepEqual(capture.fields[0].planes.map(row => row.zMicrons), [-40, 0, 40]);
  assert.deepEqual(source, copy);
  capture.sensor.dark[0] = 10;
  assert.equal(source.sensor.dark[0], 40);
});

test('不接受重复焦面、字段越界或错误长度', () => {
  const same = scan();
  same.fields[0].planes[0].zMicrons = same.fields[0].planes[1].zMicrons;
  assert.throws(() => parseStack(same), /高度重复/);
  const short = scan();
  short.fields[0].planes[1].pixels.pop();
  assert.throws(() => parseStack(short), /数组长度/);
  const out = scan();
  out.sensor.dark[3] = Infinity;
  assert.throws(() => parseStack(out), /有限数/);
  const region = scan();
  region.fields[0].analysis.right = width + 1;
  assert.throws(() => parseStack(region), /analysis.right/);
});

test('拒绝不能构成对称双窗的参数', () => {
  assert.throws(() => parsePolicy({ inner: [1, 3, 2] }), /对称/);
  assert.throws(() => parsePolicy({ inner: [2, 1, 2] }), /非递减/);
  assert.throws(() => parsePolicy({ outer: [1, 2, 1] }), /外层核/);
  assert.throws(() => parsePolicy({ bins: [2, 2] }), /严格递增/);
  assert.throws(() => parsePolicy({ minSupport: 0.1 }), /minSupport/);
  assert.throws(() => parsePolicy({ minSuppport: 0.8 }), /未知选项/);
  assert.equal(kernel([1, 2, 1]).total, 16);
});

test('底噪、平场和曝光换算在原强度上可复算', () => {
  const capture = parsed(blank('calibration'));
  const first = capture.fields[0].planes[0];
  first.exposure = 0.5;
  first.pixels.fill(540);
  capture.sensor.dark[25] = 50;
  capture.sensor.flat[25] = 550;
  first.pixels[25] = 300;
  const chosen = policy();
  const calibration = makeCorrection(capture.sensor, chosen);
  const corrected = correctPlane(capture.sensor, first, calibration, chosen);
  assert.equal(calibration.reference, 1000);
  assert.equal(calibration.gains[25], 2);
  assert.equal(calibration.calibrationAvailable, width * height);
  assert.equal(corrected.signal[25], 1);
  assert.equal(corrected.signal[1], 1);
  assert.equal(corrected.counts.present, width * height);
  first.pixels[25] = 20;
  const clipped = correctPlane(capture.sensor, first, calibration, chosen);
  assert.equal(clipped.signal[25], 0);
  assert.equal(clipped.rejected[25], Missing.Present);
});

test('缺测与饱和保留不同原因，标定缺失优先', () => {
  const capture = parsed();
  const plane = capture.fields[0].planes[1];
  capture.sensor.dark[2] = null;
  capture.sensor.flat[5] = null;
  capture.sensor.flat[8] = 80;
  plane.pixels[2] = capture.sensor.saturation;
  plane.pixels[7] = null;
  plane.pixels[9] = capture.sensor.saturation;
  const options = policy();
  const corrected = correctPlane(capture.sensor, plane, makeCorrection(capture.sensor, options), options);
  assert.equal(corrected.rejected[2], Missing.Dark);
  assert.equal(corrected.rejected[5], Missing.Flat);
  assert.equal(corrected.rejected[8], Missing.WeakFlat);
  assert.equal(corrected.rejected[7], Missing.Capture);
  assert.equal(corrected.rejected[9], Missing.Saturated);
  assert.deepEqual(corrected.counts, { present: width * height - 5, dark: 1, flat: 1, 'weak-flat': 1,
    missing: 1, saturated: 1 });
});

test('均匀影像在带缺测的双窗中依旧是零响应', () => {
  const capture = parsed(blank('uniform'));
  const plane = capture.fields[0].planes[1];
  plane.pixels[indexOf(8, 8)] = null;
  const options = policy({ minSupport: 0.55 });
  const signal = correctPlane(capture.sensor, plane, makeCorrection(capture.sensor, options), options);
  const map = focusResponse(signal, compileFocus(width, height, options, 'separable'));
  assert.equal(readingAt(map, 9, 8).response, 0);
  assert.equal(readingAt(map, 8, 8).response, null);
  assert.ok(readingAt(map, 9, 8).support < 1);
  assert.ok(readingAt(map, 0, 0).support < readingAt(map, 5, 5).support);
  assert.throws(() => readingAt(map, width, 0), /视场之外/);
  assert.throws(() => focusResponse(signal, compileFocus(width + 1, height, options, 'separable')), /不匹配/);
});

test('非均匀校准和多个掩膜分布下，分离核与直接核一致', () => {
  const capture = parsed();
  let state = 123;
  const random = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  for (const pair of [[3, 5], [5, 9], [3, 11]]) {
    const [a, b] = pair;
    const weights = (size: number) => Array.from({ length: size }, (_, i) => Math.min(i + 1, size - i));
    const options = policy({ inner: weights(a), outer: weights(b), minSupport: 0.6 });
    const plane = capture.fields[0].planes[1];
    for (let i = 0; i < plane.pixels.length; i++) {
      plane.pixels[i] = random() < 0.17 ? null : Math.floor(random() * 3400);
      capture.sensor.flat[i] = 500 + Math.floor(random() * 500);
    }
    const signal = correctPlane(capture.sensor, plane, makeCorrection(capture.sensor, options), options);
    const reference = focusResponse(signal, compileFocus(width, height, options, 'direct'));
    const optimized = focusResponse(signal, compileFocus(width, height, options, 'separable'));
    const delta = responseDelta(reference, optimized);
    assert.ok(delta.checked > 100, String(delta.checked));
    assert.equal(delta.masks, 0);
    assert.ok(delta.delta <= 1e-9);
    assert.ok(reference.work.taps > optimized.work.taps);
    assert.ok(optimized.work.intermediates > 0);
  }
});

test('窗口解释能还原响应，分清传感器外侧及饱和的权重', () => {
  const capture = parsed();
  capture.fields[0].planes[1].pixels[1] = capture.sensor.saturation;
  const options = policy({ minSupport: 0.42 });
  const corner = explainWindow(capture, options, 'separable', 'a', 'focus', 0, 0);
  assert.equal(corner.outer.nominal, 81);
  assert.ok(corner.outer.masked.some(part => part.status === 'beyond-sensor'));
  assert.ok(corner.outer.masked.some(part => part.status === 'saturated'));
  assert.equal(corner.outer.used + corner.outer.masked.reduce((sum, part) => sum + part.weight, 0), 81);
  const focus = explainWindow(capture, options, 'separable', 'a', 'focus', 9, 8);
  assert.ok(focus.current.response! > 0);
  assert.equal(focus.reconstructed, focus.current.response);
  assert.equal(focus.residual, 0);
  assert.equal(explainWindow(capture, options, 'separable', 'a', 'focus', 1, 0).reconstructed, null);
});

test('质量检查按四邻域合并同类坏点，类型不同或仅对角相邻不合并', () => {
  const grid = Uint8Array.from([0, 2, 2, 0, 0, 2, 5, 0, 2, 0, 5, 0]);
  const items = badRegions(grid, 4, { left: 0, top: 0, right: 4, bottom: 3 });
  assert.equal(items.length, 3);
  assert.deepEqual(items.map(x => [x.reason, x.pixels, x.touchesOuterEdge]),
    [['flat', 3, true], ['saturated', 2, true], ['flat', 1, true]]);
  assert.deepEqual(items[0].box, { left: 1, top: 0, right: 3, bottom: 2 });
});

test('一直不可取样区域与单焦面暂时缺失区分', () => {
  const capture = parsed();
  capture.sensor.dark[indexOf(4, 4)] = null;
  capture.fields[0].planes[1].pixels[indexOf(5, 4)] = null;
  const summary = captureHealth(capture, policy(), 1);
  const group = summary.fields[0];
  assert.equal(group.alwaysMissing, 1);
  assert.deepEqual(group.planes.map(row => row.badRegionCount), [1, 2, 1]);
  assert.deepEqual(group.planes.map(row => row.largest.length), [1, 1, 1]);
  assert.ok(group.planes[1].ranges);
  assert.throws(() => captureHealth(capture, policy(), 0), /limit/);
});
