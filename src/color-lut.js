/* 3D RGB lookup tables in red-fastest .cube order. */
const ColorLUT = (() => {
  let spaces;
  try { spaces = ColorSpace; } catch { spaces = require('./color-space.js'); }
  const format = 'ink-studio/lut', version = 1;
  const canonical = new WeakMap(), compiled = new WeakMap();
  const keys = ['format', 'version', 'size', 'title', 'domainMin', 'domainMax', 'domainPolicy', 'interpolation', 'color', 'data'];
  const triples = value => Array.isArray(value) && value.length === 3 && Array.from(value).every(Number.isFinite);
  const sizeOK = n => Number.isSafeInteger(n) && n >= 2 && n <= 256;
  const immutable = value => !value || typeof value !== 'object' ||
    Object.isFrozen(value) && Object.values(value).every(immutable);

  function normalize(definition, owned = false) {
    if (canonical.has(definition)) return canonical.get(definition);
    if (!definition || Object.getPrototypeOf(definition) !== Object.prototype ||
        Object.keys(definition).some(key => !keys.includes(key)))
      throw new TypeError('Expected an Ink Studio 3D LUT object');
    const { size, title, domainMin = [0, 0, 0], domainMax = [1, 1, 1],
      domainPolicy, interpolation = 'tetrahedral', data } = definition;
    if ((definition.format !== undefined && definition.format !== format) ||
        (definition.version !== undefined && definition.version !== version))
      throw new TypeError('Unsupported Ink Studio LUT format or version');
    if (!sizeOK(size)) throw new RangeError('3D LUT size must be an integer from 2 to 256');
    if (title !== undefined && typeof title !== 'string') throw new TypeError('A LUT title must be text');
    if (!['tetrahedral', 'trilinear'].includes(interpolation))
      throw new RangeError('LUT interpolation must be tetrahedral or trilinear');
    if (domainPolicy !== undefined && !['clamp', 'error', 'extrapolate'].includes(domainPolicy))
      throw new RangeError('LUT domain policy needs clamp, error or extrapolate');
    const color = spaces.settings(definition.color);
    if (!triples(domainMin) || !triples(domainMax) ||
        domainMax.some((hi, i) => hi <= domainMin[i] || !Number.isFinite(hi - domainMin[i])))
      throw new RangeError('LUT domains need three finite, increasing input ranges');
    if (!(Array.isArray(data) || ArrayBuffer.isView(data)) || data.length !== size ** 3 * 3)
      throw new RangeError('A 3D LUT needs exactly ' + size ** 3 + ' RGB rows');
    for (const value of data) if (!Number.isFinite(value)) throw new TypeError('LUT table entries must be finite numbers');
    const immutableData = Array.isArray(data) && Object.isFrozen(data);
    const saved = Object.freeze({ format, version, size, ...(title !== undefined && { title }), interpolation,
      domainMin: Object.freeze(domainMin.slice()), domainMax: Object.freeze(domainMax.slice()),
      ...(domainPolicy !== undefined && { domainPolicy }), ...(color && { color }),
      data: Object.freeze(owned || immutableData ? data : Array.from(data)) });
    canonical.set(saved, saved);
    if (immutableData && Object.isFrozen(definition) && immutable(definition.color) &&
        (definition.domainMin === undefined || Object.isFrozen(domainMin)) &&
        (definition.domainMax === undefined || Object.isFrozen(domainMax)))
      canonical.set(definition, saved);
    return saved;
  }

  const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
  function parseCube(text, { color, domainPolicy } = {}) {
    if (typeof text !== 'string') throw new TypeError('Expected .cube text');
    const seen = new Set(), data = [], definition = { data, color, domainPolicy };
    const lines = /([^\r\n]*)(?:\r\n|\r|\n|$)/g;
    let row, lineNo = 0;
    function fail(message) { throw new Error('.cube line ' + lineNo + ' — ' + message); }
    function numbers(input, count) {
      if (input.length !== count || input.some(value => !decimal.test(value) || !Number.isFinite(Number(value))))
        fail('Expected ' + count + ' finite decimal values');
      return input.map(Number);
    }
    while ((row = lines.exec(text))?.[0]) {
      lineNo++;
      const authored = row[1].trim(), line = authored.split('#', 1)[0].trim();
      if (!line) continue;
      const [key, ...args] = line.split(/\s+/);
      if (decimal.test(key)) {
        if (!definition.size) fail('Declare LUT_3D_SIZE before RGB rows');
        if (data.length >= definition.size ** 3 * 3) fail('Too many RGB rows for LUT_3D_SIZE');
        data.push(...numbers([key, ...args], 3));
        continue;
      }
      if (data.length || seen.has(key)) fail('Repeated or misplaced header ' + key);
      seen.add(key);
      switch (key) {
        case 'TITLE': {
          const title = /^TITLE\s+"([^"]*)"\s*(?:#.*)?$/.exec(authored);
          if (!title) fail('TITLE needs a quoted string');
          definition.title = title[1];
          break;
        }
        case 'LUT_3D_SIZE': {
          const [n] = numbers(args, 1);
          if (!/^\d+$/.test(args[0]) || !sizeOK(n)) fail('3D LUT size must be an integer from 2 to 256');
          definition.size = n;
          break;
        }
        case 'DOMAIN_MIN':
        case 'DOMAIN_MAX':
          if (seen.has('LUT_3D_INPUT_RANGE')) fail('Use either DOMAIN_MIN/MAX or LUT_3D_INPUT_RANGE');
          definition[key === 'DOMAIN_MIN' ? 'domainMin' : 'domainMax'] = numbers(args, 3);
          break;
        case 'LUT_3D_INPUT_RANGE': {
          if (definition.domainMin || definition.domainMax) fail('Use either DOMAIN_MIN/MAX or LUT_3D_INPUT_RANGE');
          const [lo, hi] = numbers(args, 2);
          definition.domainMin = [lo, lo, lo];
          definition.domainMax = [hi, hi, hi];
          break;
        }
        case 'LUT_1D_SIZE':
        case 'LUT_1D_INPUT_RANGE':
          fail('Import a standalone 3D LUT. This file includes a 1D table');
          break;
        default: fail('Unknown header or RGB row ' + key);
      }
    }
    if (!definition.size) throw new Error('.cube is missing LUT_3D_SIZE');
    return normalize(definition, true);
  }

  function prepare(input) {
    const definition = normalize(input);
    if (compiled.has(definition)) return compiled.get(definition);
    const { size, domainMin, domainMax, domainPolicy = 'clamp', data, interpolation } = definition;
    const sr = 3, sg = size * sr, sb = size * sg;
    const srg = sr + sg, srb = sr + sb, sgb = sg + sb, corner = srg + sb;
    const extent = size - 1, maxCell = extent - 1;
    const lo0 = domainMin[0], lo1 = domainMin[1], lo2 = domainMin[2];
    const hi0 = domainMax[0], hi1 = domainMax[1], hi2 = domainMax[2];
    const span0 = hi0 - lo0, span1 = hi1 - lo1, span2 = hi2 - lo2;
    const tol0 = 16 * Number.EPSILON * Math.max(Math.abs(lo0), Math.abs(hi0));
    const tol1 = 16 * Number.EPSILON * Math.max(Math.abs(lo1), Math.abs(hi1));
    const tol2 = 16 * Number.EPSILON * Math.max(Math.abs(lo2), Math.abs(hi2));
    const checkErr = domainPolicy === 'error';
    const extrapolate = domainPolicy === 'extrapolate';
    const isTrilinear = interpolation === 'trilinear';
    // Copy frozen table entries into an unboxed Float64Array so per-pixel lookups avoid frozen-array overhead.
    const table = Float64Array.from(data);

    function mapAxis(value, lo, hi, span, tol, channel) {
      if (!Number.isFinite(value)) throw new RangeError('LUT input must have three finite RGB components');
      if (!extrapolate) {
        if (checkErr && (value < lo - tol || value > hi + tol))
          throw new RangeError('RGB component is outside the LUT domain on channel ' + channel);
        if (value <= lo) return 0;
        if (value >= hi) return extent;
      }
      const pos = lo === 0 && span === 1 ? value * extent : ((value - lo) / span) * extent;
      if (!Number.isFinite(pos)) throw new RangeError('LUT input overflows its numeric domain on channel ' + channel);
      return pos;
    }

    function sample(rgb, out = [0, 0, 0]) {
      const x = mapAxis(rgb?.[0], lo0, hi0, span0, tol0, 0);
      const y = mapAxis(rgb?.[1], lo1, hi1, span1, tol1, 1);
      const z = mapAxis(rgb?.[2], lo2, hi2, span2, tol2, 2);
      const r = x <= 0 ? 0 : x >= maxCell ? maxCell : x | 0;
      const g = y <= 0 ? 0 : y >= maxCell ? maxCell : y | 0;
      const b = z <= 0 ? 0 : z >= maxCell ? maxCell : z | 0;
      const start = r * sr + g * sg + b * sb;
      const fx = x - r, fy = y - g, fz = z - b;

      if (isTrilinear) {
        const omx = 1 - fx, omy = 1 - fy, omz = 1 - fz;
        const i100 = start + sr, i010 = start + sg, i110 = start + srg;
        const i001 = start + sb, i101 = start + srb, i011 = start + sgb, i111 = start + corner;
        out[0] =
          ((table[start] * omx + table[i100] * fx) * omy + (table[i010] * omx + table[i110] * fx) * fy) * omz +
          ((table[i001] * omx + table[i101] * fx) * omy + (table[i011] * omx + table[i111] * fx) * fy) * fz;
        out[1] =
          ((table[start + 1] * omx + table[i100 + 1] * fx) * omy + (table[i010 + 1] * omx + table[i110 + 1] * fx) * fy) *
            omz +
          ((table[i001 + 1] * omx + table[i101 + 1] * fx) * omy + (table[i011 + 1] * omx + table[i111 + 1] * fx) * fy) *
            fz;
        out[2] =
          ((table[start + 2] * omx + table[i100 + 2] * fx) * omy + (table[i010 + 2] * omx + table[i110 + 2] * fx) * fy) *
            omz +
          ((table[i001 + 2] * omx + table[i101 + 2] * fx) * omy + (table[i011 + 2] * omx + table[i111 + 2] * fx) * fy) *
            fz;
      } else {
        // Pick one of the six tetrahedra directly without per-pixel array-destructuring swaps.
        let w0, w1, w2, w3, i1, i2;
        if (fx < fy) {
          if (fx < fz) {
            if (fy < fz) {
              w0 = 1 - fz; w1 = fz - fy; w2 = fy - fx; w3 = fx; i1 = start + sb; i2 = start + sgb;
            } else {
              w0 = 1 - fy; w1 = fy - fz; w2 = fz - fx; w3 = fx; i1 = start + sg; i2 = start + sgb;
            }
          } else {
            w0 = 1 - fy; w1 = fy - fx; w2 = fx - fz; w3 = fz; i1 = start + sg; i2 = start + srg;
          }
        } else if (fy < fz) {
          if (fx < fz) {
            w0 = 1 - fz; w1 = fz - fx; w2 = fx - fy; w3 = fy; i1 = start + sb; i2 = start + srb;
          } else {
            w0 = 1 - fx; w1 = fx - fz; w2 = fz - fy; w3 = fy; i1 = start + sr; i2 = start + srb;
          }
        } else {
          w0 = 1 - fx; w1 = fx - fy; w2 = fy - fz; w3 = fz; i1 = start + sr; i2 = start + srg;
        }
        const i3 = start + corner;
        out[0] = w0 * table[start] + w1 * table[i1] + w2 * table[i2] + w3 * table[i3];
        out[1] = w0 * table[start + 1] + w1 * table[i1 + 1] + w2 * table[i2 + 1] + w3 * table[i3 + 1];
        out[2] = w0 * table[start + 2] + w1 * table[i1 + 2] + w2 * table[i2 + 2] + w3 * table[i3 + 2];
      }
      return out;
    }

    const plan = Object.freeze({ definition, sample, apply: spaces.wrap(sample, definition.color) });
    compiled.set(definition, plan);
    return plan;
  }

  return Object.freeze({ normalize: definition => normalize(definition), parseCube, prepare });
})();
if (typeof module !== 'undefined') module.exports = ColorLUT;
