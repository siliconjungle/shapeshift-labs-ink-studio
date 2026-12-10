import { rasterShader } from './gaussian-shaders.mjs';

export function createGaussianVisibility(device, camera, artCamera, group) {
  const module = device.createShaderModule({ label: 'Gaussian chunk visibility', code: rasterShader(false, false, false, artCamera, false, false, true) });
  const pipeline = device.createRenderPipeline({
    label: 'Sample Gaussian chunk visibility', layout: 'auto',
    vertex: { module, entryPoint: 'vertex' },
    fragment: { module, entryPoint: 'fragment', targets: [{ format: 'rg32uint' }] },
    primitive: { topology: 'triangle-strip' },
    // Traverse the renderer's back-to-front order in reverse so accepted
    // samples can reject the layers behind them.
    depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'less' }
  });
  let target;

  function release() {
    target?.color.destroy();
    target?.depth.destroy();
    target = undefined;
  }

  function resize(width, height) {
    const scale = Math.min(.4, 160 / Math.max(width, height));
    const w = Math.max(1, Math.ceil(scale * width)), h = Math.max(1, Math.ceil(scale * height));
    if (target?.w === w && target?.h === h) return target;
    const usage = GPUTextureUsage.RENDER_ATTACHMENT;
    const size = [w, h];
    const color = device.createTexture({ size, format: 'rg32uint', usage: usage | GPUTextureUsage.COPY_SRC });
    let depth;
    try {
      depth = device.createTexture({ size, format: 'depth32float', usage });
      const next = { color, depth, colorView: color.createView(), depthView: depth.createView(), w, h };
      release();
      return target = next;
    } catch (error) {
      color.destroy();
      depth?.destroy();
      throw error;
    }
  }

  return {
    get bytes() { return target ? target.w * target.h * 12 : 0; },
    encode(encoder, work, atlas, width, height, timing) {
      const { color, colorView, depthView, w, h } = resize(width, height);
      if (work.visibilityAtlas !== atlas) {
        work.visibilityAtlas = atlas;
        work.visibilityBind = group(pipeline, camera, work.ellipses, work.keys, atlas, work.draw);
      }
      const pass = encoder.beginRenderPass({
        label: 'Sample Gaussian chunk visibility', ...timing,
        colorAttachments: [{ view: colorView, clearValue: [0, 0, 0, 0], loadOp: 'clear', storeOp: 'store' }],
        depthStencilAttachment: { view: depthView, depthClearValue: 1, depthLoadOp: 'clear', depthStoreOp: 'discard' }
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, work.visibilityBind);
      pass.drawIndirect(work.draw, 0);
      pass.end();
      const bytesPerRow = Math.ceil(w * 8 / 256) * 256, stride = bytesPerRow / 4;
      const staging = device.createBuffer({ size: bytesPerRow * h,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ, label: 'Visible Gaussian chunk samples' });
      encoder.copyTextureToBuffer({ texture: color }, { buffer: staging, bytesPerRow }, [w, h]);
      return async () => {
        try {
          await staging.mapAsync(GPUMapMode.READ);
          const data = new Uint32Array(staging.getMappedRange()), coverage = new Map();
          for (let y = 0; y < h; y++) for (let i = y * stride; i < y * stride + w * 2; i += 2) {
            if (data[i + 1]) coverage.set(data[i], (coverage.get(data[i]) ?? 0) + 1);
          }
          return coverage;
        } catch {
          return null;
        } finally {
          staging.destroy();
        }
      };
    },
    dispose: release
  };
}
