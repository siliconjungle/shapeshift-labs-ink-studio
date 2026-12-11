const stampScale = 4096;
const maxMarks = 131072; // Leaves headroom in the signed atomic grid and pairwise tap sums.
const blend = {
  color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
  alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' }
};
const unit = value => Number.isFinite(value) && value >= 0 && value <= 1;

export async function createGaussianWashRenderer(device, {
  width, height, capacity, sigma = [6, 6], opacity = 0.095, color = [1, 1, 1],
  format = 'rgba8unorm', depthFormat
} = {}) {
  const maxDimension = device.limits.maxTextureDimension2D;
  if (![width, height].every(n => Number.isInteger(n) && n > 0 && n <= maxDimension) ||
      !Number.isInteger(capacity) || capacity < 1 || capacity > maxMarks) {
    throw new RangeError('Invalid Gaussian wash dimensions or capacity');
  }
  if (sigma?.length !== 2 || !Array.from(sigma).every(n => Number.isFinite(n) && n >= 4 && n <= 20) ||
      !Number.isFinite(opacity) || opacity <= 0 || opacity > 0.15 ||
      color?.length !== 3 || !Array.from(color).every(unit)) {
    throw new RangeError('Invalid Gaussian wash footprint or pigment');
  }
  const [sigmaX, sigmaY] = sigma;
  // Bound the omitted tail to roughly a quarter of an 8-bit step even if the
  // entire capacity overlaps. Four sigma is enough for a small wash.
  const support = Math.sqrt(2 * Math.log(Math.max(Math.exp(8), capacity * opacity * 1020)));
  const radiusX = Math.ceil(support * sigmaX);
  const radiusY = Math.ceil(support * sigmaY);
  // Keep enough offscreen samples for the filter and the four-tap cubic stamp.
  const padX = radiusX + 2;
  const padY = radiusY + 2;
  const fieldWidth = width + 2 * padX;
  const fieldHeight = height + 2 * padY;
  const gridBytes = fieldWidth * fieldHeight * 4;
  const intermediateBytes = width * fieldHeight * 16;
  const storageLimit = Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize);
  if (Math.max(gridBytes, intermediateBytes, capacity * 8) > storageLimit) {
    throw new RangeError('Gaussian wash exceeds the device storage limit');
  }

  // Optical depth is -log(1 - opacity * gx * gy). Each Taylor term separates into
  // two 1D taps. Four terms keep the series error bounded even as marks overlap.
  const taps = new Float32Array((radiusX + radiusY + 2) * 4);
  for (const [offset, radius, spread, vertical] of [
    [0, radiusX, sigmaX, false], [radiusX + 1, radiusY, sigmaY, true]
  ]) {
    for (let i = 0; i <= radius; i++) {
      const g = Math.exp(-0.5 * (i / spread) ** 2);
      for (let term = 1; term <= 4; term++) {
        taps[(offset + i) * 4 + term - 1] = g ** term * (vertical ? opacity ** term / term : 1);
      }
    }
  }
  const stampShader = device.createShaderModule({ label: 'Gaussian wash stamp', code: /* wgsl */`
struct Settings { count: u32, depth: f32 }
@group(0) @binding(0) var<storage, read> centers: array<vec2f>;
@group(0) @binding(1) var<storage, read_write> counts: array<atomic<i32>>;
@group(0) @binding(2) var<uniform> settings: Settings;

// Catmull-Rom reconstruction of the impulse at a fractional pixel center.
fn weights(t: f32) -> vec4f {
  let t2 = t * t;
  let t3 = t * t2;
  return vec4f(-0.5*t+t2-0.5*t3, 1.-2.5*t2+1.5*t3, 0.5*t+2.*t2-1.5*t3, -0.5*t2+0.5*t3);
}

@compute @workgroup_size(128)
fn stamp(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= settings.count) { return; }
  let center = centers[id.x] + vec2f(${padX}, ${padY}) - vec2f(0.5);
  if (!all(center >= vec2f(-2)) || !all(center <= vec2f(${fieldWidth + 2}, ${fieldHeight + 2}))) {
    return;
  }
  let cell = vec2i(floor(center)) - vec2i(1);
  let wx = weights(fract(center.x));
  let wy = weights(fract(center.y));
  var cumulative = 0.;
  var stored = 0;
  for (var y = 0; y < 4; y++) {
    for (var x = 0; x < 4; x++) {
      let dst = cell + vec2i(x, y);
      // Round the running sum to preserve the mass of every mark.
      cumulative += wx[x] * wy[y] * ${stampScale}.0;
      let next = select(i32(round(cumulative)), ${stampScale}, x == 3 && y == 3);
      let weight = next - stored;
      stored = next;
      if (weight != 0 && all(dst >= vec2i(0)) && all(dst < vec2i(${fieldWidth}, ${fieldHeight}))) {
        atomicAdd(&counts[dst.y * ${fieldWidth} + dst.x], weight);
      }
    }
  }
}
` });
  const horizontalShader = device.createShaderModule({ label: 'Gaussian wash horizontal filter', code: /* wgsl */`
@group(0) @binding(0) var<storage, read> counts: array<i32>;
@group(0) @binding(1) var<storage, read_write> rows: array<vec4f>;
@group(0) @binding(2) var<storage, read> taps: array<vec4f>;

@compute @workgroup_size(16, 8)
fn filterRows(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= ${width}u || id.y >= ${fieldHeight}u) { return; }
  let p = i32(id.y) * ${fieldWidth} + i32(id.x) + ${padX};
  var sum = f32(counts[p]) * taps[0];
  for (var i = 1; i <= ${radiusX}; i++) {
    sum += f32(counts[p-i] + counts[p+i]) * taps[i];
  }
  rows[id.y * ${width}u + id.x] = sum / ${stampScale}.0;
}
` });
  const resolveShader = device.createShaderModule({ label: 'Gaussian wash vertical resolve', code: /* wgsl */`
struct Settings { count: u32, depth: f32 }
@group(0) @binding(0) var<storage, read> rows: array<vec4f>;
@group(0) @binding(1) var<storage, read> taps: array<vec4f>;
@group(0) @binding(2) var<uniform> settings: Settings;

@vertex fn vertex(@builtin(vertex_index) id: u32) -> @builtin(position) vec4f {
  let corner = vec2f(f32((id << 1u) & 2u), f32(id & 2u));
  return vec4f(corner * 2. - 1., settings.depth, 1.);
}

@fragment fn resolve(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let p = (i32(pos.y) + ${padY}) * ${width} + i32(pos.x);
  var tau = dot(rows[p], taps[${radiusX + 1}]);
  for (var i = 1; i <= ${radiusY}; i++) {
    let offset = i * ${width};
    tau += dot(rows[p-offset] + rows[p+offset], taps[${radiusX + 1}+i]);
  }
  let alpha = 1. - exp(-max(0., tau));
  return vec4f(vec3f(${Array.from(color).join(', ')}) * alpha, alpha);
}
` });
  const [stamp, horizontal, resolve] = await Promise.all([
    device.createComputePipelineAsync({ layout: 'auto', compute: { module: stampShader, entryPoint: 'stamp' } }),
    device.createComputePipelineAsync({ layout: 'auto', compute: { module: horizontalShader, entryPoint: 'filterRows' } }),
    device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: resolveShader, entryPoint: 'vertex' },
      fragment: { module: resolveShader, entryPoint: 'resolve', targets: [{ format, blend }] },
      ...(depthFormat && { depthStencil: { format: depthFormat, depthCompare: 'less-equal', depthWriteEnabled: false } })
    })
  ]);

  const { STORAGE, COPY_DST, UNIFORM } = GPUBufferUsage;
  const buffers = [];
  function buffer(label, size, usage) {
    const result = device.createBuffer({ label: 'Gaussian wash ' + label, size, usage });
    buffers.push(result);
    return result;
  }
  function bind(pipeline, ...resources) {
    return device.createBindGroup({
      layout: pipeline.getBindGroupLayout(0),
      entries: resources.map((buffer, binding) => ({ binding, resource: { buffer } }))
    });
  }
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const resource of buffers) resource.destroy();
  }
  function assertLive() {
    if (disposed) throw new Error('Gaussian wash renderer has been disposed');
  }
  try {
    const grid = buffer('impulses', gridBytes, STORAGE | COPY_DST);
    const intermediate = buffer('filtered rows', intermediateBytes, STORAGE);
    const centers = buffer('centers', capacity * 8, STORAGE | COPY_DST);
    const settings = buffer('settings', 8, UNIFORM | COPY_DST);
    const weights = buffer('filter taps', taps.byteLength, STORAGE | COPY_DST);
    device.queue.writeBuffer(weights, 0, taps);
    const stampBind = bind(stamp, centers, grid, settings);
    const horizontalBind = bind(horizontal, grid, intermediate, weights);
    const resolveBind = bind(resolve, intermediate, weights, settings);
    const parameters = new DataView(new ArrayBuffer(8));
    let count = 0;

    return {
      update(positions, depth = 0.5) {
        assertLive();
        if (!(positions instanceof Float32Array) || positions.length % 2 ||
            positions.length > capacity * 2 || !unit(depth)) {
          throw new RangeError('Invalid Gaussian wash centers or depth');
        }
        count = positions.length / 2;
        if (!count) return;
        parameters.setUint32(0, count, true);
        parameters.setFloat32(4, depth, true);
        device.queue.writeBuffer(centers, 0, positions);
        device.queue.writeBuffer(settings, 0, parameters);
      },
      prepare(encoder) {
        assertLive();
        if (!count) return;
        encoder.clearBuffer(grid);
        const pass = encoder.beginComputePass({ label: 'Filter Gaussian wash' });
        pass.setPipeline(stamp);
        pass.setBindGroup(0, stampBind);
        pass.dispatchWorkgroups(Math.ceil(count / 128));
        pass.setPipeline(horizontal);
        pass.setBindGroup(0, horizontalBind);
        pass.dispatchWorkgroups(Math.ceil(width / 16), Math.ceil(fieldHeight / 8));
        pass.end();
      },
      draw(pass) {
        assertLive();
        if (!count) return;
        pass.setPipeline(resolve);
        pass.setBindGroup(0, resolveBind);
        pass.draw(3);
      },
      dispose
    };
  } catch (error) {
    dispose();
    throw error;
  }
}
