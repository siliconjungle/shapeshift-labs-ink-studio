// GPU1 contains a source-order array of 16-byte records, then shared shapes
// and native escapes. Each section starts on a vec4 boundary for WebGPU.
const magic = 0x31555047;
const recordWords = 16;
const headerWords = 12;
const shapeWords = 12;
const maxShapes = 254;
const fullTag = 255;
const gridTag = 254;
const shapeFields = [3, 4, 5, 6, 8, 9, 10, 11, 12, 13, 14, 15];
const littleEndian = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;
const finiteFloat = bits => (bits & 0x7f800000) !== 0x7f800000;

function asBytes(words) {
  if (littleEndian) return new Uint8Array(words.buffer);
  const bytes = new Uint8Array(words.byteLength);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < words.length; i++) view.setUint32(i * 4, words[i], true);
  return bytes;
}

export function encodePackedGaussianChunk(data) {
  const count = data.length / recordWords;
  const source = new Uint32Array(data.buffer, data.byteOffset, data.length);
  const shapes = new Map(), shapeIds = new Array(count);
  const origin = [Infinity, Infinity, Infinity], maximum = [-Infinity, -Infinity, -Infinity];
  for (let row = 0, at = 0; row < count; row++, at += recordWords) {
    for (let axis = 0; axis < 3; axis++) {
      const value = data[at + axis];
      if (!Number.isFinite(value)) throw new TypeError('Packed Gaussian positions must be finite');
      origin[axis] = Math.min(origin[axis], value);
      maximum[axis] = Math.max(maximum[axis], value);
    }
    const pigment = data[at + 7];
    if (!Number.isInteger(pigment) || pigment < 0 || pigment > 0xffffff || Object.is(pigment, -0)) continue;
    const key = shapeFields.map(field => source[at + field]).join(',');
    let shape = shapes.get(key);
    if (!shape) {
      shape = { offset: at, uses: 0, id: fullTag };
      shapes.set(key, shape);
    }
    shape.uses++;
    shapeIds[row] = shape;
  }
  const dictionary = [...shapes.values()].filter(shape => shape.uses > 1)
    .sort((a, b) => b.uses - a.uses).slice(0, maxShapes);
  const packed = dictionary.reduce((total, shape, id) => {
    shape.id = id;
    return total + shape.uses;
  }, 0);
  const escapes = count - packed;
  const size = headerWords + count * 4 + dictionary.length * shapeWords + escapes * recordWords;
  if (size * 4 >= data.byteLength) return undefined;

  // A power of two makes the grid multiplication exact in f32. Keep exact
  // XYZ when a point cannot round-trip through the local grid.
  const step = maximum.map((value, axis) => {
    const span = value - origin[axis];
    return Math.fround(span === 0 ? 1 : 2 ** Math.max(-126, Math.ceil(Math.log2(span / 65535))));
  });
  const words = new Uint32Array(size), floats = new Float32Array(words.buffer);
  words.set([magic, count, dictionary.length, escapes]);
  floats.set(origin, 4);
  floats.set(step, 8);
  const shapeStart = headerWords + count * 4;
  const nativeStart = shapeStart + dictionary.length * shapeWords;
  for (const { id, offset } of dictionary)
    shapeFields.forEach((field, j) => { words[shapeStart + id * shapeWords + j] = source[offset + field]; });

  const grid = [0, 0, 0];
  for (let row = 0, at = 0, raw = 0; row < count; row++, at += recordWords) {
    const destination = headerWords + row * 4, shape = shapeIds[row]?.id ?? fullTag;
    if (shape === fullTag) {
      words[destination] = raw;
      words[destination + 3] = fullTag << 24;
      words.set(source.subarray(at, at + recordWords), nativeStart + raw++ * recordWords);
      continue;
    }
    let exact = true;
    for (let axis = 0; axis < 3; axis++) {
      const value = data[at + axis], q = Math.round((value - origin[axis]) / step[axis]);
      grid[axis] = q;
      exact &&= q >= 0 && q <= 65535 && Number.isFinite(Math.fround(q * step[axis])) &&
        Object.is(Math.fround(origin[axis] + q * step[axis]), value);
    }
    if (exact) {
      words[destination] = grid[0] | grid[1] << 16;
      words[destination + 1] = grid[2] | shape << 16;
      words[destination + 2] = data[at + 7];
      words[destination + 3] = gridTag << 24;
    } else {
      words.set(source.subarray(at, at + 3), destination);
      words[destination + 3] = data[at + 7] | shape << 24;
    }
  }
  return asBytes(words);
}

export function inspectPackedGaussianChunk(bytes, expectedCount) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < headerWords * 4 || bytes.byteLength % 4)
    throw new TypeError('Invalid packed Gaussian header');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = at => view.getUint32(at * 4, true);
  const count = word(1), shapes = word(2), escapes = word(3);
  const shapeStart = headerWords + count * 4, nativeStart = shapeStart + shapes * shapeWords;
  if (word(0) !== magic || !count || count > 4_000_000 || count !== expectedCount || !shapes || shapes > maxShapes ||
      escapes > count || (nativeStart + escapes * recordWords) * 4 !== bytes.byteLength)
    throw new RangeError('Packed Gaussian size or shape count does not match its header');
  const origin = [4, 5, 6].map(i => view.getFloat32(i * 4, true));
  const step = [8, 9, 10].map(i => view.getFloat32(i * 4, true));
  if (!origin.every(Number.isFinite) || !step.every(n => n > 0 && Number.isInteger(Math.log2(n)) && n >= 2 ** -126))
    throw new TypeError('Invalid packed Gaussian position grid');
  for (let at = headerWords; at < shapeStart; at += 4) {
    const tag = word(at + 3) >>> 24;
    if (tag === fullTag ? word(at) >= escapes : tag === gridTag ? word(at + 1) >>> 16 >= shapes : tag >= shapes)
      throw new RangeError('Packed Gaussian record references data outside its section');
    if (tag === gridTag) {
      const xy = word(at), cells = [xy & 65535, xy >>> 16, word(at + 1) & 65535];
      if (word(at + 2) > 0xffffff || cells.some((q, i) =>
          !Number.isFinite(Math.fround(q * step[i])) || !Number.isFinite(Math.fround(origin[i] + q * step[i]))))
        throw new TypeError('Invalid packed Gaussian grid record');
    } else if (tag !== fullTag && !(finiteFloat(word(at)) && finiteFloat(word(at + 1)) && finiteFloat(word(at + 2)))) {
      throw new TypeError('Packed Gaussian positions must be finite');
    }
  }
  for (let at = nativeStart; at * 4 < bytes.byteLength; at += recordWords) {
    if (!(finiteFloat(word(at)) && finiteFloat(word(at + 1)) && finiteFloat(word(at + 2))))
      throw new TypeError('Packed Gaussian positions must be finite');
  }
  return { count, shapes, shapeStart, nativeStart, origin, step };
}

export function decodePackedGaussianChunk(bytes, count) {
  const { shapeStart, nativeStart, origin, step } = inspectPackedGaussianChunk(bytes, count);
  const source = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = at => source.getUint32(at * 4, true);
  const output = new Float32Array(count * recordWords), words = new Uint32Array(output.buffer);
  for (let row = 0, at = headerWords; row < count; row++, at += 4) {
    const offset = row * recordWords, pigment = word(at + 3), tag = pigment >>> 24;
    if (tag === fullTag) {
      const start = nativeStart + word(at) * recordWords;
      for (let i = 0; i < recordWords; i++) words[offset + i] = word(start + i);
      continue;
    }
    let shape = tag;
    if (tag === gridTag) {
      const xy = word(at), zShape = word(at + 1);
      output[offset] = origin[0] + (xy & 65535) * step[0];
      output[offset + 1] = origin[1] + (xy >>> 16) * step[1];
      output[offset + 2] = origin[2] + (zShape & 65535) * step[2];
      output[offset + 7] = word(at + 2);
      shape = zShape >>> 16;
    } else {
      for (let axis = 0; axis < 3; axis++) words[offset + axis] = word(at + axis);
      output[offset + 7] = pigment & 0xffffff;
    }
    const start = shapeStart + shape * shapeWords;
    shapeFields.forEach((field, j) => { words[offset + field] = word(start + j); });
  }
  return output;
}
