import { meshVertexBytes } from './mesh-chunks.mjs';

export function shuffleMeshVertices(bytes, vertices) {
  const shuffled = new Uint8Array(bytes);
  for (let lane = 0; lane < meshVertexBytes; lane++) {
    let to = lane * vertices;
    const end = to + vertices;
    for (let from = lane; to < end; from += meshVertexBytes)
      shuffled[to++] = bytes[from];
  }
  return shuffled;
}

export async function inflateMeshChunk(bytes, level, signal) {
  const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'), {signal}).getReader();
  const shuffled = new Uint8Array(level.bytes);
  let offset = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      if (value.byteLength > shuffled.byteLength - offset)
        throw new RangeError('Opaque mesh gzip page exceeds its decoded size');
      shuffled.set(value,offset);
      offset += value.byteLength;
    }
    if (offset !== shuffled.byteLength) throw new RangeError('Opaque mesh gzip page is shorter than its decoded size');
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const {vertices} = level, vertexEnd = vertices * meshVertexBytes;
  const payload = new Uint8Array(shuffled.byteLength);
  for (let vertex = 0; vertex < vertices; vertex++) {
    const to = vertex * meshVertexBytes;
    for (let lane = 0; lane < meshVertexBytes; lane++)
      payload[to + lane] = shuffled[lane * vertices + vertex];
  }
  payload.set(shuffled.subarray(vertexEnd),vertexEnd);
  return payload;
}
