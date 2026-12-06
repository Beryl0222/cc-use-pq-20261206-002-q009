export class ScanError extends Error {
  constructor(readonly field: string, message: string) {
    super(field + '：' + message);
    this.name = 'ScanError';
  }
}

export function demand(ok: unknown, field: string, message: string): asserts ok {
  if (!ok) throw new ScanError(field, message);
}

export interface Rectangle {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type Pixel = number | null;

export interface Sensor {
  width: number;
  height: number;
  pitchMicrons: number;
  saturation: number;
  dark: Pixel[];
  flat: Pixel[];
}

export interface Plane {
  id: string;
  zMicrons: number;
  exposure: number;
  pixels: Pixel[];
}

export interface Field {
  id: string;
  analysis: Rectangle;
  planes: Plane[];
}

export interface FrameSet {
  schema: 1;
  id: string;
  sensor: Sensor;
  fields: Field[];
}

export type Backend = 'direct' | 'separable';

export interface Policy {
  inner: number[];
  outer: number[];
  minSupport: number;
  minFlat: number;
  exposureReference: number;
  minResponse: number;
  focusMargin: number;
  footprintFraction: number;
  proximity: number;
  minimumArea: number;
  edgeInset: number;
  bins: number[];
  maxCandidates: number;
}

export const defaults: Readonly<Policy> = Object.freeze({
  inner: [1, 2, 1],
  outer: [1, 2, 3, 2, 1],
  minSupport: 0.72,
  minFlat: 80,
  exposureReference: 1,
  minResponse: 0.08,
  focusMargin: 0.12,
  footprintFraction: 0.32,
  proximity: 2,
  minimumArea: 2,
  edgeInset: 2,
  bins: [8, 16, 32],
  maxCandidates: 160,
});

export function obj(value: unknown, name: string): Record<string, unknown> {
  demand(value && typeof value === 'object' && !Array.isArray(value), name, '应为对象');
  return value as Record<string, unknown>;
}

function array(value: unknown, name: string, min: number, max: number): unknown[] {
  demand(Array.isArray(value) && value.length >= min && value.length <= max, name,
    '数组长度应在 ' + min + ' 到 ' + max + ' 之间');
  return value;
}

export function real(value: unknown, name: string, min: number, max: number): number {
  demand(typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max,
    name, '必须为范围内有限数，范围 ' + min + ' 到 ' + max);
  return value;
}

export function integer(value: unknown, name: string, min: number, max: number): number {
  const number = real(value, name, min, max);
  demand(Number.isInteger(number), name, '应为整数');
  return number;
}

export function identifier(value: unknown, name: string): string {
  demand(typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(value), name, '编号格式无效');
  return value;
}

function distinct(values: readonly string[], name: string): void {
  demand(new Set(values).size === values.length, name, '编号重复');
}

function pixels(value: unknown, name: string, count: number, saturation: number): Pixel[] {
  return array(value, name, count, count).map((entry, index) =>
    entry === null ? null : integer(entry, name + '[' + index + ']', 0, saturation));
}

function sensor(value: unknown): Sensor {
  const row = obj(value, 'sensor');
  const width = integer(row.width, 'sensor.width', 5, 1024);
  const height = integer(row.height, 'sensor.height', 5, 1024);
  demand(width * height <= 360_000, 'sensor', '视场像素过多');
  const saturation = integer(row.saturation, 'sensor.saturation', 100, 65_535);
  return {
    width, height, saturation,
    pitchMicrons: real(row.pitchMicrons, 'sensor.pitchMicrons', 0.1, 100),
    dark: pixels(row.dark, 'sensor.dark', width * height, saturation),
    flat: pixels(row.flat, 'sensor.flat', width * height, saturation),
  };
}

function rectangle(value: unknown, device: Sensor, name: string): Rectangle {
  const row = obj(value, name);
  const left = integer(row.left, name + '.left', 0, device.width - 1);
  const top = integer(row.top, name + '.top', 0, device.height - 1);
  return {
    left, top,
    right: integer(row.right, name + '.right', left + 1, device.width),
    bottom: integer(row.bottom, name + '.bottom', top + 1, device.height),
  };
}

function parsePlane(value: unknown, name: string, device: Sensor): Plane {
  const row = obj(value, name);
  return {
    id: identifier(row.id, name + '.id'),
    zMicrons: real(row.zMicrons, name + '.zMicrons', -10_000, 10_000),
    exposure: real(row.exposure, name + '.exposure', 0.05, 40),
    pixels: pixels(row.pixels, name + '.pixels', device.width * device.height, device.saturation),
  };
}

function field(value: unknown, name: string, device: Sensor): Field {
  const row = obj(value, name);
  const list = array(row.planes, name + '.planes', 2, 24);
  const planes = list.map((item, index) => parsePlane(item, name + '.planes[' + index + ']', device));
  distinct(planes.map(plane => plane.id), name + '.planes.id');
  planes.sort((a, b) => a.zMicrons - b.zMicrons);
  for (let i = 1; i < planes.length; i++) {
    demand(planes[i].zMicrons > planes[i - 1].zMicrons, name + '.planes', '焦面高度重复');
  }
  return {
    id: identifier(row.id, name + '.id'),
    analysis: rectangle(row.analysis, device, name + '.analysis'),
    planes,
  };
}

export function parseStack(value: unknown): FrameSet {
  const row = obj(value, 'capture');
  demand(row.schema === 1, 'capture.schema', '未知版本');
  const device = sensor(row.sensor);
  const rawFields = array(row.fields, 'capture.fields', 1, 48);
  let total = 0;
  for (const item of rawFields) {
    const rawPlanes = array(obj(item, 'field').planes, 'field.planes', 2, 24);
    total += rawPlanes.length * device.width * device.height;
  }
  demand(total <= 6_000_000, 'capture.fields', '单次输入的采样总量过大');
  const fields = rawFields.map((item, index) => field(item, 'fields[' + index + ']', device));
  distinct(fields.map(row => row.id), 'capture.fields.id');
  fields.sort((a, b) => lexical(a.id, b.id));
  return { schema: 1, id: identifier(row.id, 'capture.id'), sensor: device, fields };
}

function taps(value: unknown, name: string): number[] {
  const parsed = array(value, name, 3, 15).map((item, i) => integer(item, name + '[' + i + ']', 0, 128));
  demand(parsed.length % 2 === 1, name, '核宽应为奇数');
  const center = (parsed.length - 1) / 2;
  demand(parsed[center] > 0 && parsed[0] > 0, name, '中心及两端须有正权重');
  for (let i = 0; i < center; i++) {
    demand(parsed[i] === parsed[parsed.length - 1 - i], name, '核权重须关于中心对称');
    demand(parsed[i] <= parsed[i + 1], name, '权重须向中心非递减');
  }
  return parsed;
}

function bins(value: unknown): number[] {
  const parsed = array(value, 'policy.bins', 1, 16)
    .map((item, i) => real(item, 'policy.bins[' + i + ']', 0.1, 10_000));
  for (let i = 1; i < parsed.length; i++) {
    demand(parsed[i] > parsed[i - 1], 'policy.bins', '尺寸分界须严格递增');
  }
  return parsed;
}

export function parsePolicy(value: unknown = {}): Policy {
  const passed = obj(value, 'policy');
  for (const name of Object.keys(passed)) {
    demand(Object.hasOwn(defaults, name), 'policy.' + name, '未知选项');
  }
  const row = { ...defaults, ...passed };
  const inner = taps(row.inner, 'policy.inner');
  const outer = taps(row.outer, 'policy.outer');
  demand(outer.length > inner.length, 'policy.outer', '外层核须比内层核宽');
  return {
    inner, outer,
    minSupport: real(row.minSupport, 'policy.minSupport', 0.35, 1),
    minFlat: integer(row.minFlat, 'policy.minFlat', 1, 65_535),
    exposureReference: real(row.exposureReference, 'policy.exposureReference', 0.05, 40),
    minResponse: real(row.minResponse, 'policy.minResponse', 0.001, 2),
    focusMargin: real(row.focusMargin, 'policy.focusMargin', 0, 0.7),
    footprintFraction: real(row.footprintFraction, 'policy.footprintFraction', 0.1, 0.95),
    proximity: integer(row.proximity, 'policy.proximity', 1, 8),
    minimumArea: integer(row.minimumArea, 'policy.minimumArea', 1, 64),
    edgeInset: integer(row.edgeInset, 'policy.edgeInset', 0, 24),
    bins: bins(row.bins),
    maxCandidates: integer(row.maxCandidates, 'policy.maxCandidates', 4, 600),
  };
}

export function backend(value: unknown): Backend {
  demand(value === 'direct' || value === 'separable', 'backend', '须为 direct 或 separable');
  return value;
}

export function inside(region: Rectangle, x: number, y: number): boolean {
  return x >= region.left && x < region.right && y >= region.top && y < region.bottom;
}

export function intersects(a: Rectangle, b: Rectangle): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

export function lexical(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function validateRegion(region: Rectangle, inset: number, fieldId: string): void {
  demand(region.right - region.left > 2 * inset && region.bottom - region.top > 2 * inset,
    'fields.' + fieldId + '.analysis', '排除外缘后未剩可分析区域');
}
