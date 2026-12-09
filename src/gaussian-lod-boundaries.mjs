// Compact voxel fits may span disconnected coverage or distinct materials.
const stride = 16, diagonal = [4, 8, 10];

const support = opacity => Math.sqrt(Math.max(0, 2 * Math.log(Math.max(.2, Math.min(.99, opacity)) / .2)));
const component = (value, axis) => (value >>> (axis * 8)) & 255;

function splitColor(source, rows) {
  if (rows.length < 2) return [rows];
  let gap = 36, channel = -1, boundary = 0;
  for (let axis = 0; axis < 3; axis++) {
    const values = rows.map(at => component(source[at + 7], axis)).sort((a, b) => a - b);
    for (let i = 1; i < values.length; i++) {
      const distance = values[i] - values[i - 1];
      if (distance > gap) {
        gap = distance;
        channel = axis;
        boundary = (values[i] + values[i - 1]) * .5;
      }
    }
  }
  if (channel < 0) return [rows];
  const left = [], right = [];
  for (const at of rows) (component(source[at + 7], channel) < boundary ? left : right).push(at);
  return [left, right];
}

function splitCoverage(source, rows, voxel) {
  if (rows.length < 2) return [rows];
  let gap = voxel * .04, axis = -1, boundary = 0;
  for (let k = 0; k < 3; k++) {
    const samples = rows.map(at => {
      const x = source[at + k];
      const r = support(source[at + 3]) * Math.sqrt(Math.max(0, source[at + diagonal[k]]));
      return { x, lo: x - r, hi: x + r };
    }).sort((a, b) => a.x - b.x);
    const suffix = new Float64Array(samples.length);
    let end = Infinity;
    for (let i = samples.length - 1; i >= 0; i--) {
      end = Math.min(end, samples[i].lo);
      suffix[i] = end;
    }
    end = -Infinity;
    for (let i = 1; i < samples.length; i++) {
      end = Math.max(end, samples[i - 1].hi);
      const distance = suffix[i] - end;
      if (distance > gap) {
        gap = distance;
        axis = k;
        boundary = (samples[i].x + samples[i - 1].x) * .5;
      }
    }
  }
  if (axis < 0) return [rows];
  const left = [], right = [];
  for (const at of rows) (source[at + axis] < boundary ? left : right).push(at);
  return [left, right];
}

export function boundaryGroups(source, offsets, materialIds, voxel) {
  if (offsets.length < 2) return [offsets];
  const groups = new Map();
  for (const at of offsets) {
    const material = materialIds?.[at / stride] || 0;
    if (!groups.has(material)) groups.set(material, []);
    groups.get(material).push(at);
  }
  const result = [];
  for (const [material, rows] of groups) {
    for (const sameColor of material ? [rows] : splitColor(source, rows))
      result.push(...splitCoverage(source, sameColor, voxel));
  }
  return result;
}
