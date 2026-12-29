'use strict';

// Like exactOrder in src/webgl/view.mjs, with sparse submitted row IDs and
// no depth quantization. Preserve the current order of ties (including ±0).
function key(bits) {
  return bits === -0x80000000 ? 0x80000000 : bits ^ ((bits >> 31) | 0x80000000);
}

function prefix(table, start, end) {
  let total = 0;
  for (let i = start; i < end; i++) {
    const size = table[i];
    table[i] = total;
    total += size;
  }
}

function orderByDepth(order, depth) {
  const n = order.length;
  if (n < 512 || !(depth instanceof Float32Array))
    return order.sort((a, b) => depth[a] - depth[b]);

  const bits = new Int32Array(depth.buffer, depth.byteOffset, depth.length);
  const counts = new Uint32Array(5120);
  let sorted = true, previous = -Infinity;
  for (let i = 0; i < n; i++) {
    const row = order[i], z = depth[row];
    if (Number.isNaN(z)) return order.sort((a, b) => depth[a] - depth[b]);
    if (z < previous) sorted = false;
    previous = z;
    const k = key(bits[row]);
    counts[k & 2047]++;
    counts[2048 + ((k >>> 11) & 2047)]++;
    counts[4096 + (k >>> 22)]++;
  }
  if (sorted) return order;
  prefix(counts, 0, 2048);
  prefix(counts, 2048, 4096);
  prefix(counts, 4096, 5120);
  const tmp = depth.length <= 65536 ? new Uint16Array(n) : new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const row = order[i];
    tmp[counts[key(bits[row]) & 2047]++] = row;
  }
  for (let i = 0; i < n; i++) {
    const row = tmp[i];
    order[counts[2048 + ((key(bits[row]) >>> 11) & 2047)]++] = row;
  }
  for (let i = 0; i < n; i++) {
    const row = order[i];
    tmp[counts[4096 + (key(bits[row]) >>> 22)]++] = row;
  }
  order.set(tmp);
  return order;
}

module.exports = { orderByDepth };
