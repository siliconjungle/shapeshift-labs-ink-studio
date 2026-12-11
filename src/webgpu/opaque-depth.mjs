export const opaqueDepthFormat = 'depth24plus';

export function validateOpaqueDepth(depth, color) {
  if (!depth?.createView || depth.format !== opaqueDepthFormat || depth.dimension !== '2d' ||
      depth.sampleCount !== 1 || depth.depthOrArrayLayers !== 1 ||
      depth.width !== color.width || depth.height !== color.height ||
      !(depth.usage & GPUTextureUsage.RENDER_ATTACHMENT))
    throw new TypeError('Opaque depth needs a matching single-sampled depth24plus render target');
}
