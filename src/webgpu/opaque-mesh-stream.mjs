import { captureStreamingCamera, makeCamera } from '../webgl/view.mjs';
import { inspectMeshChunkManifest, inspectMeshChunkPayload, meshVertexBytes, meshIndexBytes } from '../mesh-chunks.mjs';
import { createGaussianChunkInterest } from './gaussian-interest.mjs';
import { createChunkPayloadReader } from './chunk-payload-reader.mjs';
import { opaqueDepthFormat as depthFormat, validateOpaqueDepth } from './opaque-depth.mjs';

const shader = `
struct Camera { view: mat4x4f, projection: mat4x4f }
@group(0) @binding(0) var<uniform> camera: Camera;
struct Varying {
  @builtin(position) clip: vec4f,
  @location(0) normal: vec3f,
  @location(1) color: vec3f
}
@vertex fn vertex(@location(0) p: vec3f, @location(1) n: vec3f, @location(2) color: vec4f) -> Varying {
  var clip = camera.projection * camera.view * vec4f(p,1);
  clip.z = (clip.z + clip.w) * .5;
  return Varying(clip,n,color.rgb);
}
@fragment fn fragment(input: Varying, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let normal = normalize(select(-input.normal, input.normal, front));
  let diffuse = max(0.0, dot(normal, normalize(vec3f(.45,.8,.6))));
  return vec4f(input.color * (.38 + .62 * diffuse),1);
}`;

export async function createOpaqueMeshChunkStream(device, toolkit, manifest, {
  url, fetch: fetchFile = globalThis.fetch, format = 'rgba8unorm', budgetBytes, maxTriangles,
  projectedError = {}, startsPerFrame, concurrency, guardPixels = 8, coarseFirst = true
} = {}) {
  inspectMeshChunkManifest(manifest);
  const kit = toolkit?.KIT ?? toolkit, chunks = kit?.procedural?.chunks;
  if (!device?.createRenderPipelineAsync || !chunks?.createSceneStream || typeof fetchFile !== 'function')
    throw new TypeError('Opaque mesh streaming needs WebGPU, the Ink toolkit and fetch');
  const base = new URL('.', url);
  const { archive, groups = [] } = manifest, archiveURL = archive && new URL(archive.file,base);
  const readPayload = createChunkPayloadReader(fetchFile,'Opaque mesh');
  const row = chunk => ({ id:chunk.id, bounds:chunk.bounds, layer:'opaque',
    levels:chunk.levels.map(level => ({ id:level.file, revision:level.file, bytes:level.bytes,
      splats:level.triangles, error:level.error, input:{level,bounds:chunk.bounds,url:new URL(level.file,base),size:level.bytes,
        range:archive && {url:archiveURL,offset:level.offset,bytes:archive.bytes}} })) });
  const leaves = new Map(manifest.chunks.map(chunk => [chunk.id,row(chunk)]));
  const parents = groups.map(group => {
    const parent = row(group);
    const children = group.children.map(id => leaves.get(id));
    // Refine the children that exceed each error threshold independently.
    const finest = children.map(child=>child.levels.at(-1));
    const floor = Math.max(...finest.map(level=>level.error));
    const errors = [...new Set(children.flatMap(child => child.levels.map(level => level.error)))]
      .filter(error=>error>=floor).sort((a,b)=>b-a);
    const cuts = errors.map(error => children.map(child => child.levels.find(level => level.error<=error)));
    if (finest.some((level,i)=>level!==cuts.at(-1)[i])) cuts.push(finest);
    const tiers = Math.min(16-parent.levels.length, cuts.length);
    for (let tier=0; tier<tiers; tier++) {
      const levels = cuts[tiers===1 ? 0 : Math.round(tier*(cuts.length-1)/(tiers-1))];
      const id = group.id+'/children/'+tier;
      parent.levels.push({id,revision:id,bytes:levels.reduce((sum,level)=>sum+level.bytes,0),
        splats:levels.reduce((sum,level)=>sum+level.splats,0),error:Math.max(...levels.map(level=>level.error)),
        input:{parts:levels.map(level=>level.input)}});
    }
    group.children.forEach(id=>leaves.delete(id));
    return {...parent,subjects:group.children};
  });
  const rows = [...parents,...leaves.values()];
  const interest = createGaussianChunkInterest(chunks.visibility.visible);
  interest.replace(rows);

  const module = device.createShaderModule({ label:'Opaque mesh stream', code:shader });
  const pipeline = await device.createRenderPipelineAsync({
    label:'Opaque streamed mesh', layout:'auto',
    vertex:{ module, entryPoint:'vertex', buffers:[{ arrayStride:meshVertexBytes, attributes:[
      { shaderLocation:0, offset:0, format:'float32x3' },
      { shaderLocation:1, offset:12, format:'float32x3' },
      { shaderLocation:2, offset:24, format:'unorm8x4' }
    ] }] },
    fragment:{ module, entryPoint:'fragment', targets:[{format}] },
    primitive:{ topology:'triangle-list' },
    depthStencil:{ format:depthFormat, depthWriteEnabled:true, depthCompare:'less' }
  });
  let loadedBytes = 0, uploads = 0, disposed = false, depth;
  let current, currentWidth, currentHeight, currentSelection, currentObserver, draw, drawView, drawMeshes = [];
  function uploadMesh({level,bounds}, bytes) {
    const indexOffset = inspectMeshChunkPayload(bytes,level,bounds);
    const buffer = device.createBuffer({ label:'Resident opaque mesh chunk',size:bytes.length,
      usage:GPUBufferUsage.VERTEX|GPUBufferUsage.INDEX|GPUBufferUsage.COPY_DST });
    try {
      device.queue.writeBuffer(buffer,0,bytes);
      loadedBytes += bytes.length;
      uploads++;
      return {buffer,bounds,indexOffset,indexFormat:level.indexFormat??'uint32',indexLength:level.triangles*3*meshIndexBytes(level),
        bytes:bytes.length,count:level.triangles};
    } catch (error) {
      buffer.destroy();
      throw error;
    }
  }
  function readMesh(input, signal) {
    if (input.level.bytes > device.limits.maxBufferSize) throw new RangeError('Opaque mesh level exceeds the GPU buffer limit');
    return readPayload(input,signal);
  }
  const planner = chunks.createSceneStream({
    budgetBytes,maxSplats:maxTriangles,projectedError,startsPerFrame,concurrency,guardPixels,coarseFirst,
    retainDetail:groups.length>0,maxCandidates:65536,maxPortals:0,query:(_view,planes,guard)=>interest.query(planes,guard),
    async load({ input }, { signal }) {
      const {parts} = input;
      if (!parts) {
        const bytes = await readMesh(input,signal);
        signal.throwIfAborted();
        return uploadMesh(input,bytes);
      }
      const controller = new AbortController(), groupSignal = AbortSignal.any([signal,controller.signal]);
      const pending = parts.map(async part=>readMesh(part,groupSignal)), meshes = [];
      try {
        const payloads = await Promise.all(pending);
        groupSignal.throwIfAborted();
        for (let i=0; i<parts.length; i++) meshes.push(uploadMesh(parts[i],payloads[i]));
        return {meshes,bytes:meshes.reduce((sum,mesh)=>sum+mesh.bytes,0),count:meshes.reduce((sum,mesh)=>sum+mesh.count,0)};
      } catch (error) {
        controller.abort();
        await Promise.allSettled(pending);
        for (const mesh of meshes) mesh.buffer.destroy();
        throw error;
      }
    },
    sizeOf:value=>value.bytes,splatsOf:value=>value.count,
    release(value) {
      if (value.meshes) for (const mesh of value.meshes) mesh.buffer.destroy();
      else value.buffer.destroy();
    }
  });
  const uniforms = new Float32Array(32);
  let cameraBuffer, cameraBinding;
  try {
    cameraBuffer = device.createBuffer({ label:'Opaque mesh camera',size:uniforms.byteLength,
      usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST });
    cameraBinding = device.createBindGroup({ layout:pipeline.getBindGroupLayout(0),
      entries:[{binding:0,resource:{buffer:cameraBuffer}}] });
  } catch (error) {
    planner.dispose();
    cameraBuffer?.destroy();
    throw error;
  }

  function drawFor(view) {
    if (draw && view===drawView) return draw;
    const meshes=[];
    let planes;
    for (const {value} of view.entries) {
      if (value.meshes) {
        planes ??= chunks.visibility.frustum(view.camera);
        for (const mesh of value.meshes) if (chunks.visibility.visible(mesh.bounds,planes)) meshes.push(mesh);
      } else meshes.push(value);
    }
    drawView=view;
    if (draw && meshes.length===drawMeshes.length && meshes.every((mesh,i)=>mesh===drawMeshes[i]))
      return draw;
    const encoder=device.createRenderBundleEncoder({colorFormats:[format],depthStencilFormat:depthFormat});
    encoder.setPipeline(pipeline);
    encoder.setBindGroup(0,cameraBinding);
    let triangles=0;
    for (const {buffer,indexOffset,indexFormat,indexLength,count} of meshes) {
      encoder.setVertexBuffer(0,buffer,0,indexOffset);
      encoder.setIndexBuffer(buffer,indexFormat,indexOffset,indexLength);
      encoder.drawIndexed(count*3);
      triangles+=count;
    }
    drawMeshes=meshes;
    draw={bundle:encoder.finish(),triangles,draws:meshes.length};
    return draw;
  }

  function render(target, {background = manifest.world.bg, backgroundAlpha = 1, selected = [], opaqueDepth, ...frame} = {}) {
    if (disposed) throw new Error('Opaque mesh stream is disposed');
    if (!target || target.format!==format || target.sampleCount!==1 || target.dimension!=='2d' ||
        target.depthOrArrayLayers!==1 || !(target.usage & GPUTextureUsage.RENDER_ATTACHMENT))
      throw new TypeError('Supply a single-sampled 2D target in the opaque mesh stream format');
    if (opaqueDepth !== undefined) validateOpaqueDepth(opaqueDepth, target);
    const {width,height}=target, {world}=manifest;
    const {snapshot,camera}=captureStreamingCamera(world,frame,width,height);
    const {view,projection}=makeCamera(world,{cameraSnapshot:snapshot},width,height);
    const sameCamera = current && width===currentWidth && height===currentHeight &&
      view.every((value,i)=>value===uniforms[i]) && projection.every((value,i)=>value===uniforms[i+16]);
    if (!sameCamera) {
      uniforms.set(view);
      uniforms.set(projection,16);
      device.queue.writeBuffer(cameraBuffer,0,uniforms);
      currentWidth=width;
      currentHeight=height;
    }
    if (!opaqueDepth && (depth?.width!==width || depth.height!==height)) {
      const next=device.createTexture({label:'Opaque mesh depth',size:[width,height],format:depthFormat,
        usage:GPUTextureUsage.RENDER_ATTACHMENT});
      depth?.destroy();
      depth=next;
    }
    const sameSelection = Array.isArray(selected) && selected.length===currentSelection?.length &&
      selected.every((id,i)=>id===currentSelection[i]);
    const previous=planner.stats();
    if (!sameCamera || !sameSelection || !camera.observer.every((value,i)=>value===currentObserver[i]) ||
        current.budget.ready!==current.budget.admitted ||
        previous.loading || previous.loaded!==previous.admitted) {
      current=planner.advance({place:'mesh',camera,selected});
      currentSelection=selected.slice();
      currentObserver=camera.observer;
    }
    const viewCut=current.views[0], {bundle,triangles,draws}=drawFor(viewCut);
    const encoder=device.createCommandEncoder();
    const pass=encoder.beginRenderPass({label:'Draw streamed opaque mesh',colorAttachments:[{
      view:target.createView(), loadOp:'clear', storeOp:'store', clearValue:[...background.map(channel=>channel/255),backgroundAlpha]
    }],depthStencilAttachment:{view:(opaqueDepth??depth).createView({mipLevelCount:1}),
      depthClearValue:1,depthLoadOp:'clear',depthStoreOp:opaqueDepth?'store':'discard'}});
    pass.executeBundles([bundle]);
    pass.end();
    device.queue.submit([encoder.finish()]);
    return {triangles,draws,visible:current.budget.visible,admitted:current.budget.admitted,ready:current.budget.ready,
      fallback:current.budget.fallback,
      loadedBytes,uploads,bytes:planner.stats().bytes,failures:planner.failures(),
      ...(opaqueDepth && {cameraSnapshot:snapshot}),
      chunks:viewCut.entries.map(({chunk,level,errorPx})=>({chunk,level,errorPx}))};
  }
  return Object.freeze({render,ready:planner.ready,retry:planner.retry,dispose() {
    if (disposed) return;
    disposed=true;
    planner.dispose();
    current=draw=drawView=undefined;
    drawMeshes=[];
    cameraBuffer.destroy();
    depth?.destroy();
  }});
}
