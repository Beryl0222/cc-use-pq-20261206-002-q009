import { intersects, lexical, type Policy } from '../acquisition/stack.js';
import { roundReading, type Response } from '../operators/focus.js';
import { matchScore, type Components, type Footprint, type Peak, type Shape } from './footprints.js';

export type DepthReason = 'fork' | 'unsampled-focus' | 'similar-focus' | 'cropped' | 'missing-neighbor' | 'outside-coverage';

export interface Link {
  from: string;
  to: string;
  overlap: number;
}

export interface View {
  key: string;
  plane: string;
  zMicrons: number;
  peak: Peak;
  shape: Shape;
  incomplete: boolean;
  edge: boolean;
}

export interface Particle {
  id: string;
  views: View[];
  links: Link[];
  status: 'measured' | 'pending';
  reasons: DepthReason[];
  representative: View;
  depthMicrons: number | null;
  areaMicrons2: number | null;
  diameterMicrons: number | null;
  shape: 'elongated' | 'compact' | null;
}

export interface DepthResult {
  particles: Particle[];
  withheld: boolean;
  reason: 'plane-capacity' | 'field-capacity' | null;
}

interface GraphNode {
  view: Footprint;
  planeIndex: number;
  edges: Neighbor[];
}

interface Neighbor {
  remote: number;
  overlap: number;
}

function byPlane(planes: Components[]): { nodes: GraphNode[]; index: number[][] } {
  const nodes: GraphNode[] = [];
  const index = planes.map((plane, planeIndex) => plane.entries.map(view => {
    const offset = nodes.length;
    nodes.push({ view, planeIndex, edges: [] });
    return offset;
  }));
  return { nodes, index };
}

function connect(nodes: GraphNode[], index: number[][], proximity: number): void {
  for (let plane = 1; plane < index.length; plane++) {
    for (const prev of index[plane - 1]) {
      for (const next of index[plane]) {
        const left = nodes[prev];
        const right = nodes[next];
        if (!intersects(left.view.shape.box, right.view.shape.box)) continue;
        const overlap = matchScore(left.view, right.view, proximity);
        if (overlap < 0.2) continue;
        left.edges.push({ remote: next, overlap });
        right.edges.push({ remote: prev, overlap });
      }
    }
  }
}

function group(nodes: GraphNode[], start: number, seen: Set<number>): number[] {
  const pending = [start];
  seen.add(start);
  for (let cursor = 0; cursor < pending.length; cursor++) {
    for (const { remote } of nodes[pending[cursor]].edges) {
      if (!seen.has(remote)) {
        seen.add(remote);
        pending.push(remote);
      }
    }
  }
  return pending;
}

function summarize(footprint: Footprint): View {
  const { key, plane, zMicrons, peak, shape, edge, incomplete } = footprint;
  return { key, plane, zMicrons, peak, shape, edge, incomplete };
}

function linksFor(nodes: GraphNode[], group: number[]): Link[] {
  const links: Link[] = [];
  for (const start of group) {
    const first = nodes[start];
    for (const { remote, overlap } of first.edges) {
      if (nodes[remote].planeIndex <= first.planeIndex) continue;
      links.push({ from: first.view.key, to: nodes[remote].view.key, overlap: roundReading(overlap) });
    }
  }
  return links.sort((a, b) => lexical(a.from, b.from) || lexical(a.to, b.to));
}

function hasFork(nodes: GraphNode[], group: number[]): boolean {
  const observed = new Set<number>();
  for (const i of group) {
    const row = nodes[i];
    if (observed.has(row.planeIndex)) return true;
    observed.add(row.planeIndex);
  }
  return false;
}

function depthEvidence(peak: Peak, maps: Response[], position: number): { sample: boolean; neighbors: boolean } {
  if (position === 0 || position + 1 === maps.length) return { sample: false, neighbors: true };
  const index = peak.y * maps[position].width + peak.x;
  return { sample: true, neighbors: Boolean(maps[position - 1].valid[index] && maps[position + 1].valid[index]) };
}

function convert(field: string, nodes: GraphNode[], indices: number[], maps: Response[], pitch: number, policy: Policy): Particle {
  const best = indices.slice().sort((left, right) =>
    nodes[right].view.peak.value - nodes[left].view.peak.value
      || nodes[left].planeIndex - nodes[right].planeIndex
      || lexical(nodes[left].view.key, nodes[right].view.key));
  const leading = nodes[best[0]];
  const runnerUp = best.length > 1 ? nodes[best[1]].view.peak.value : 0;
  const bestView = summarize(leading.view);
  const evidence = depthEvidence(bestView.peak, maps, leading.planeIndex);
  const reasons: DepthReason[] = [];
  if (hasFork(nodes, indices)) reasons.push('fork');
  if (!evidence.sample) reasons.push('unsampled-focus');
  if ((bestView.peak.value - runnerUp) / bestView.peak.value <= policy.focusMargin) reasons.push('similar-focus');
  if (bestView.edge) reasons.push('cropped');
  if (bestView.incomplete || !evidence.neighbors) reasons.push('missing-neighbor');
  if (maps.some(map => !map.valid[bestView.peak.y * map.width + bestView.peak.x])) reasons.push('outside-coverage');
  const measured = reasons.length === 0;
  const area = bestView.shape.area * pitch * pitch;
  const views = indices.map(i => summarize(nodes[i].view)).sort((a, b) =>
    a.zMicrons - b.zMicrons || lexical(a.key, b.key));
  return {
    id: field + '/' + views[0].key, views, links: linksFor(nodes, indices),
    status: measured ? 'measured' : 'pending', reasons, representative: bestView,
    depthMicrons: measured ? bestView.zMicrons : null,
    areaMicrons2: measured ? roundReading(area) : null,
    diameterMicrons: measured ? roundReading(2 * Math.sqrt(area / Math.PI)) : null,
    shape: measured ? bestView.shape.elongation >= 2.4 ? 'elongated' : 'compact' : null,
  };
}

export function reconcile(field: string, planes: Components[], maps: Response[], pitch: number, policy: Policy): DepthResult {
  if (planes.length !== maps.length) throw new RangeError('分割和焦面响应数目不一致');
  if (planes.some(row => row.limitReached)) return { particles: [], withheld: true, reason: 'plane-capacity' };
  if (planes.reduce((sum, plane) => sum + plane.entries.length, 0) > policy.maxCandidates * 3) {
    return { particles: [], withheld: true, reason: 'field-capacity' };
  }
  const { nodes, index } = byPlane(planes);
  connect(nodes, index, policy.proximity);
  const seen = new Set<number>();
  const particles: Particle[] = [];
  for (let i = 0; i < nodes.length; i++) {
    if (!seen.has(i)) particles.push(convert(field, nodes, group(nodes, i, seen), maps, pitch, policy));
  }
  particles.sort((a, b) => lexical(a.id, b.id));
  return { withheld: false, reason: null, particles };
}
