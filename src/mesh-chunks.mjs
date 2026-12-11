export const meshChunkSchema = 'ink.opaque-mesh-chunks.v1';
export const meshVertexBytes = 28;
export const meshIndexBytes = ({indexFormat}) => indexFormat === 'uint16' ? 2 : 4;
export const meshChunkBytes = level => level.vertices * meshVertexBytes +
  Math.ceil(level.triangles * 3 * meshIndexBytes(level) / 4) * 4;
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(value);
const xyz = value => Array.isArray(value) && value.length === 3 && Array.from(value).every(Number.isFinite);

export function inspectMeshChunkManifest(manifest) {
  const { schema, world, chunks, archive, groups = [] } = manifest ?? {};
  if (schema !== meshChunkSchema || !xyz(world?.cam?.target) || !xyz(world.bg) ||
      !world.bg.every(value => value >= 0 && value <= 255) ||
      ![world.cam.yaw, world.cam.pitch, world.cam.dist, world.radius].every(Number.isFinite) ||
      world.cam.dist <= 0 || world.radius <= 0 || !Array.isArray(chunks) || !chunks.length || chunks.length > 65536 ||
      !Array.isArray(groups) || groups.length > chunks.length/2)
    throw new TypeError('Invalid opaque mesh stream manifest');
  if (archive !== undefined && (!archive || typeof archive.file !== 'string' ||
      !/^mesh-archive-[a-f0-9]{20}\.bin$/.test(archive.file) ||
      !Number.isSafeInteger(archive.bytes) || archive.bytes < 1 ||
      (archive.codec !== undefined && archive.codec !== 'mesh-shuffle-gzip')))
    throw new TypeError('Invalid opaque mesh archive');
  const names = new Set(), files = new Set(), ranges = [];
  for (const chunk of [...chunks,...groups]) {
    if (!id(chunk?.id) || names.has(chunk.id) || !xyz(chunk.bounds?.min) || !xyz(chunk.bounds.max) ||
        chunk.bounds.min.some((value, axis) => value > chunk.bounds.max[axis]) ||
        !Array.isArray(chunk.levels) || !chunk.levels.length || chunk.levels.length > 16)
      throw new TypeError('Invalid opaque mesh chunk');
    names.add(chunk.id);
    let previous = { triangles:0, bytes:0, error:Infinity };
    for (const level of chunk.levels) {
      if (!level || typeof level.file !== 'string' || !/^[A-Za-z0-9_-]{1,100}\.imc$/.test(level.file) ||
          files.has(level.file) || !Number.isSafeInteger(level.vertices) || level.vertices < 3 || level.vertices > 65536 ||
          !Number.isSafeInteger(level.triangles) || level.triangles < 1 || level.triangles > 131072 ||
          (level.indexFormat !== undefined && level.indexFormat !== 'uint16' && level.indexFormat !== 'uint32') ||
          level.triangles <= previous.triangles || level.bytes !== meshChunkBytes(level) ||
          level.bytes <= previous.bytes || !Number.isFinite(level.error) || level.error < 0 || level.error > previous.error)
        throw new RangeError('Invalid opaque mesh level');
      files.add(level.file);
      if (level.encodedBytes !== undefined && (archive?.codec !== 'mesh-shuffle-gzip' ||
          !Number.isSafeInteger(level.encodedBytes) || level.encodedBytes < 18 || level.encodedBytes >= level.bytes))
        throw new RangeError('Invalid opaque mesh encoded size');
      if (archive) {
        if (!Number.isSafeInteger(level.offset) || level.offset < 0 || (!archive.codec && level.offset % 4) ||
            (level.encodedBytes ?? level.bytes) > archive.bytes - level.offset)
          throw new RangeError('Opaque mesh level lies outside its archive');
        ranges.push(level);
      } else if (level.offset !== undefined) throw new TypeError('Opaque mesh level has an offset without an archive');
      previous = level;
    }
  }
  if (groups.length) {
    const leaves = new Map(chunks.map(chunk => [chunk.id,chunk]));
    const grouped = new Set();
    for (const { children, bounds, levels } of groups) {
      if (!Array.isArray(children) || children.length<2 || children.length>8 || levels.length>2)
        throw new RangeError('Opaque mesh groups need up to two levels and two to eight leaf chunks');
      const finest=levels.at(-1);
      let bytes=0, triangles=0;
      for (const child of children) {
        const leaf=leaves.get(child);
        if (!leaf || grouped.has(child) || leaf.bounds.min.some((value,axis)=>
          value<bounds.min[axis] || leaf.bounds.max[axis]>bounds.max[axis]) || finest.error<leaf.levels[0].error)
          throw new RangeError('Opaque mesh groups must cover distinct leaf chunks with monotonic error');
        grouped.add(child);
        bytes+=leaf.levels[0].bytes;
        triangles+=leaf.levels[0].triangles;
      }
      if (finest.bytes>=bytes || finest.triangles>=triangles)
        throw new RangeError('An opaque mesh group must cost less than its leaf chunks');
    }
  }
  ranges.sort((a,b) => a.offset - b.offset);
  for (let i = 1; i < ranges.length; i++) {
    const previous = ranges[i-1];
    if (ranges[i].offset < previous.offset + (previous.encodedBytes ?? previous.bytes))
      throw new RangeError('Opaque mesh archive levels must have disjoint ranges');
  }
  return manifest;
}

export function inspectMeshChunkPayload(bytes, level, bounds) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== level.bytes)
    throw new RangeError('Opaque mesh payload length differs from its level');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const indexOffset = level.vertices * meshVertexBytes;
  for (let at = 0; at < indexOffset; at += meshVertexBytes) {
    for (let axis = 0; axis < 3; axis++) {
      const p = view.getFloat32(at + axis * 4, true);
      const n = view.getFloat32(at + 12 + axis * 4, true);
      if (!Number.isFinite(p) || p < bounds.min[axis] || p > bounds.max[axis] || !Number.isFinite(n) || Math.abs(n) > 1)
        throw new RangeError('Opaque mesh vertex falls outside its bounds or normal range');
    }
  }
  const width = meshIndexBytes(level), indexEnd = indexOffset + level.triangles * 3 * width;
  for (let at = indexOffset; at < indexEnd; at += width) {
    const index = width === 2 ? view.getUint16(at,true) : view.getUint32(at,true);
    if (index >= level.vertices) throw new RangeError('Opaque mesh index exceeds its vertex count');
  }
  return indexOffset;
}
