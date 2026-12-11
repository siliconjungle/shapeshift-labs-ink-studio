const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

test('grouped mesh loads share resident and pending payloads through cancellation', async () => {
  const { createOpaqueMeshParts } = await import('../src/webgpu/opaque-mesh-parts.mjs');
  const reads=new Map(), destroyed=[], uploads=[];
  const pool=createOpaqueMeshParts((part,signal)=>new Promise((resolve,reject)=>{
    reads.set(part,{resolve,reject,signal});
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }), (part,bytes)=>{
    const mesh={part,bytes,count:1};
    uploads.push(mesh);
    return mesh;
  }, mesh=>destroyed.push(mesh));
  const first={name:'first'}, shared={name:'shared'}, last={name:'last'}, failed={name:'failed'};
  const warming=new AbortController(), stable=new AbortController();
  const initial=pool.load([first,shared],warming.signal);
  const aborted=assert.rejects(initial,{name:'AbortError'});
  const replacing=pool.load([shared,last],stable.signal);
  await Promise.resolve();
  assert.equal(reads.size,3);
  warming.abort();
  await aborted;
  assert(reads.get(first).signal.aborted);
  assert(!reads.get(shared).signal.aborted);
  assert.equal(uploads.length,0);
  reads.get(shared).resolve(40);
  await Promise.resolve();
  assert.equal(uploads.length,0);
  reads.get(last).resolve(20);
  const base=await replacing;
  assert.equal(base.bytes,60);

  const pending=pool.load([shared,failed],stable.signal);
  const rejected=assert.rejects(pending,/bad payload/);
  await Promise.resolve();
  const failedRead=reads.get(failed);
  failedRead.reject(new Error('bad payload'));
  await rejected;
  assert.equal(destroyed.length,0);
  const retry=pool.load([shared,failed],stable.signal);
  await Promise.resolve();
  assert.notEqual(reads.get(failed),failedRead);
  reads.get(failed).resolve(60);
  const next=await retry;
  assert.equal(next.meshes[0],base.meshes[0]);
  assert.equal(uploads.length,3);
  pool.release(base);
  assert.deepEqual(destroyed.map(mesh=>mesh.part),[last]);
  pool.release(next);
  assert.deepEqual(destroyed.map(mesh=>mesh.part),[last,shared,failed]);
});

function boundaryRecords(bytes, level, stride) {
  const vertices = Array.from({length:level.vertices}, (_,i)=>{
    const record = bytes.subarray(i*stride,(i+1)*stride);
    return [record.subarray(0,12).toString('hex'),record.toString('hex')];
  });
  const edges = new Map();
  const width = level.indexFormat === 'uint16' ? 2 : 4;
  const start = level.vertices*stride;
  for (let at=start; at<start+level.triangles*3*width; at+=3*width) {
    const triangle = [0,width,2*width].map(offset=>vertices[bytes.readUIntLE(at+offset,width)]);
    for (let i=0; i<3; i++) {
      const pair=[triangle[i],triangle[(i+1)%3]].sort((a,b)=>a[0].localeCompare(b[0]));
      const key=pair.map(row=>row[0]).join('/');
      const previous=edges.get(key);
      edges.set(key,previous?{...previous,count:previous.count+1}:{count:1,pair});
    }
  }
  return new Map([...edges].filter(([,edge])=>edge.count===1).map(([key,edge])=>[key,edge.pair]));
}

test('opaque PLY packs retain byte-identical mixed-level boundaries and attributes', async t => {
  const { readMeshPly } = await import('../cli/mesh-ply.mjs');
  const { writeMeshPack } = await import('../scripts/pack-opaque-mesh.mjs');
  const { inspectMeshChunkManifest,inspectMeshChunkPayload,meshVertexBytes } = await import('../src/mesh-chunks.mjs');
  const output = fs.mkdtempSync(path.join(os.tmpdir(),'ink-mesh-stream-'));
  t.after(()=>fs.rmSync(output,{recursive:true,force:true}));
  const edge=17, points=[], faces=[];
  for (let z=0; z<edge; z++) for (let x=0; x<edge; x++) {
    points.push([x,Math.sin(x*.4)*Math.cos(z*.3),z,100+x,180,100+z].join(' '));
    if (x && z) {
      const i=z*edge+x;
      faces.push('3 '+[i-edge-1,i-edge,i].join(' '),'3 '+[i-edge-1,i,i-1].join(' '));
    }
  }
  const ascii=['ply','format ascii 1.0','element vertex '+points.length,'property float x','property float y',
    'property float z','property uchar red','property uchar green','property uchar blue','element face '+faces.length,
    'property list uchar int vertex_indices','end_header',...points,...faces].join('\n');
  const mesh=readMeshPly(Buffer.from(ascii));
  const manifest=inspectMeshChunkManifest(writeMeshPack(mesh,output,{trianglesPerChunk:128}));
  assert.equal(manifest.chunks.reduce((sum,part)=>sum+part.levels.at(-1).triangles,0),faces.length);
  assert(manifest.chunks.every(part=>part.levels.length>1));
  const shared = new Map();
  for (const part of manifest.chunks) {
    const load=level=>fs.readFileSync(path.join(output,level.file));
    const finest=part.levels.at(-1), boundary=boundaryRecords(load(finest),finest,meshVertexBytes);
    for (const [edge,pair] of boundary) {
      if (!shared.has(edge)) shared.set(edge,[]);
      shared.get(edge).push(pair);
    }
    for (const level of part.levels) {
      const bytes=load(level);
      assert.equal(inspectMeshChunkPayload(bytes,level,part.bounds),level.vertices*meshVertexBytes);
      assert.deepEqual(boundaryRecords(bytes,level,meshVertexBytes),boundary);
      bytes.writeUInt16LE(level.vertices,level.vertices*meshVertexBytes);
      assert.throws(()=>inspectMeshChunkPayload(bytes,level,part.bounds),/index exceeds/);
    }
  }
  const joins=[...shared.values()].filter(rows=>rows.length>1);
  assert(joins.length>0);
  for (const [a,b] of joins) assert.deepEqual(a,b);
});

test('opaque mesh archives preserve both index widths and bounded payload ranges', async t => {
  const { writeMeshPack } = await import('../scripts/pack-opaque-mesh.mjs');
  const { writeOpaqueMeshArchive } = await import('../scripts/pack-opaque-mesh-archive.mjs');
  const { inspectMeshChunkManifest,inspectMeshChunkPayload,meshVertexBytes } = await import('../src/mesh-chunks.mjs');
  const { inflateMeshChunk } = await import('../src/mesh-chunk-codec.mjs');
  const output = fs.mkdtempSync(path.join(os.tmpdir(),'ink-mesh-archive-'));
  t.after(()=>fs.rmSync(output,{recursive:true,force:true}));
  const fixture={positions:new Float32Array(17*9),indices:Uint32Array.from({length:17*3},(_,i)=>i)};
  for (let i=0;i<17;i++) fixture.positions.set([3*i,0,0,3*i+1,0,0,3*i,1,0],i*9);
  const variants=[];
  for (const indexFormat of ['uint32','uint16']) {
    const directory=path.join(output,indexFormat), file=path.join(directory,'manifest.json');
    const loose=writeMeshPack(fixture,directory,{trianglesPerChunk:16,ratios:[1],indexFormat});
    assert.equal(loose.chunks.length,2);
    if (indexFormat==='uint32') {
      for (const part of loose.chunks) delete part.levels[0].indexFormat;
      fs.writeFileSync(file,JSON.stringify(loose));
    }
    const {manifest}=await writeOpaqueMeshArchive(file);
    const repacked=await writeOpaqueMeshArchive(file);
    assert.deepEqual(repacked.manifest.archive,manifest.archive);
    const archive=fs.readFileSync(path.join(directory,manifest.archive.file));
    assert.equal(archive.length,manifest.archive.bytes);
    const corrupted=structuredClone(manifest);
    corrupted.chunks[1].levels[0].offset=0;
    assert.throws(()=>inspectMeshChunkManifest(corrupted),/disjoint/);
    corrupted.chunks[1].levels[0].offset=archive.length;
    assert.throws(()=>inspectMeshChunkManifest(corrupted),/outside/);
    const compressed=(await writeOpaqueMeshArchive(file,{compress:true})).manifest;
    const pages=fs.readFileSync(path.join(directory,compressed.archive.file));
    assert(pages.length<archive.length);
    for (const [i,part] of compressed.chunks.entries()) {
      const [level]=part.levels;
      const encoded=pages.subarray(level.offset,level.offset+(level.encodedBytes??level.bytes));
      const decoded=level.encodedBytes===undefined ? encoded : await inflateMeshChunk(encoded,level);
      assert.deepEqual(Buffer.from(decoded),fs.readFileSync(path.join(directory,loose.chunks[i].levels[0].file)));
      if (level.encodedBytes!==undefined) {
        await assert.rejects(inflateMeshChunk(encoded,{...level,bytes:level.bytes-4}),/exceeds/);
        await assert.rejects(inflateMeshChunk(encoded,{...level,bytes:level.bytes+4}),/shorter/);
        await assert.rejects(inflateMeshChunk(encoded.subarray(0,-1),level));
      }
    }
    const invalid=structuredClone(compressed);
    delete invalid.archive.codec;
    assert.throws(()=>inspectMeshChunkManifest(invalid),/encoded size/);
    variants.push(manifest.chunks.map((part,i)=>{
      const {bounds,levels:[level]}=part;
      const payload=fs.readFileSync(path.join(directory,loose.chunks[i].levels[0].file));
      assert.deepEqual(archive.subarray(level.offset,level.offset+level.bytes),payload);
      const start=inspectMeshChunkPayload(payload,level,bounds), width=indexFormat==='uint16'?2:4;
      assert.equal(start,level.vertices*meshVertexBytes);
      const indices=Array.from({length:level.triangles*3},(_,j)=>payload.readUIntLE(start+j*width,width));
      assert.equal(payload.length%4,0);
      assert.equal(payload.length-start,Math.ceil(indices.length*width/4)*4);
      return {vertices:payload.subarray(0,start),indices};
    }));
  }
  assert.deepEqual(variants[0],variants[1]);
});

test('grouped opaque levels remove inner seams and retain the outer boundary in the archive', async t => {
  const { writeMeshPack } = await import('../scripts/pack-opaque-mesh.mjs');
  const { writeOpaqueMeshArchive } = await import('../scripts/pack-opaque-mesh-archive.mjs');
  const { inspectMeshChunkManifest, inspectMeshChunkPayload, meshVertexBytes } = await import('../src/mesh-chunks.mjs');
  const output = fs.mkdtempSync(path.join(os.tmpdir(),'ink-mesh-groups-'));
  t.after(()=>fs.rmSync(output,{recursive:true,force:true}));
  const width=29, height=13, positions=[], indices=[];
  for(let y=0;y<height;y++) for(let x=0;x<width;x++){
    const i=y*width+x;
    positions.push(x,y,.08*Math.cos(x*.8)*Math.sin(y*.4));
    if(x&&y) indices.push(i-width-1,i-width,i,i-width-1,i,i-1);
  }
  const manifest=writeMeshPack({positions:Float32Array.from(positions),indices:Uint32Array.from(indices)},
    output,{trianglesPerChunk:48,groupChunks:4});
  assert(manifest.groups.length>1);
  const leaves=new Map(manifest.chunks.map(chunk=>[chunk.id,chunk]));
  const read=(part,level)=>boundaryRecords(fs.readFileSync(path.join(output,level.file)),level,meshVertexBytes);
  const seam=new Map();
  for(const group of manifest.groups){
    const members=group.children.map(id=>leaves.get(id));
    const outer=new Map();
    for(const leaf of members) for(const [edge,vertices] of read(leaf,leaf.levels.at(-1))){
      if(outer.has(edge)) {
        assert.deepEqual(outer.get(edge),vertices);
        outer.delete(edge);
      }
      else outer.set(edge,vertices);
    }
    for(const level of group.levels) assert.deepEqual(read(group,level),outer);
    for(const [edge,vertices] of outer) {
      if(seam.has(edge)) assert.deepEqual(seam.get(edge),vertices);
      else seam.set(edge,vertices);
    }
    assert(group.levels.at(-1).triangles<members.reduce((sum,leaf)=>sum+leaf.levels[0].triangles,0));
  }
  const {manifest:archive}=await writeOpaqueMeshArchive(path.join(output,'manifest.json'));
  const bytes=fs.readFileSync(path.join(output,archive.archive.file));
  assert.equal(archive.groups[0].levels[0].offset,0);
  for(const {bounds,levels} of archive.groups) for(const level of levels)
    assert.equal(inspectMeshChunkPayload(bytes.subarray(level.offset,level.offset+level.bytes),level,bounds),level.vertices*meshVertexBytes);
  const corrupted=structuredClone(archive);
  corrupted.groups[1].children[0]=corrupted.groups[0].children[0];
  assert.throws(()=>inspectMeshChunkManifest(corrupted),/distinct leaf chunks/);
});
