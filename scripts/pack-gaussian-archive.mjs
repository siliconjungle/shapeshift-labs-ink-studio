#!/usr/bin/env node
import { open, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectGaussianChunkManifest } from '../src/gaussian-chunks.mjs';
import edit from '../cli/stream-splat-edit.js';
import files from '../cli/asset-files.js';
import batch from '../cli/graph-batch.js';

function deliveryOrder(chunks) {
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  const centers = chunks.map(({ bounds }) => bounds.min.map((value, axis) => {
    const center = value * .5 + bounds.max[axis] * .5;
    low[axis] = Math.min(low[axis], center);
    high[axis] = Math.max(high[axis], center);
    return center;
  }));
  return centers.map(center => {
    // Normalize to a 10-bit grid, then order neighboring cells by their
    // interleaved XYZ coordinates. This only changes physical layout.
    const axes = center.map((value, axis) => high[axis] === low[axis] ? 0 :
      Math.round((value * .5 - low[axis] * .5) / (high[axis] * .5 - low[axis] * .5) * 1023));
    let key = 0;
    for (let bit = 0; bit < 10; bit++)
      for (let axis = 0; axis < 3; axis++) key |= ((axes[axis] >>> bit) & 1) << (bit * 3 + axis);
    return key;
  });
}

export async function writeGaussianArchive(input) {
  const source = path.resolve(input), directory = path.dirname(source);
  const manifestFile = path.join(directory, path.basename(source, '.json') + '.archive.json');
  const release = batch.claim(directory, 'Gaussian pack');
  const temporary = path.join(directory, '.archive-' + randomUUID());
  try {
    const manifest = inspectGaussianChunkManifest(edit.read(source));
    if (!manifest.chunks.length) throw new RangeError('A Gaussian archive needs at least one chunk');
    const order = deliveryOrder(manifest.chunks);
    const levels = manifest.chunks.flatMap((chunk, index) =>
      chunk.levels.map((level, tier) => ({ level, tier, spatial: order[index] })));
    levels.sort((a, b) => a.tier - b.tier || a.spatial - b.spatial);
    const hash = createHash('sha256');
    let bytes = 0;
    const output = await open(temporary, 'wx');
    try {
      for (const { level } of levels) {
        const payload = edit.readLevelBytes(directory, level, manifest.archive);
        level.offset = bytes;
        bytes += payload.byteLength;
        hash.update(payload);
        await output.writeFile(payload);
      }
    } finally { await output.close(); }
    const file = 'archive-' + hash.digest('hex').slice(0, 20) + '.bin';
    manifest.archive = { file, bytes };
    inspectGaussianChunkManifest(manifest);
    await rename(temporary, path.join(directory, file));
    files.json(manifestFile, manifest);
    return { file: manifestFile, manifest };
  } finally {
    try { await rm(temporary, { force: true }); }
    finally { release(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node scripts/pack-gaussian-archive.mjs path/to/manifest.json');
    const { file, manifest } = await writeGaussianArchive(process.argv[2]);
    console.log(manifest.chunks.length + ' chunks → ' + file);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
