#!/usr/bin/env node
import { open, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import files from '../cli/asset-files.js';
import batch from '../cli/graph-batch.js';
import stream from '../cli/stream-splat-edit.js';
import { inspectMeshChunkManifest, inspectMeshChunkPayload } from '../src/mesh-chunks.mjs';

export async function writeOpaqueMeshArchive(input) {
  const source = path.resolve(input), directory = path.dirname(source);
  const manifestFile = path.join(directory,path.basename(source,'.json') + '.archive.json');
  const release = batch.claim(directory,'Opaque mesh pack');
  const temporary = path.join(directory,'.mesh-archive-' + randomUUID());
  try {
    const manifest = inspectMeshChunkManifest(stream.read(source));
    if (manifest.archive) throw new TypeError('Choose a loose opaque mesh manifest to archive');
    // The mesh packer partitions spatially. Keep that locality within each LOD.
    const entries = [
      ...(manifest.groups ?? []).flatMap(({bounds,levels}) => levels.map((level,tier) => ({bounds,level,tier:tier-2}))),
      ...manifest.chunks.flatMap(({bounds,levels}) => levels.map((level,tier) => ({bounds,level,tier})))
    ];
    entries.sort((a,b) => a.tier - b.tier);
    const hash = createHash('sha256');
    let bytes = 0;
    const file = await open(temporary,'wx');
    try {
      for (const {bounds, level} of entries) {
        const payload = stream.readBytes(path.join(directory,level.file),level.bytes,level.bytes);
        inspectMeshChunkPayload(payload,level,bounds);
        level.offset = bytes;
        bytes += payload.byteLength;
        hash.update(payload);
        await file.writeFile(payload);
      }
    } finally { await file.close(); }
    manifest.archive = { file:'mesh-archive-' + hash.digest('hex').slice(0,20) + '.bin',bytes };
    inspectMeshChunkManifest(manifest);
    await rename(temporary,path.join(directory,manifest.archive.file));
    files.json(manifestFile,manifest);
    return {file:manifestFile,manifest};
  } finally {
    try { await rm(temporary,{force:true}); }
    finally { release(); }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node scripts/pack-opaque-mesh-archive.mjs path/to/manifest.json');
    const {file,manifest} = await writeOpaqueMeshArchive(process.argv[2]);
    console.log(manifest.chunks.length + ' chunks → ' + file);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
