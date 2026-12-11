const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

function boundaryRecords(bytes, level, stride) {
  const vertices = Array.from({length:level.vertices}, (_,i)=>{
    const record = bytes.subarray(i*stride,(i+1)*stride);
    return [record.subarray(0,12).toString('hex'),record.toString('hex')];
  });
  const edges = new Map();
  for (let at=level.vertices*stride; at<bytes.length; at+=12) {
    const triangle = [0,4,8].map(offset=>vertices[bytes.readUInt32LE(at+offset)]);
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
      bytes.writeUInt32LE(level.vertices,level.vertices*meshVertexBytes);
      assert.throws(()=>inspectMeshChunkPayload(bytes,level,part.bounds),/index exceeds/);
    }
  }
  const joins=[...shared.values()].filter(rows=>rows.length>1);
  assert(joins.length>0);
  for (const [a,b] of joins) assert.deepEqual(a,b);
});
