import { demand, inside, integer, type Backend, type FrameSet, type Policy, type Rectangle } from '../acquisition/stack.js';
import { roundReading, compileFocus, focusResponse, readingAt } from '../operators/focus.js';
import { correctPlane, makeCorrection, reasonNames } from '../radiometry/correct.js';
import { inspect } from '../run/inspect.js';

interface FieldPoint {
  field: string;
  x: number;
  y: number;
  radius: number;
}

function neighborhood(region: Rectangle, x: number, y: number, radius: number): Rectangle {
  return { left: Math.max(region.left, x - radius), right: Math.min(region.right, x + radius + 1),
    top: Math.max(region.top, y - radius), bottom: Math.min(region.bottom, y + radius + 1) };
}

export function traceFocus(capture: FrameSet, policy: Policy, backend: Backend, point: FieldPoint) {
  const field = capture.fields.find(item => item.id === point.field);
  demand(field, 'field', '找不到该视场');
  const { x, y } = point;
  const radius = integer(point.radius, 'radius', 0, 16);
  demand(Number.isInteger(x) && Number.isInteger(y) && inside(field.analysis, x, y),
    'point', '像素索引须在该视场的观察区内');
  const region = neighborhood(field.analysis, x, y, radius);
  const plan = compileFocus(capture.sensor.width, capture.sensor.height, policy, backend);
  const correction = makeCorrection(capture.sensor, policy);
  const readings = field.planes.map(plane => {
    const corrected = correctPlane(capture.sensor, plane, correction, policy);
    const response = focusResponse(corrected, plan);
    const details = [];
    let sum = 0;
    let valid = 0;
    for (let row = region.top; row < region.bottom; row++) {
      for (let column = region.left; column < region.right; column++) {
        const index = row * response.width + column;
        const pixel = readingAt(response, column, row);
        if (pixel.response !== null) {
          sum += pixel.response;
          valid++;
        }
        details.push({ ...pixel, rejection: reasonNames[corrected.rejected[index]], raw: plane.pixels[index] });
      }
    }
    return { plane: plane.id, zMicrons: plane.zMicrons, valid,
      average: valid ? roundReading(sum / valid) : null, details };
  });
  return { capture: capture.id, field: field.id, point: { x, y }, region, readings };
}

export function particleTrace(capture: FrameSet, policy: Policy, backend: Backend, fieldId: string, identity: string) {
  const report = inspect(capture, policy, backend);
  const field = report.fields.find(item => item.id === fieldId);
  const particle = field?.particles.find(item => item.id === identity);
  demand(field && particle, 'artifact', '找不到该颗粒编号');
  const peak = particle.representative.peak;
  const trace = traceFocus(capture, policy, backend, { field: fieldId, x: peak.x, y: peak.y, radius: 1 });
  return { particle, field: fieldId, coverage: field.coverage, trace };
}

export function densityCsv(report: ReturnType<typeof inspect>): string {
  const columns = ['field', 'supported_pixels', 'sample_area_um2', 'measured', 'pending', 'status'];
  const result = [columns.join(',')];
  for (const field of report.fields) {
    result.push([field.id, field.coverage.supportedPixels, field.coverage.areaMicrons2, field.histogram.measured,
      field.histogram.pending, field.withheld ? field.reason : 'complete'].join(','));
  }
  return result.join('\n') + '\n';
}
