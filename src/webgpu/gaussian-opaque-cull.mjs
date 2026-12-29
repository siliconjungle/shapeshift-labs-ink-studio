import { sortTile, spatialGroupSize, opaqueDepthTile as baseTile } from './gaussian-shaders.mjs';

const roundUp = n => 2 ** Math.ceil(Math.log2(n));
export const gaussianGroupBytes = (count, spatial = false) =>
  Math.ceil(count / (spatial ? spatialGroupSize : sortTile / 2)) * 32;

// Keep the original storage and stable depth keys. Change only which source
// rows a workgroup tests together. The index is built once on static upload.
export function spatialRows(data) {
  const n = data.length / 16;
  let lx=Infinity, ly=Infinity, lz=Infinity, hx=-Infinity, hy=-Infinity, hz=-Infinity;
  for (let at=0; at<data.length; at+=16) {
    const x=data[at],y=data[at+1],z=data[at+2];
    lx=Math.min(lx,x); ly=Math.min(ly,y); lz=Math.min(lz,z);
    hx=Math.max(hx,x); hy=Math.max(hy,y); hz=Math.max(hz,z);
  }
  // Ten bits per axis form three interleaved radix digits.
  const sx=1023/(hx-lx||1), sy=1023/(hy-ly||1), sz=1023/(hz-lz||1);
  function spread(x) {
    x = (x | x << 16) & 0x030000ff;
    x = (x | x << 8) & 0x0300f00f;
    x = (x | x << 4) & 0x030c30c3;
    return (x | x << 2) & 0x09249249;
  }
  const codes=new Uint32Array(n), hist=new Uint32Array(3072);
  const order=new Uint32Array(n), tmp=new Uint32Array(n);
  for (let i=0, at=0; i<n; i++,at+=16) {
    const key=spread((data[at]-lx)*sx) | (spread((data[at+1]-ly)*sy)<<1) |
      (spread((data[at+2]-lz)*sz)<<2);
    codes[i]=key;
    hist[key&1023]++;
    hist[1024+((key>>>10)&1023)]++;
    hist[2048+(key>>>20)]++;
  }
  for (let d=0; d<3; d++) {
    let count=0;
    for (let j=d*1024; j<(d+1)*1024; j++) {
      const v=hist[j]; hist[j]=count; count+=v;
    }
  }
  for (let i=0; i<n; i++) order[hist[codes[i]&1023]++]=i;
  for (let i=0; i<n; i++) {
    const row=order[i];
    tmp[hist[1024+((codes[row]>>>10)&1023)]++]=row;
  }
  for (let i=0; i<n; i++) {
    const row=tmp[i];
    order[hist[2048+(codes[row]>>>20)]++]=row;
  }
  return order;
}

export function gaussianGroupBounds(data, order) {
  const rows = order ? spatialGroupSize : sortTile / 2, stride = 16, count = data.length / stride;
  const groups = new Float32Array(gaussianGroupBytes(count, !!order)/4);
  for (let first = 0, group = 0; first < count; first += rows, group += 8) {
    let lowX=Infinity,lowY=Infinity,lowZ=Infinity,highX=-Infinity,highY=-Infinity,highZ=-Infinity,variance=0;
    for (let i=first, end=Math.min(first+rows,count); i<end; i++) {
      const at = (order ? order[i] : i)*stride;
      const x=data[at],y=data[at+1],z=data[at+2];
      lowX=Math.min(lowX,x); highX=Math.max(highX,x);
      lowY=Math.min(lowY,y); highY=Math.max(highY,y);
      lowZ=Math.min(lowZ,z); highZ=Math.max(highZ,z);
      const xx=Math.abs(data[at+4]),xy=Math.abs(data[at+5]),xz=Math.abs(data[at+6]);
      const yy=Math.abs(data[at+8]),yz=Math.abs(data[at+9]),zz=Math.abs(data[at+10]);
      // Gershgorin bound on the covariance's largest absolute eigenvalue.
      variance=Math.max(variance,xx+xy+xz,yy+xy+yz,zz+xz+yz);
    }
    if (Number.isFinite(variance) && Math.max(Math.abs(lowX),Math.abs(lowY),Math.abs(lowZ),
        Math.abs(highX),Math.abs(highY),Math.abs(highZ))<=1e6)
      groups.set([lowX,lowY,lowZ,variance*1.00001,highX,highY,highZ,1],group);
  }
  return groups;
}

// One tile stores the farthest opaque depth. Clear input pixels at depth 1
// keep any footprint that can reach an opening in the opaque geometry.
const reduction = (first) => /* wgsl */ `
@group(0) @binding(0) var src: ${first ? 'texture_depth_2d' : 'texture_2d<f32>'};
@group(0) @binding(1) var dst: texture_storage_2d<r32float,write>;
@compute @workgroup_size(8,8)
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= textureDimensions(dst))) { return; }
  let size = textureDimensions(src);
  var farthest = 0.0;
  for (var y=0u; y<${first ? baseTile : 2}u; y++) {
    for (var x=0u; x<${first ? baseTile : 2}u; x++) {
      let at = id.xy*${first ? baseTile : 2}u+vec2u(x,y);
      if (all(at<size)) { farthest=max(farthest,textureLoad(src,vec2i(at),0)${first ? '' : '.x'}); }
    }
  }
  textureStore(dst,vec2i(id.xy),vec4f(farthest));
}
`;

export function createGaussianDepthPyramid(device) {
  const pipeline = first => device.createComputePipeline({ layout:'auto',
    compute:{ module:device.createShaderModule({label:'Gaussian max-depth reduction',code:reduction(first)}), entryPoint:'main' } });
  const base = pipeline(true), mip = pipeline(false);
  let texture, view, mips, bindings, sources = new WeakMap(), baseWidth=0, baseHeight=0, bytes=0;
  function prepare(width,height) {
    const x=roundUp(Math.ceil(width/baseTile)), y=roundUp(Math.ceil(height/baseTile));
    if (x===baseWidth && y===baseHeight) return view;
    const levels = 1+Math.log2(Math.max(x,y));
    const next = device.createTexture({ label:'Gaussian opaque depth pyramid',size:[x,y],format:'r32float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING, mipLevelCount:levels });
    texture?.destroy();
    texture=next;
    baseWidth=x; baseHeight=y;
    view=next.createView();
    mips=Array.from({length:levels},(_,baseMipLevel)=>next.createView({baseMipLevel,mipLevelCount:1}));
    bindings=mips.slice(1).map((dest,i)=>bind(mip,mips[i],dest));
    sources=new WeakMap();
    bytes=mips.reduce((sum,_,i)=>sum+4*Math.max(1,x>>i)*Math.max(1,y>>i),0);
    return view;
  }
  function bind(pipeline, source,destination) {
    return device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[
      {binding:0,resource:source},{binding:1,resource:destination}
    ]});
  }
  function encode(encoder, depth, timing) {
    let first=sources.get(depth);
    if (!first) {
      first=bind(base,depth.createView({mipLevelCount:1}),mips[0]);
      sources.set(depth,first);
    }
    const pass=encoder.beginComputePass({label:'Reduce current opaque depth',...timing});
    pass.setPipeline(base);
    pass.setBindGroup(0,first);
    pass.dispatchWorkgroups(Math.ceil(baseWidth/8),Math.ceil(baseHeight/8));
    if (bindings.length) pass.setPipeline(mip);
    for (let i=0;i<bindings.length;i++) {
      pass.setBindGroup(0,bindings[i]);
      pass.dispatchWorkgroups(Math.max(1,baseWidth>>(i+4)),Math.max(1,baseHeight>>(i+4)));
    }
    pass.end();
  }
  return {prepare,encode,get bytes(){return bytes;},dispose:()=>texture?.destroy()};
}
