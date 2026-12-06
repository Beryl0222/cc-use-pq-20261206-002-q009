import { backend as parseBackend, demand, identifier, integer, parsePolicy, parseStack } from './acquisition/stack.js';
import { explainWindow } from './operators/explain.js';
import { captureHealth } from './radiometry/health.js';
import { compareControls, readControlSeries } from './report/controls.js';
import { depthProfile } from './report/profile.js';
import { annotationMap } from './report/raster.js';
import { createBundle, diffBundles, readJson, replayBundle, writeBundle } from './archive/bundle.js';
import { densityCsv, particleTrace, traceFocus } from './report/trace.js';
import { compareOperators, explainPixel, inspect } from './run/inspect.js';
import { readPanel } from './validation/labels.js';
import { readCandidates, runStudy } from './validation/study.js';

const commands = {
  inspect: ['capture', 'policy', 'backend'],
  compare: ['capture', 'policy'],
  pixel: ['capture', 'policy', 'backend', 'field', 'plane', 'x', 'y'],
  trace: ['capture', 'policy', 'backend', 'field', 'x', 'y', 'radius'],
  particle: ['capture', 'policy', 'backend', 'field', 'id'],
  csv: ['capture', 'policy', 'backend'],
  freeze: ['capture', 'policy', 'backend', 'output'],
  replay: ['archive'],
  diff: ['left', 'right'],
  study: ['panel', 'policies', 'backend'],
  controls: ['series', 'policy', 'backend'],
  health: ['capture', 'policy', 'limit'],
  window: ['capture', 'policy', 'backend', 'field', 'plane', 'x', 'y'],
  raster: ['capture', 'policy', 'backend', 'field', 'plane', 'left', 'top', 'right', 'bottom'],
  profile: ['capture', 'policy', 'backend', 'breaks'],
} as const;

type Command = keyof typeof commands;

function help() {
  return { usage: 'npm start -- <命令> --<选项> <值>', commands: Object.keys(commands), options: commands };
}

class Args {
  private readonly values = new Map<string, string>();

  constructor(args: string[], allowed: readonly string[]) {
    demand(args.length % 2 === 0, 'args', '每个选项需要一个值');
    for (let i = 0; i < args.length; i += 2) {
      const flag = args[i];
      const value = args[i + 1];
      const name = flag.slice(2);
      demand(flag.startsWith('--') && allowed.includes(name), flag, '未知选项');
      demand(!this.values.has(name), flag, '选项重复');
      demand(value && !value.startsWith('--'), flag, '缺少值');
      this.values.set(name, value);
    }
  }

  get(name: string, fallback?: string): string {
    const value = this.values.get(name) ?? fallback;
    demand(value !== undefined, '--' + name, '缺少必填参数');
    return value;
  }

  has(name: string): boolean {
    return this.values.has(name);
  }

  coordinate(name: string): number {
    const input = this.get(name);
    demand(/^\d+$/.test(input), '--' + name, '应为像素索引');
    return integer(Number(input), name, 0, 1024);
  }
}

async function execute(command: Command, options: Args) {
  if (command === 'replay') return replayBundle(await readJson(options.get('archive')));
  if (command === 'diff') {
    const left = await readJson(options.get('left'));
    const right = await readJson(options.get('right'));
    return diffBundles(left, right);
  }
  const backend = parseBackend(options.get('backend', 'separable'));
  if (command === 'study') {
    const panel = readPanel(await readJson(options.get('panel')));
    const candidates = readCandidates(await readJson(options.get('policies'), 128 * 1024));
    return runStudy(panel, candidates, backend);
  }
  const policy = parsePolicy(options.has('policy') ? await readJson(options.get('policy'), 128 * 1024) : undefined);
  if (command === 'controls') return compareControls(await readJson(options.get('series')).then(readControlSeries), policy, backend);
  const data = await readJson(options.get('capture'));
  if (command === 'freeze') {
    const path = options.get('output');
    const bundle = createBundle(data, policy, backend);
    await writeBundle(path, bundle);
    return { path, manifest: bundle.manifest };
  }
  const capture = parseStack(data);
  switch (command) {
    case 'inspect':
      return inspect(capture, policy, backend);
    case 'health':
      return captureHealth(capture, policy, options.has('limit') ? options.coordinate('limit') : undefined);
    case 'window':
      return explainWindow(capture, policy, backend, identifier(options.get('field'), 'field'),
        identifier(options.get('plane'), 'plane'), options.coordinate('x'), options.coordinate('y'));
    case 'raster':
      return annotationMap(capture, policy, backend, { field: identifier(options.get('field'), 'field'),
        plane: identifier(options.get('plane'), 'plane'), box: { left: options.coordinate('left'),
          top: options.coordinate('top'), right: options.coordinate('right'), bottom: options.coordinate('bottom') } });
    case 'profile':
      return depthProfile(capture, inspect(capture, policy, backend), await readJson(options.get('breaks'), 16384));
    case 'compare':
      return compareOperators(capture, policy);
    case 'csv':
      return densityCsv(inspect(capture, policy, backend));
    case 'pixel':
      return explainPixel(capture, policy, backend, identifier(options.get('field'), 'field'),
        identifier(options.get('plane'), 'plane'), options.coordinate('x'), options.coordinate('y'));
    case 'trace':
      return traceFocus(capture, policy, backend, { field: identifier(options.get('field'), 'field'),
        x: options.coordinate('x'), y: options.coordinate('y'),
        radius: options.has('radius') ? options.coordinate('radius') : 0 });
    case 'particle':
      return particleTrace(capture, policy, backend, identifier(options.get('field'), 'field'), options.get('id'));
  }
}

async function main(args: string[]): Promise<number> {
  if (!args.length || (args.length === 1 && args[0] === '--help')) {
    process.stdout.write(JSON.stringify(help(), null, 2) + '\n');
    return 0;
  }
  const name = args[0];
  demand(Object.hasOwn(commands, name), 'command', '未知命令 ' + name);
  const command = name as Command;
  const result = await execute(command, new Args(args.slice(1), commands[command]));
  if (typeof result === 'string') process.stdout.write(result);
  else process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write((error instanceof Error ? error.message : String(error)) + '\n');
  process.exitCode = 2;
}
