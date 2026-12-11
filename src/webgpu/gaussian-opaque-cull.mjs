import { sortTile, opaqueDepthTile as baseTile } from './gaussian-shaders.mjs';

const roundUp = n => 2 ** Math.ceil(Math.log2(n));
export const gaussianGroupBytes = count => Math.ceil(count/(sortTile/2))*32;

export function gaussianGroupBounds(data) {
  const rows = sortTile / 2, stride = 16, count = data.length / stride;
  const groups = new Float32Array(gaussianGroupBytes(count)/4);
  for (let first = 0, group = 0; first < count; first += rows, group += 8) {
    let lowX=Infinity,lowY=Infinity,lowZ=Infinity,highX=-Infinity,highY=-Infinity,highZ=-Infinity,variance=0;
    for (let at=first*stride, end=Math.min(first+rows,count)*stride; at<end; at+=stride) {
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
