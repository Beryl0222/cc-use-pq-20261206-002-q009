import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkBundle, createBundle, diffBundles, fingerprint, readJson, replayBundle, stable, writeBundle } from '../src/archive/bundle.js';
import { assign } from '../src/validation/assign.js';
import { readLabels, readPanel, type Landmark } from '../src/validation/labels.js';
import { readCandidates, runStudy } from '../src/validation/study.js';
import { blank, measuredMark, policy, scan } from './synthetic.js';

function marker(id: string, x: number, y = 5): Landmark {
  return { id, field: 'a', x, y, zMicrons: 0, diameterMicrons: 5, kind: 'compact' };
}

function panelData() {
  return { schema: 1, xyRadius: 1.6, zRadius: 10, units: [
    { set: 'development', sample: 'sheet-1', capture: scan('develop'),
      labels: { capture: 'develop', points: [marker('one', 9, 8)] } },
    { set: 'holdout', sample: 'sheet-2', capture: blank('reserved'),
      labels: { capture: 'reserved', points: [] } },
  ] };
}

test('一对一匹配先尽量覆盖人工标记，再按限制减少定位误差', () => {
  const detections = [measuredMark('left', 4.8, 0), measuredMark('right', 6, 0)];
  const marks = [marker('first', 5), marker('second', 4.2)];
  const result = assign(marks, detections, { xy: 1.1, z: 1 });
  assert.deepEqual(result.pairs.map(pair => [pair.reference, pair.prediction]),
    [['first', 'right'], ['second', 'left']]);
  assert.deepEqual(result.falsePositive, []);
  assert.deepEqual(result.missed, []);
  assert.deepEqual(result.blocked, []);
  assert.deepEqual(assign(marks.reverse(), detections.reverse(), { xy: 1.1, z: 1 }), result);
  assert.throws(() => assign(marks, detections, { xy: NaN, z: 1 }), /配对距离/);
});

test('没有足够的深度证据归入待核，不误报配对成功', () => {
  const candidate = measuredMark('check', 7, 1);
  candidate.status = 'pending';
  candidate.diameterMicrons = null;
  const wrong = measuredMark('distant', 9, 21);
  const result = assign([marker('a', 7), marker('b', 9)], [candidate, wrong], { xy: 0.9, z: 2 });
  assert.deepEqual(result.pairs, []);
  assert.deepEqual(result.missed, ['b']);
  assert.deepEqual(result.blocked, ['a']);
  assert.deepEqual(result.falsePositive, ['distant']);
});

test('标签必须指向已登记的影像包和有效视场位置', () => {
  const capture = scan('reference');
  assert.throws(() => readLabels({ capture: 'z', points: [] }, capture), /编号一致/);
  assert.throws(() => readLabels({ capture: 'reference', points: [marker('point', 21)] }, capture), /points/);
  const duplicates = [marker('point-a', 3), marker('point-b', 3)];
  assert.throws(() => readLabels({ capture: 'reference', points: duplicates }, capture), /重复标记/);
  const result = readLabels({ capture: 'reference', points: [marker('point-z', 5), marker('point-a', 3)] }, capture);
  assert.deepEqual(result.points.map(point => point.id), ['point-a', 'point-z']);
});

test('同一试样不能作为开发和留出两种用途，影像包也不能重复统计', () => {
  const raw = panelData();
  raw.units[1].sample = raw.units[0].sample;
  assert.throws(() => readPanel(raw), /不能跨/);
  raw.units[1].sample = 'sheet-2';
  raw.units[1].capture.id = 'develop';
  raw.units[1].labels.capture = 'develop';
  assert.throws(() => readPanel(raw), /编号重复/);
  assert.throws(() => readCandidates([{ name: 'one', policy: {} }, { name: 'one', policy: {} }]), /名称重复/);
});

test('开发组选择确定后，留出组仅报告该组参数结果', () => {
  const panel = readPanel(panelData());
  const choices = readCandidates([
    { name: 'a-too-strict', policy: { minResponse: 1.5 } },
    { name: 'z-detectable', policy: policy() },
  ]);
  const result = runStudy(panel, choices, 'separable');
  assert.equal(result.selected, 'z-detectable');
  assert.equal(result.development[0].metrics.matched, 1);
  assert.equal(result.development[1].metrics.missed, 1);
  assert.equal(result.development[1].metrics.recall, 0);
  assert.equal(result.holdout.metrics.references, 0);
  assert.equal(result.holdout.metrics.precision, null);
  assert.equal(result.holdout.metrics.recall, null);
  assert.deepEqual(result.holdout.runs.map(row => row.capture), ['reserved']);
  panel.units.find(unit => unit.set === 'holdout')!.labels.points.push(marker('unseen', 5, 6));
  const changed = runStudy(panel, choices, 'separable');
  assert.equal(changed.selected, result.selected);
  assert.deepEqual(changed.development, result.development);
  assert.equal(changed.holdout.metrics.missed, 1);
});

test('归档可复算且能分别发现输入、参数和报告受损', () => {
  const bundle = createBundle(scan(), policy(), 'separable');
  const result = replayBundle(bundle);
  assert.equal(result.report.totals.measured, 1);
  assert.equal(result.manifest.engine, 'separable');
  assert.equal(fingerprint(bundle.report), result.manifest.result);
  const input = structuredClone(bundle);
  (input.input as ReturnType<typeof scan>).sensor.dark[2] = null;
  assert.throws(() => checkBundle(input), /archive.input/);
  const parameters = structuredClone(bundle);
  (parameters.policy as ReturnType<typeof policy>).edgeInset++;
  assert.throws(() => checkBundle(parameters), /archive.policy/);
  const damaged = structuredClone(bundle);
  (damaged.report as { capture: string }).capture = 'wrong';
  assert.throws(() => checkBundle(damaged), /archive.report/);
  damaged.manifest.result = fingerprint(damaged.report);
  assert.throws(() => replayBundle(damaged), /无法重现/);
  assert.equal(stable({ x: 1, y: [true, null] }), stable({ y: [true, null], x: 1 }));
  assert.throws(() => stable({ x: Infinity }), /非有限数/);
});

test('同一采样的参数复核报告粒子移出，拒绝与另一影像相减', () => {
  const initial = createBundle(scan(), policy(), 'separable');
  const after = createBundle(scan(), policy({ minResponse: 1.5 }), 'direct');
  const changes = diffBundles(initial, after);
  assert.equal(changes.changedPolicy, true);
  assert.deepEqual(changes.fields[0].measured, [1, 0]);
  assert.equal(changes.fields[0].removed.length, 1);
  assert.deepEqual(changes.fields[0].added, []);
  assert.throws(() => diffBundles(initial, createBundle(blank('unrelated'), policy(), 'direct')), /相同采样包/);
});

test('并发写同一归档只允许一个成功并保留有效内容', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'shadow-test-'));
  const path = join(folder, 'artifact.json');
  try {
    const a = createBundle(scan(), policy(), 'separable');
    const b = createBundle(blank('empty'), policy(), 'separable');
    const writes = await Promise.allSettled([writeBundle(path, a), writeBundle(path, b)]);
    assert.equal(writes.filter(row => row.status === 'fulfilled').length, 1);
    assert.equal(writes.filter(row => row.status === 'rejected').length, 1);
    assert.deepEqual(await readdir(folder), ['artifact.json']);
    const survived = await readJson(path);
    assert.ok([a.manifest.capture, b.manifest.capture].includes(replayBundle(survived).manifest.capture));
    const before = await readFile(path, 'utf8');
    await assert.rejects(() => writeBundle(path, a), /EEXIST/);
    assert.equal(await readFile(path, 'utf8'), before);
    await assert.rejects(() => readJson(path, 20), /超出/);
    const broken = join(folder, 'broken.json');
    await writeFile(broken, Buffer.from([0xff, 0xfe]));
    await assert.rejects(() => readJson(broken), /不是有效 UTF-8/);
  } finally {
    await rm(folder, { recursive: true });
  }
});

test('真实命令行验收读入、运行和复算，参数错误返回非零', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'shadow-cli-'));
  const input = join(folder, 'capture.json');
  const archive = join(folder, 'archive.json');
  const cli = (...args: string[]) => spawnSync(process.execPath, ['dist/src/cli.js', ...args], { encoding: 'utf8' });
  try {
    await writeFile(input, JSON.stringify(scan()));
    const help = cli();
    assert.equal(help.status, 0, help.stderr);
    assert.ok(JSON.parse(help.stdout).commands.includes('freeze'));
    const run = cli('inspect', '--capture', input);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).totals.measured, 1);
    const frozen = cli('freeze', '--capture', input, '--output', archive);
    assert.equal(frozen.status, 0, frozen.stderr);
    const replay = cli('replay', '--archive', archive);
    assert.equal(replay.status, 0, replay.stderr);
    assert.equal(JSON.parse(replay.stdout).report.totals.measured, 1);
    const wrong = cli('inspect', '--capture', input, '--backend', 'guess');
    assert.equal(wrong.status, 2);
    assert.match(wrong.stderr, /须为 direct 或 separable/);
    const duplicate = cli('inspect', '--capture', input, '--capture', input);
    assert.equal(duplicate.status, 2);
    assert.match(duplicate.stderr, /选项重复/);
  } finally {
    await rm(folder, { recursive: true });
  }
});
