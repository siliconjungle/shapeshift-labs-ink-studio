#!/usr/bin/env node
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import ink from '../index.js';
import files from '../cli/asset-files.js';
import hashes from '../cli/gaussian-pack-files.js';
import batch from '../cli/graph-batch.js';
import { readMeshPly } from '../cli/mesh-ply.mjs';
import { meshChunkSchema, meshVertexBytes, meshIndexBytes, meshChunkBytes, inspectMeshChunkManifest } from '../src/mesh-chunks.mjs';

const axisCount = 3;
const plainColor = [203,188,162];
const bounds = () => ({min:[Infinity,Infinity,Infinity],max:[-Infinity,-Infinity,-Infinity]});
function include(box, point) {
  for (let axis=0; axis<axisCount; axis++) {
    box.min[axis]=Math.min(box.min[axis],point[axis]);
    box.max[axis]=Math.max(box.max[axis],point[axis]);
  }
}

function partition(faces, centers, limit, output, groupLimit, groups) {
  if (faces.length <= limit) {
    output.push(faces);
    return;
  }
  const group = groupLimit && faces.length <= limit*groupLimit;
  const first = output.length, nextLimit = group ? 0 : groupLimit;
  const box=bounds();
  for (const face of faces) include(box,centers[face]);
  const extent=box.max.map((end,axis)=>end-box.min[axis]), axis=extent.indexOf(Math.max(...extent));
  faces.sort((a,b)=>centers[a][axis]-centers[b][axis] || a-b);
  const mid=faces.length>>>1;
  partition(faces.slice(0,mid),centers,limit,output,nextLimit,groups);
  partition(faces.slice(mid),centers,limit,output,nextLimit,groups);
  if (group) groups.push({ first, end:output.length });
}

function sharedVertices(regions, faces, count, owners) {
  const owner=new Uint32Array(count), shared=new Uint8Array(count);
  regions.forEach((region,index)=>{
    const part=owners ? owners[index] : index+1;
    for (const face of region) for (const vertex of faces[face]) {
      if (owner[vertex] && owner[vertex]!==part) shared[vertex]=1;
      owner[vertex]=part;
    }
  });
  return shared;
}

function payload(positions, triangles, sources, normals, colors, indexFormat) {
  const vertices = new Map(), indexOffset = positions.length*meshVertexBytes;
  const layout = { triangles:triangles.length, indexFormat, vertices:positions.length };
  const width = meshIndexBytes(layout), result = Buffer.alloc(meshChunkBytes(layout));
  let offset = indexOffset;
  for (const face of triangles) for (const point of face) {
    if (!vertices.has(point)) {
      const vertex = vertices.size, at = vertex*meshVertexBytes, source = sources[point];
      for (let axis=0; axis<3; axis++) {
        result.writeFloatLE(positions[point][axis],at+4*axis);
        result.writeFloatLE(normals[source][axis],at+12+4*axis);
        result[at+24+axis]=colors?.[source*3+axis] ?? plainColor[axis];
      }
      result[at+27]=255;
      vertices.set(point,vertex);
    }
    if (width === 2) result.writeUInt16LE(vertices.get(point),offset);
    else result.writeUInt32LE(vertices.get(point),offset);
    offset+=width;
  }
  const written = vertices.size*meshVertexBytes;
  result.copyWithin(written,indexOffset);
  return {vertices:vertices.size,bytes:result.subarray(0,meshChunkBytes({...layout,vertices:vertices.size}))};
}

function surfaceError(source, faces, points, triangles, mapping, geometry, V) {
  const incident = (positions, faces, address) => {
    const rows = Array.from({length:points.length},()=>[]);
    for (const face of faces) {
      const [a,b,c] = face.map(index=>positions[index]);
      const triangle = {a,b,c,u:V.sub(b,a),v:V.sub(c,a)};
      for (const index of new Set(face.map(address))) rows[index].push(triangle);
    }
    return rows;
  };
  const from = incident(source, faces, index=>mapping[index]);
  const to = incident(points, triangles, index=>index);
  let error = 0;
  function measure(point, around, indices, fallback) {
    let best = fallback;
    for (const index of indices) for (const triangle of around[index]) {
      const hit = geometry.closestTrianglePoint(point,triangle);
      if (hit) best = Math.min(best,V.dist(point,hit.at));
    }
    if (Number.isFinite(best)) error=Math.max(error,best);
  }
  const center = (positions,[a,b,c])=>V.mul(V.add(V.add(positions[a],positions[b]),positions[c]),1/3);
  source.forEach((p,index)=>measure(p,to,[mapping[index]],V.dist(p,points[mapping[index]])));
  for (const face of faces) {
    const sample=center(source,face), mapped=face.map(index=>mapping[index]);
    measure(sample,to,mapped,Math.min(...mapped.map(index=>V.dist(sample,points[index]))));
  }
  for (const face of triangles) {
    for (const index of face) measure(points[index],from,[index],Infinity);
    measure(center(points,face),from,face,Infinity);
  }
  return error;
}

function makeLevel(part, points, normals, colors, ratio, geometry, V, indexFormat) {
  const local=new Map(), source=[], triangles=part.faces.map(face=>face.map(global=>{
    if (!local.has(global)) { local.set(global,source.length); source.push(global); }
    return local.get(global);
  }));
  const initial=source.map(index=>points[index]);
  let positions=initial, result=triangles, error=0, representative=source;
  if (ratio < 1) {
    const locked=source.flatMap((global,index)=>part.shared[global] ? [index] : []);
    const simplified=geometry.simplifyQEM({points:initial,triangles},{ratio,locked});
    positions=simplified.points;
    result=simplified.triangles;
    if (positions.length>65536) return null;
    representative=new Array(positions.length);
    const best=new Float64Array(positions.length).fill(Infinity);
    simplified.pointMap.forEach((target,index)=>{
      const distance=Math.hypot(...initial[index].map((value,axis)=>value-positions[target][axis]));
      if (distance < best[target]) { best[target]=distance; representative[target]=source[index]; }
    });
    error=surfaceError(initial,triangles,positions,result,simplified.pointMap,geometry,V);
  }
  const {vertices,bytes}=payload(positions,result,representative,normals,colors,indexFormat);
  return {triangles:result.length,vertices,error,bytes,positions};
}

export function writeMeshPack(mesh, output, {
  trianglesPerChunk = 2048, size = 5, ratios = [.24,.50,1], indexFormat = 'uint16', groupChunks = 0
} = {}) {
  const { positions, indices, colors, normals:authoredNormals } = mesh ?? {};
  if (!(positions instanceof Float32Array) || positions.length < 9 || positions.length % 3 ||
      !(indices instanceof Uint32Array) || !indices.length || indices.length%3 ||
      colors !== undefined && (!(colors instanceof Uint8Array) || colors.length!==positions.length) ||
      authoredNormals !== undefined && (!(authoredNormals instanceof Float32Array) || authoredNormals.length!==positions.length) ||
      !Number.isSafeInteger(trianglesPerChunk) || trianglesPerChunk<16 || trianglesPerChunk>16384 ||
      !Number.isFinite(size) || size<=0 || size>10000 || !Array.isArray(ratios) || !ratios.length ||
      ratios.length>16 || ratios.at(-1)!==1 || ratios.some((ratio,i)=> !Number.isFinite(ratio) || ratio<.01 || ratio<=(ratios[i-1]??0)) ||
      (indexFormat!=='uint16' && indexFormat!=='uint32') || ![0,2,4,8].includes(groupChunks))
    throw new TypeError('Expected indexed XYZ triangles, optional RGB/normals, and increasing mesh LOD ratios ending in 1');
  const count=positions.length/3;
  const {KIT:{V,procedural:{geometry}}}=ink.load();
  const box=bounds(), points=Array.from({length:count},(_,i)=>{
    const point=Array.from(positions.subarray(i*3,i*3+3));
    if (!point.every(Number.isFinite)) throw new RangeError('Invalid mesh position');
    include(box,point);
    return point;
  });
  const center=box.min.map((value,axis)=>(value+box.max[axis])*.5);
  const span=Math.max(...box.max.map((value,axis)=>value-box.min[axis]));
  if (!(span>0)) throw new RangeError('Mesh needs a nonzero extent');
  for (const point of points) for (let axis=0;axis<3;axis++) point[axis]=Math.fround((point[axis]-center[axis])*size/span);
  const sums=Array.from({length:count},()=>[0,0,0]), faces=[], centers=[];
  for (let index=0;index<indices.length;index+=3) {
    const face=Array.from(indices.subarray(index,index+3)), [a,b,c]=face.map(i=>points[i]);
    if (!a || !b || !c || new Set(face).size!==3) throw new RangeError('Invalid mesh face indices');
    const cross=V.cross(V.sub(b,a),V.sub(c,a));
    if (V.len(cross)<1e-12) throw new RangeError('Mesh contains a zero-area or degenerate face');
    for (const i of face) for (let axis=0;axis<3;axis++) sums[i][axis]+=cross[axis];
    faces.push(face);
    centers.push(a.map((value,axis)=>(value+b[axis]+c[axis])/3));
  }
  const normals=sums.map((sum,index)=>{
    const normal=authoredNormals ? Array.from(authoredNormals.subarray(index*3,index*3+3)) : sum;
    const length=V.len(normal);
    if (!Number.isFinite(length)) throw new RangeError('Invalid mesh normal');
    return length>0 ? normal.map(value=>value/length) : [0,1,0];
  });
  const regions=[], parentRegions=[];
  partition(faces.map((_,i)=>i),centers,trianglesPerChunk,regions,groupChunks,parentRegions);
  if (regions.length>65536) throw new RangeError('Opaque mesh pack exceeds the chunk limit');
  const shared=sharedVertices(regions,faces,count);
  const release=batch.claim(output,'Opaque mesh pack');
  try {
    mkdirSync(output,{recursive:true});
    function writeLevel(id, box, result, error) {
      const {vertices,triangles,bytes,positions}=result;
      positions.forEach(point=>include(box,point.map(Math.fround)));
      const file=id+'-'+hashes.shortHash(bytes)+'.imc';
      files.write(path.join(output,file),bytes);
      return {file,vertices,triangles,error,bytes:bytes.length,indexFormat};
    }
    const chunks=regions.map((faceset,index)=>{
      const id='part-'+index, box=bounds(), levels=[];
      const part={faces:faceset.map(face=>faces[face]),shared};
      for (const ratio of ratios.slice().reverse()) {
        const level=makeLevel(part,points,normals,colors,ratio,geometry,V,indexFormat);
        if (!level) continue;
        const finer=levels[0];
        if (finer && (finer.bytes<=level.bytes.length || finer.triangles<=level.triangles)) continue;
        levels.unshift(writeLevel(id,box,level,Math.max(level.error,finer?.error??0)));
      }
      return {id,bounds:box,levels};
    });
    const groups=[];
    if (parentRegions.length) {
      const owners=Uint32Array.from(regions,(_,i)=>i+1);
      parentRegions.forEach(({first,end})=>owners.fill(first+1,first,end));
      const shared=sharedVertices(regions,faces,count,owners);
      for (const {first,end} of parentRegions) {
        const children=chunks.slice(first,end), base=children.map(chunk=>chunk.levels[0]);
        const part={faces:regions.slice(first,end).flatMap(region=>region.map(face=>faces[face])),shared};
        const bound={triangles:base.reduce((sum,part)=>sum+part.triangles,0),
          bytes:base.reduce((sum,part)=>sum+part.bytes,0),error:Math.max(...base.map(part=>part.error))};
        const coarse=[];
        let triangles=bound.triangles, bytes=bound.bytes;
        for (const ratio of [ratios[0]*.9,ratios[0]*.5]) {
          const level=makeLevel(part,points,normals,colors,ratio,geometry,V,indexFormat);
          if (!level || level.triangles>=triangles || level.bytes.length>=bytes) continue;
          const error=Math.max(level.error,bound.error);
          if (coarse[0]?.error>=error) coarse.shift();
          coarse.unshift({level,error});
          triangles=level.triangles;
          bytes=level.bytes.length;
        }
        if (!coarse.length) continue;
        const id='group-'+first, box=bounds();
        for (const child of children) {
          include(box,child.bounds.min);
          include(box,child.bounds.max);
        }
        const levels=coarse.map(({level,error})=>writeLevel(id,box,level,error));
        groups.push({id,bounds:box,children:children.map(chunk=>chunk.id),levels});
      }
    }
    const manifest={schema:meshChunkSchema,world:{bg:[25,29,37],radius:size,
      cam:{target:[0,0,0],yaw:.35,pitch:.18,dist:size*1.65}},chunks,...(groups.length && {groups})};
    inspectMeshChunkManifest(manifest);
    files.json(path.join(output,'manifest.json'),manifest);
    return manifest;
  } finally { release(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const {positionals,values}=parseArgs({allowPositionals:true,options:{
      'chunk-triangles':{type:'string'}, size:{type:'string'}, ratios:{type:'string'}, 'index-format':{type:'string'},
      'group-chunks':{type:'string'} }});
    if (positionals.length!==2)
      throw new Error('Usage: node scripts/pack-opaque-mesh.mjs mesh.ply output [--chunk-triangles 2048] [--size 5] [--ratios .24,.5,1] [--index-format uint16|uint32] [--group-chunks 2|4|8]');
    const manifest=writeMeshPack(readMeshPly(readFileSync(positionals[0])),positionals[1],{
      trianglesPerChunk:Number(values['chunk-triangles']??2048),size:Number(values.size??5),
      ratios:values.ratios?.split(',').map(Number),indexFormat:values['index-format'],groupChunks:Number(values['group-chunks']??0)
    });
    console.log(manifest.chunks.length+' chunks → '+path.join(positionals[1],'manifest.json'));
  } catch (error) {
    console.error(error.message);
    process.exitCode=1;
  }
}
