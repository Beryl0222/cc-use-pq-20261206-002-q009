import { demand, identifier, lexical, obj, parsePolicy, type Backend, type Policy } from '../acquisition/stack.js';
import { roundReading } from '../operators/focus.js';
import { inspect, type Report } from '../run/inspect.js';
import { assign, type Assignment } from './assign.js';
import type { Panel, TrainingUnit } from './labels.js';

export interface Metrics {
  references: number;
  matched: number;
  falsePositive: number;
  missed: number;
  blocked: number;
  withheldFields: number;
  precision: number | null;
  recall: number | null;
  meanAbsoluteDiameter: number | null;
  morphologyAgreement: number | null;
}

interface FieldScore {
  field: string;
  assignment: Assignment;
  withheld: boolean;
}

interface RunScore {
  sample: string;
  capture: string;
  fields: FieldScore[];
  metrics: Metrics;
}

interface Candidate {
  name: string;
  policy: Policy;
}

function average(sum: number, count: number): number | null {
  return count ? roundReading(sum / count) : null;
}

export function aggregateScores(fields: FieldScore[]): Metrics {
  let matched = 0;
  let falsePositive = 0;
  let missed = 0;
  let blocked = 0;
  let withheldFields = 0;
  let geometryCount = 0;
  let morphologyCount = 0;
  let absoluteDiameter = 0;
  let agrees = 0;
  for (const field of fields) {
    const result = field.assignment;
    matched += result.pairs.length;
    falsePositive += result.falsePositive.length;
    missed += result.missed.length;
    blocked += result.blocked.length;
    if (field.withheld) withheldFields++;
    for (const pair of result.pairs) {
      if (pair.diameterError !== null) {
        geometryCount++;
        absoluteDiameter += Math.abs(pair.diameterError);
      }
      if (pair.kindAgrees !== null) {
        morphologyCount++;
        agrees += Number(pair.kindAgrees);
      }
    }
  }
  const references = matched + missed + blocked;
  return { references, matched, falsePositive, missed, blocked, withheldFields,
    precision: average(matched, matched + falsePositive),
    recall: average(matched, references),
    meanAbsoluteDiameter: average(absoluteDiameter, geometryCount),
    morphologyAgreement: average(agrees, morphologyCount) };
}

function compareUnit(report: Report, unit: TrainingUnit, panel: Panel): RunScore {
  const fields = report.fields.map(field => {
    const refs = unit.labels.points.filter(mark => mark.field === field.id);
    if (field.withheld) {
      return { field: field.id, withheld: true, assignment: {
        pairs: [], falsePositive: [], missed: [], blocked: refs.map(mark => mark.id),
      } };
    }
    return { field: field.id, withheld: false,
      assignment: assign(refs, field.particles, { xy: panel.xyRadius, z: panel.zRadius }) };
  });
  return { sample: unit.sample, capture: unit.capture.id, fields, metrics: aggregateScores(fields) };
}

function score(units: TrainingUnit[], panel: Panel, candidate: Candidate, backend: Backend) {
  const runs = units.map(unit => compareUnit(inspect(unit.capture, candidate.policy, backend), unit, panel));
  const metrics = aggregateScores(runs.flatMap(row => row.fields));
  const samples: Record<string, Metrics> = Object.create(null) as Record<string, Metrics>;
  for (const sample of [...new Set(runs.map(run => run.sample))].sort(lexical)) {
    const cohort = runs.filter(run => run.sample === sample).flatMap(run => run.fields);
    samples[sample] = aggregateScores(cohort);
  }
  return { runs, metrics, samples };
}

export function readCandidates(value: unknown): Candidate[] {
  demand(Array.isArray(value) && value.length >= 1 && value.length <= 8, 'policies', '需提供 1 到 8 套参数');
  const all = new Set<string>();
  return value.map((value, index) => {
    const row = obj(value, 'policies[' + index + ']');
    const name = identifier(row.name, 'policies.name');
    demand(Object.hasOwn(row, 'policy'), 'policies.policy', '缺少参数对象');
    demand(!all.has(name), 'policies.name', '参数组名称重复');
    all.add(name);
    return { name, policy: parsePolicy(row.policy) };
  });
}

function compareMetrics(a: Metrics, b: Metrics): number {
  return b.matched - a.matched
    || a.falsePositive - b.falsePositive
    || a.withheldFields - b.withheldFields
    || (a.meanAbsoluteDiameter ?? Infinity) - (b.meanAbsoluteDiameter ?? Infinity)
    || a.blocked - b.blocked;
}

export function runStudy(panel: Panel, candidates: Candidate[], backend: Backend) {
  demand(candidates.length > 0 && candidates.length <= 8, 'policies', '参数组数量无效');
  const units = panel.units.filter(unit => unit.set === 'development');
  const reserved = panel.units.filter(unit => unit.set === 'holdout');
  demand(units.some(unit => unit.labels.points.length), 'panel.units', '开发组没有可调参的人工记录');
  const development = candidates.map(candidate => ({ candidate, score: score(units, panel, candidate, backend) }));
  development.sort((a, b) => compareMetrics(a.score.metrics, b.score.metrics) || lexical(a.candidate.name, b.candidate.name));
  const picked = development[0].candidate;
  return {
    selected: picked.name,
    policy: picked.policy,
    development: development.map(row => ({ name: row.candidate.name, metrics: row.score.metrics, samples: row.score.samples })),
    holdout: score(reserved, panel, picked, backend),
  };
}
