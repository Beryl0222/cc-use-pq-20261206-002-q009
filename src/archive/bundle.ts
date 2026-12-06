import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { backend as parseBackend, demand, obj, parsePolicy, parseStack, type Backend } from '../acquisition/stack.js';
import { inspect, type Report } from '../run/inspect.js';

const maxBytes = 96 * 1024 * 1024;

export function stable(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('归档不能存入非有限数');
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + stable(row[key])).join(',') + '}';
  }
  throw new TypeError('归档只接受普通 JSON 数据');
}

export function fingerprint(value: unknown): string {
  return createHash('sha256').update(stable(value)).digest('hex');
}

interface Manifest {
  capture: string;
  policy: string;
  result: string;
  engine: Backend;
}

interface FrozenBundle {
  schema: 1;
  input: unknown;
  policy: unknown;
  manifest: Manifest;
  report: unknown;
}

function digest(value: unknown, field: string): string {
  demand(typeof value === 'string' && /^[a-f0-9]{64}$/.test(value), field, '校验值格式无效');
  return value;
}

export function createBundle(input: unknown, custom: unknown, backend: Backend): FrozenBundle {
  const capture = parseStack(input);
  const policy = parsePolicy(custom);
  const report = inspect(capture, policy, backend);
  return { schema: 1, input: capture, policy, report,
    manifest: { capture: fingerprint(capture), policy: fingerprint(policy), result: fingerprint(report), engine: backend } };
}

export function checkBundle(value: unknown) {
  const row = obj(value, 'archive');
  demand(row.schema === 1, 'archive.schema', '未知归档版本');
  const manifest = obj(row.manifest, 'archive.manifest');
  const capture = parseStack(row.input);
  const policy = parsePolicy(row.policy);
  const expected: Manifest = {
    capture: digest(manifest.capture, 'archive.manifest.capture'),
    policy: digest(manifest.policy, 'archive.manifest.policy'),
    result: digest(manifest.result, 'archive.manifest.result'),
    engine: parseBackend(manifest.engine),
  };
  demand(fingerprint(capture) === expected.capture, 'archive.input', '输入内容与归档校验值不一致');
  demand(fingerprint(policy) === expected.policy, 'archive.policy', '参数内容与归档校验值不一致');
  demand(fingerprint(row.report) === expected.result, 'archive.report', '报告内容与归档校验值不一致');
  return { capture, policy, expected };
}

export function replayBundle(value: unknown): { manifest: Manifest; report: Report } {
  const { capture, policy, expected } = checkBundle(value);
  const report = inspect(capture, policy, expected.engine);
  demand(fingerprint(report) === expected.result, 'archive.replay', '当前算子无法重现归档结果');
  return { manifest: expected, report };
}

export async function readJson(path: string, limit = maxBytes): Promise<unknown> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const file = await handle.stat();
    demand(file.isFile() && file.size <= limit, path, '文件超出读取上限或不是普通文件');
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const piece = Buffer.allocUnsafe(64 * 1024);
      const { bytesRead } = await handle.read(piece, 0, piece.length, offset);
      if (!bytesRead) break;
      offset += bytesRead;
      demand(offset <= limit, path, '文件超出读取上限');
      parts.push(piece.subarray(0, bytesRead));
    }
    let source: string;
    try {
      source = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
    } catch {
      throw new TypeError(path + '：不是有效 UTF-8');
    }
    try {
      return JSON.parse(source) as unknown;
    } catch (err) {
      throw new TypeError(path + '：无效 JSON', { cause: err });
    }
  } finally {
    await handle.close();
  }
}

async function flushDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function writeBundle(destination: string, bundle: FrozenBundle): Promise<void> {
  const directory = dirname(destination);
  const stage = join(directory, '.' + basename(destination) + '.' + randomUUID() + '.tmp');
  const payload = stable(bundle) + '\n';
  demand(Buffer.byteLength(payload) <= maxBytes, destination, '归档超出写入上限');
  let staged = false;
  try {
    const handle = await open(stage, 'wx', 0o600);
    staged = true;
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await link(stage, destination);
    await flushDirectory(directory);
  } finally {
    if (staged) await unlink(stage);
  }
}

interface ChangedField {
  id: string;
  measured: [number, number];
  pending: [number, number];
  area: [number, number];
  changed: string[];
  added: string[];
  removed: string[];
}

function fieldDiff(before: Report['fields'][number], after: Report['fields'][number]): ChangedField {
  const prior = new Map(before.particles.map(item => [item.id, item]));
  const latest = new Map(after.particles.map(item => [item.id, item]));
  const added = [...latest.keys()].filter(key => !prior.has(key));
  const removed = [...prior.keys()].filter(key => !latest.has(key));
  const changed = [...latest.keys()].filter(key => prior.has(key) && fingerprint(latest.get(key)) !== fingerprint(prior.get(key)));
  return { id: before.id, measured: [before.histogram.measured, after.histogram.measured],
    pending: [before.histogram.pending, after.histogram.pending], area: [before.coverage.areaMicrons2, after.coverage.areaMicrons2],
    added, removed, changed };
}

export function diffBundles(left: unknown, right: unknown) {
  const before = replayBundle(left);
  const after = replayBundle(right);
  demand(before.manifest.capture === after.manifest.capture, 'archive.diff', '参数复核只能对照相同采样包');
  const fields = before.report.fields.map((field, i) => fieldDiff(field, after.report.fields[i]));
  return {
    capture: before.report.capture,
    changedPolicy: before.manifest.policy !== after.manifest.policy,
    leftEngine: before.manifest.engine,
    rightEngine: after.manifest.engine,
    fields,
  };
}
