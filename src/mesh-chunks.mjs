export const meshChunkSchema = 'ink.opaque-mesh-chunks.v1';
export const meshVertexBytes = 28;
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,96}$/.test(value);
const xyz = value => Array.isArray(value) && value.length === 3 && Array.from(value).every(Number.isFinite);

export function inspectMeshChunkManifest(manifest) {
  const { schema, world, chunks } = manifest ?? {};
  if (schema !== meshChunkSchema || !xyz(world?.cam?.target) || !xyz(world.bg) ||
      !world.bg.every(value => value >= 0 && value <= 255) ||
      ![world.cam.yaw, world.cam.pitch, world.cam.dist, world.radius].every(Number.isFinite) ||
      world.cam.dist <= 0 || world.radius <= 0 || !Array.isArray(chunks) || !chunks.length || chunks.length > 65536)
    throw new TypeError('Invalid opaque mesh stream manifest');
  const names = new Set(), files = new Set();
  for (const chunk of chunks) {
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
          level.triangles <= previous.triangles || level.bytes !== level.vertices * meshVertexBytes + level.triangles * 12 ||
          level.bytes <= previous.bytes || !Number.isFinite(level.error) || level.error < 0 || level.error > previous.error)
        throw new RangeError('Invalid opaque mesh level');
      files.add(level.file);
      previous = level;
    }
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
  for (let at = indexOffset; at < view.byteLength; at += 4)
    if (view.getUint32(at, true) >= level.vertices) throw new RangeError('Opaque mesh index exceeds its vertex count');
  return indexOffset;
}
