import { createOpaqueMeshChunkStream } from '../../webgpu.mjs';

const view = document.querySelector('#view'), status = document.querySelector('#status');
view.tabIndex = 0;
const paint = value => { if (status.textContent !== value) status.textContent = value; };
let stream, device, lost = false;
try {
  const adapter = await navigator.gpu?.requestAdapter();
  if (!adapter) throw new Error('Open this preview in a WebGPU browser on localhost or HTTPS.');
  device = await adapter.requestDevice();
  const context = view.getContext('webgpu'), format = navigator.gpu.getPreferredCanvasFormat();
  const url = new URL(new URLSearchParams(location.search).get('manifest') ?? './pack/manifest.json', location.href);
  const response = await fetch(url);
  if (!response.ok) throw new Error('Build a pack with scripts/pack-opaque-mesh.mjs or pass its manifest in the address.');
  const manifest=await response.json();
  stream=await createOpaqueMeshChunkStream(device,KIT,manifest,{
    url,format,budgetBytes:32*1024**2,maxTriangles:1000000,startsPerFrame:8,concurrency:8
  });
  context.configure({device,format,alphaMode:'opaque'});
  const camera={...manifest.world.cam};
  const turn = (x,y) => {
    camera.yaw+=x;
    camera.pitch=Math.max(-1.45,Math.min(1.45,camera.pitch+y));
  };
  const zoom = amount => {
    camera.dist=Math.max(manifest.world.radius*.55,Math.min(manifest.world.radius*15,camera.dist*Math.exp(amount)));
  };
  view.addEventListener('pointerdown',event=>view.setPointerCapture(event.pointerId));
  view.addEventListener('pointermove',event=>{
    if (view.hasPointerCapture(event.pointerId)) turn(-event.movementX*.009,event.movementY*.009);
  });
  view.addEventListener('wheel',event=>{event.preventDefault();zoom(event.deltaY*.001);},{passive:false});
  view.addEventListener('keydown',event=>{
    const actions={ArrowLeft:()=>turn(-.12,0),ArrowRight:()=>turn(.12,0),ArrowUp:()=>turn(0,-.12),
      ArrowDown:()=>turn(0,.12),'+':()=>zoom(-.12),'-':()=>zoom(.12)};
    if (Object.hasOwn(actions,event.key)) { event.preventDefault(); actions[event.key](); }
  });
  function frame() {
    if (lost) return;
    try {
      const {triangles,draws,bytes,ready,admitted,failures}=stream.render(context.getCurrentTexture(),camera);
      paint(failures.length ? failures[0].message :
        triangles.toLocaleString()+' triangles · '+draws+' draws · '+(bytes/1048576).toFixed(1)+' MiB resident · '+
        ready+' of '+admitted+' regions ready');
      requestAnimationFrame(frame);
    } catch (error) { stream.dispose(); paint(error.message); }
  }
  device.lost.then(info=>{lost=true;stream.dispose();paint(info.message||'The GPU device was lost.');});
  window.addEventListener('pagehide',event=>{
    if (!event.persisted) { lost=true; stream.dispose(); device.destroy(); }
  });
  requestAnimationFrame(frame);
} catch (error) { stream?.dispose(); device?.destroy(); paint(error.message); }
