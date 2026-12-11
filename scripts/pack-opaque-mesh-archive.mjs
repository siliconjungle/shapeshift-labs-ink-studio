#!/usr/bin/env node
import { open, rename, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import files from '../cli/asset-files.js';
import batch from '../cli/graph-batch.js';
import stream from '../cli/stream-splat-edit.js';
import { inspectMeshChunkManifest, inspectMeshChunkPayload } from '../src/mesh-chunks.mjs';
import { shuffleMeshVertices } from '../src/mesh-chunk-codec.mjs';

export async function writeOpaqueMeshArchive(input,{compress = false} = {}) {
  const source = path.resolve(input), directory = path.dirname(source);
  const manifestFile = path.join(directory,path.basename(source,'.json') + (compress ? '.compressed' : '') + '.archive.json');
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
        const gzip = compress && gzipSync(shuffleMeshVertices(payload,level.vertices));
        const encoded = gzip && gzip.byteLength < payload.byteLength ? gzip : payload;
        if (encoded !== payload) level.encodedBytes = encoded.byteLength;
        bytes += encoded.byteLength;
        hash.update(encoded);
        await file.writeFile(encoded);
      }
    } finally { await file.close(); }
    manifest.archive = { file:'mesh-archive-' + hash.digest('hex').slice(0,20) + '.bin',bytes };
    if (compress) manifest.archive.codec = 'mesh-shuffle-gzip';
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
    const [input,option,...extra] = process.argv.slice(2);
    if (!input || extra.length || (option !== undefined && option !== '--compress'))
      throw new Error('Usage: node scripts/pack-opaque-mesh-archive.mjs path/to/manifest.json [--compress]');
    const {file,manifest} = await writeOpaqueMeshArchive(input,{compress:option === '--compress'});
    console.log(manifest.chunks.length + ' chunks → ' + file);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
