import { lexical } from '../acquisition/stack.js';
import type { Particle } from '../particles/depth.js';
import { roundReading } from '../operators/focus.js';
import type { Landmark } from './labels.js';

export interface Pair {
  reference: string;
  prediction: string;
  xyError: number;
  zError: number;
  diameterError: number | null;
  kindAgrees: boolean | null;
}

export interface Assignment {
  pairs: Pair[];
  falsePositive: string[];
  missed: string[];
  blocked: string[];
}

interface Edge {
  to: number;
  opposite: number;
  remaining: number;
  cost: number;
  reference?: number;
  predicted?: number;
}

type Graph = Edge[][];

function link(graph: Graph, from: number, to: number, cost: number, reference?: number, predicted?: number): void {
  graph[from].push({ to, opposite: graph[to].length, remaining: 1, cost, reference, predicted });
  graph[to].push({ to: from, opposite: graph[from].length - 1, remaining: 0, cost: -cost });
}

function shortest(graph: Graph, source: number, destination: number, potential: Float64Array) {
  const dist = new Float64Array(graph.length);
  const previous = new Int32Array(graph.length);
  const via = new Int32Array(graph.length);
  const used = new Uint8Array(graph.length);
  dist.fill(Infinity);
  previous.fill(-1);
  dist[source] = 0;
  for (;;) {
    let node = -1;
    for (let i = 0; i < dist.length; i++) {
      if (!used[i] && Number.isFinite(dist[i]) && (node < 0 || dist[i] < dist[node])) node = i;
    }
    if (node < 0) break;
    used[node] = 1;
    for (let i = 0; i < graph[node].length; i++) {
      const edge = graph[node][i];
      if (!edge.remaining || used[edge.to]) continue;
      const cost = edge.cost + potential[node] - potential[edge.to];
      const next = dist[node] + cost;
      if (next < dist[edge.to]) {
        dist[edge.to] = next;
        previous[edge.to] = node;
        via[edge.to] = i;
      }
    }
  }
  if (previous[destination] < 0) return null;
  for (let i = 0; i < dist.length; i++) {
    if (Number.isFinite(dist[i])) potential[i] += dist[i];
  }
  return { previous, via };
}

function solve(graph: Graph, source: number, destination: number): void {
  const potential = new Float64Array(graph.length);
  for (;;) {
    const path = shortest(graph, source, destination, potential);
    if (!path) return;
    for (let node = destination; node !== source; node = path.previous[node]) {
      const start = path.previous[node];
      const edge = graph[start][path.via[node]];
      edge.remaining = 0;
      graph[node][edge.opposite].remaining = 1;
    }
  }
}

function errors(mark: Landmark, item: Particle) {
  const shape = item.representative.shape;
  return {
    xy: Math.hypot(mark.x - shape.centerX, mark.y - shape.centerY),
    z: Math.abs(mark.zMicrons - item.representative.zMicrons),
  };
}

interface Window {
  xy: number;
  z: number;
}

function allowed(mark: Landmark, item: Particle, window: Window): boolean {
  const distance = errors(mark, item);
  return distance.xy <= window.xy && distance.z <= window.z;
}

function connector(marks: Landmark[], items: Particle[], window: Window): Edge[] {
  if (marks.length === 0 || items.length === 0) return [];
  const offset = marks.length + 1;
  const sink = offset + items.length;
  const graph: Graph = Array.from({ length: sink + 1 }, () => []);
  for (let j = 0; j < items.length; j++) link(graph, offset + j, sink, 0);
  for (let i = 0; i < marks.length; i++) {
    link(graph, 0, i + 1, 0);
    for (let j = 0; j < items.length; j++) {
      const distance = errors(marks[i], items[j]);
      if (distance.xy > window.xy || distance.z > window.z) continue;
      const metric = Math.round(1e6 * (distance.xy / window.xy + distance.z / window.z));
      link(graph, i + 1, offset + j, metric, i, j);
    }
  }
  solve(graph, 0, sink);
  return graph.flatMap(edges => edges.filter(edge => edge.reference !== undefined && edge.remaining === 0));
}

function pair(mark: Landmark, item: Particle): Pair {
  const distance = errors(mark, item);
  return { reference: mark.id, prediction: item.id, xyError: roundReading(distance.xy), zError: roundReading(distance.z),
    diameterError: item.diameterMicrons === null ? null : roundReading(item.diameterMicrons - mark.diameterMicrons),
    kindAgrees: item.shape === null ? null : item.shape === mark.kind };
}

export function assign(marks: readonly Landmark[], detections: readonly Particle[], window: Window): Assignment {
  if (!Number.isFinite(window.xy) || !Number.isFinite(window.z) || window.xy <= 0 || window.z <= 0) {
    throw new RangeError('配对距离须为正');
  }
  const sorted = [...marks].sort((a, b) => lexical(a.id, b.id));
  const measured = detections.filter(item => item.status === 'measured').sort((a, b) => lexical(a.id, b.id));
  const pending = detections.filter(item => item.status === 'pending');
  const links = connector(sorted, measured, window);
  const pairs = links.map(edge => pair(sorted[edge.reference!], measured[edge.predicted!]));
  const found = new Set(pairs.map(pair => pair.reference));
  const used = new Set(pairs.map(pair => pair.prediction));
  const falsePositive = measured.filter(item => !used.has(item.id)).map(item => item.id);
  const missed: string[] = [];
  const blocked: string[] = [];
  for (const mark of sorted) {
    if (found.has(mark.id)) continue;
    if (pending.some(item => allowed(mark, item, window))) blocked.push(mark.id);
    else missed.push(mark.id);
  }
  return { pairs, falsePositive, missed, blocked };
}
