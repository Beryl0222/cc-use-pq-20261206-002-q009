import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { blank, scan, indexOf } from './synthetic.js';

const stage = await mkdtemp(join(tmpdir(), 'shadow-inspect-'));
const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath, ['dist/src/cli.js', ...args], { encoding: 'utf8' }));
try {
  const input = join(stage, 'capture.json');
  const archive = join(stage, 'archive.json');
  const controls = join(stage, 'controls.json');
  const capture = scan('demo-treated');
  capture.fields[0].planes[0].pixels[indexOf(5, 5)] = null;
  await writeFile(input, JSON.stringify(capture));
  await writeFile(controls, JSON.stringify({ schema: 1, minArea: 100, minCoverage: 0.9,
    runs: [{ material: 'compare-sheet', treatment: capture, blank: blank('demo-blank') }] }));
  const result = cli('inspect', '--capture', input);
  assert.equal(result.totals.measured, 1);
  assert.ok(result.totals.areaMicrons2 < 15 * 13 * 9);
  const parity = cli('compare', '--capture', input);
  assert.equal(parity.agreement, true);
  assert.ok(parity.direct.taps > parity.separable.taps);
  const frozen = cli('freeze', '--capture', input, '--output', archive);
  const replay = cli('replay', '--archive', archive);
  assert.equal(replay.manifest.result, frozen.manifest.result);
  assert.deepEqual(replay.report.totals, result.totals);
  const comparison = cli('controls', '--series', controls);
  assert.equal(comparison.pairs[0].blank.count, 0);
  assert.ok(comparison.pairs[0].netPerSquareMillimeter > 0);
  console.log(JSON.stringify({ measured: result.totals.measured, sampledArea: result.totals.areaMicrons2,
    sameOperators: parity.agreement, taps: { direct: parity.direct.taps, separable: parity.separable.taps },
    replayed: replay.manifest.result === frozen.manifest.result, control: comparison.usable[0] }, null, 2));
} finally {
  await rm(stage, { recursive: true });
}
