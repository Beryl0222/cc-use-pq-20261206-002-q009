import { demand, identifier, inside, lexical, obj, parseStack, real, type FrameSet } from '../acquisition/stack.js';

export interface Landmark {
  id: string;
  field: string;
  x: number;
  y: number;
  zMicrons: number;
  diameterMicrons: number;
  kind: 'compact' | 'elongated';
}

export interface LabelSet {
  capture: string;
  points: Landmark[];
}

export interface TrainingUnit {
  set: 'development' | 'holdout';
  sample: string;
  capture: FrameSet;
  labels: LabelSet;
}

export interface Panel {
  schema: 1;
  units: TrainingUnit[];
  xyRadius: number;
  zRadius: number;
}

function label(value: unknown, capture: FrameSet, i: number): Landmark {
  const path = 'labels.points[' + i + ']';
  const row = obj(value, path);
  const fieldId = identifier(row.field, path + '.field');
  const field = capture.fields.find(item => item.id === fieldId);
  demand(field, path + '.field', '视场未登记');
  const x = real(row.x, path + '.x', 0, capture.sensor.width);
  const y = real(row.y, path + '.y', 0, capture.sensor.height);
  demand(inside(field.analysis, x, y), path, '标记落在观察区外');
  const heights = field.planes.map(plane => plane.zMicrons);
  const zMicrons = real(row.zMicrons, path + '.zMicrons', Math.min(...heights), Math.max(...heights));
  const kind = row.kind;
  demand(kind === 'compact' || kind === 'elongated', path + '.kind', '未识别形态');
  return { id: identifier(row.id, path + '.id'), field: fieldId, x, y, zMicrons, kind,
    diameterMicrons: real(row.diameterMicrons, path + '.diameterMicrons', 0.1, 10_000) };
}

export function readLabels(value: unknown, capture: FrameSet): LabelSet {
  const row = obj(value, 'labels');
  demand(row.capture === capture.id, 'labels.capture', '人工记录应与影像包编号一致');
  demand(Array.isArray(row.points) && row.points.length <= 800, 'labels.points', '人工记录最多 800 项');
  const points = row.points.map((item, i) => label(item, capture, i));
  const identity = new Set<string>();
  const locations = new Set<string>();
  for (const point of points) {
    demand(!identity.has(point.id), 'labels.points', '人工记录编号重复');
    identity.add(point.id);
    const location = [point.field, point.x, point.y, point.zMicrons].join(':');
    demand(!locations.has(location), 'labels.points', '同一空间位置重复标记');
    locations.add(location);
  }
  points.sort((a, b) => lexical(a.field, b.field) || lexical(a.id, b.id));
  return { capture: capture.id, points };
}

function unit(value: unknown, index: number): TrainingUnit {
  const row = obj(value, 'panel.units[' + index + ']');
  const set = row.set;
  demand(set === 'development' || set === 'holdout', 'panel.units.set', '需标明开发或留出组');
  const capture = parseStack(row.capture);
  return { set, sample: identifier(row.sample, 'panel.units.sample'), capture, labels: readLabels(row.labels, capture) };
}

export function readPanel(value: unknown): Panel {
  const row = obj(value, 'panel');
  demand(row.schema === 1, 'panel.schema', '未知版本');
  demand(Array.isArray(row.units) && row.units.length >= 2 && row.units.length <= 16,
    'panel.units', '各组至少一份，合计最多 16 份');
  const units = row.units.map(unit);
  const sets = new Map<string, TrainingUnit['set']>();
  const captures = new Set<string>();
  let pixels = 0;
  let holdout = false;
  let development = false;
  for (const item of units) {
    const other = sets.get(item.sample);
    demand(other === undefined || other === item.set, 'panel.units.sample', '同一试样不能跨开发和留出组');
    demand(!captures.has(item.capture.id), 'panel.units.capture', '影像包编号重复');
    sets.set(item.sample, item.set);
    captures.add(item.capture.id);
    holdout ||= item.set === 'holdout';
    development ||= item.set === 'development';
    const count = item.capture.fields.reduce((sum, field) => sum + field.planes.length, 0);
    pixels += count * item.capture.sensor.width * item.capture.sensor.height;
  }
  demand(holdout && development, 'panel.units', '需同时提供开发和留出组');
  demand(pixels <= 6_000_000, 'panel.units', '面板采样量过大');
  units.sort((a, b) => lexical(a.capture.id, b.capture.id));
  return { schema: 1, units, xyRadius: real(row.xyRadius, 'panel.xyRadius', 0.1, 32),
    zRadius: real(row.zRadius, 'panel.zRadius', 0.1, 500) };
}
