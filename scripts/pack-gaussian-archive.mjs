#!/usr/bin/env node
import { open, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { gaussianBootstrapLimit, gaussianRecordBytes, inspectGaussianChunkManifest } from '../src/gaussian-chunks.mjs';
import { captureStreamingCamera } from '../src/webgl/view.mjs';
import ink from '../index.js';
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

function previewLevels(manifest, budget, { width, height, ortho }) {
  const levels = new Set();
  if (!budget) return levels;
  const { visibility } = ink.load().KIT.procedural.chunks;
  const { camera } = captureStreamingCamera(manifest.world, {ortho}, width, height);
  const planes = visibility.frustum(camera);
  const candidates = manifest.chunks.filter(chunk => visibility.visible(chunk.bounds, planes))
    .map(({bounds, levels}) => ({ level:levels[0], pixels:visibility.projected(bounds, camera, visibility.screen).pixels }));
  candidates.sort((a, b) => b.pixels - a.pixels);
  for (const { level } of candidates) {
    const size = level.payloadBytes ?? level.splats * gaussianRecordBytes;
    if (size > budget) continue;
    levels.add(level);
    budget -= size;
  }
  return levels;
}

export async function writeGaussianArchive(input, { bootstrapBytes = 0, width = 480, height = 300, ortho = false } = {}) {
  if (!Number.isSafeInteger(bootstrapBytes) || bootstrapBytes < 0 || bootstrapBytes > gaussianBootstrapLimit)
    throw new RangeError('Preview payload budget must be 0–256 KiB');
  const source = path.resolve(input), directory = path.dirname(source);
  const manifestFile = path.join(directory, path.basename(source, '.json') + '.archive.json');
  const release = batch.claim(directory, 'Gaussian pack');
  const temporary = path.join(directory, '.archive-' + randomUUID());
  try {
    const manifest = inspectGaussianChunkManifest(edit.read(source));
    if (!manifest.chunks.length) throw new RangeError('A Gaussian archive needs at least one chunk');
    const preview = previewLevels(manifest, bootstrapBytes, {width, height, ortho});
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
        if (preview.has(level)) level.inline = payload.toString('base64');
        else delete level.inline;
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
    const { values, positionals } = parseArgs({ allowPositionals:true,
      options:{ 'bootstrap-bytes':{type:'string'}, width:{type:'string'}, height:{type:'string'}, ortho:{type:'boolean'} } });
    if (positionals.length !== 1)
      throw new Error('Usage: node scripts/pack-gaussian-archive.mjs path/to/manifest.json [--bootstrap-bytes N] [--width N] [--height N] [--ortho]');
    const { file, manifest } = await writeGaussianArchive(positionals[0], {
      bootstrapBytes: Number(values['bootstrap-bytes'] ?? 0), width:Number(values.width ?? 480),
      height:Number(values.height ?? 300), ortho:values.ortho
    });
    console.log(manifest.chunks.length + ' chunks → ' + file);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
