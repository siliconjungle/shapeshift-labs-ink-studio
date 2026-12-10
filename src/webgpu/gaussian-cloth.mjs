const groupSize = 128;

const source = /* wgsl */ `
struct Settings {
  grid: vec4u,
  light: vec4f,
  shape: vec4f,
}
struct Dab {
  weights: vec4f,
  binding: vec4u,
}
struct Point {
  position: vec4f,
  covariance0: vec4f,
  covariance1: vec4f,
  extra: vec4f,
}
struct Chunk {
  identity: vec4u,
  points: array<Point>,
}
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var<storage, read> xyz: array<f32>;
@group(0) @binding(2) var<storage, read_write> normals: array<vec4f>;
@group(0) @binding(3) var<storage, read> bindings: array<Dab>;
@group(0) @binding(4) var<storage, read> colors: array<u32>;
@group(0) @binding(5) var<storage, read_write> chunk: Chunk;

fn point(i: u32) -> vec3f {
  let j = i * 3u;
  return vec3f(xyz[j], xyz[j+1u], xyz[j+2u]);
}

fn unit(v: vec3f) -> vec3f {
  let magnitude = length(v);
  if (magnitude > 0) { return v / magnitude; }
  return v;
}

@compute @workgroup_size(${groupSize})
fn gridNormals(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  let w = settings.grid.x;
  let h = settings.grid.y;
  if (i >= w*h) { return; }
  let x = i % w;
  let y = i / w;
  let du = point(i + select(0u, 1u, x+1u < w)) - point(i - select(0u, 1u, x > 0u));
  let dv = point(i + select(0u, w, y+1u < h)) - point(i - select(0u, w, y > 0u));
  normals[i] = vec4f(unit(cross(du, dv)), 0);
}

@compute @workgroup_size(${groupSize})
fn poseSplats(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= chunk.identity.z) { return; }
  let dab = bindings[i];
  let w = dab.weights;
  let a = dab.binding.x;
  let b = a + 1u;
  let c = a + settings.grid.x;
  let d = c + 1u;
  let center = point(a)*w.x + point(b)*w.y + point(c)*w.z + point(d)*w.w;
  let n = unit(normals[a].xyz*w.x + normals[b].xyz*w.y + normals[c].xyz*w.z + normals[d].xyz*w.w);
  let face = dot(n, settings.light.xyz);
  let l = settings.light.w + settings.shape.z * select(-face * .75, face, face > 0);
  let shade = u32(clamp(floor(l * f32(dab.binding.z)), 0, f32(dab.binding.z-1u)));
  let rgb = f32(colors[dab.binding.y+shade]);
  let r = settings.shape.x;
  let thin = settings.shape.y;
  chunk.points[i] = Point(vec4f(center, 3), vec4f(r+thin*n.x*n.x, thin*n.x*n.y, thin*n.x*n.z, rgb),
    vec4f(r+thin*n.y*n.y, thin*n.y*n.z, r+thin*n.z*n.z, 16), vec4f(0));
}
`;

export function createGaussianCloth(device) {
  const shader = device.createShaderModule({ label: 'Surface-bound Gaussian cloth', code: source });
  const pipeline = entryPoint => device.createComputePipeline({ layout: 'auto', compute: { module: shader, entryPoint } });
  const normals = pipeline('gridNormals'), splats = pipeline('poseSplats');
  const usage = GPUBufferUsage;
  const maxStorage = Math.min(device.limits.maxBufferSize, device.limits.maxStorageBufferBindingSize);
  const maxPoints = device.limits.maxComputeWorkgroupsPerDimension * groupSize;

  function prepare(binding, points) {
    const { nu, nv, dabs, radius, thickness, sun, ambient, sunGain } = binding ?? {};
    const length = nu * nv, count = dabs?.length;
    if (!Number.isInteger(nu) || !Number.isInteger(nv) || Math.min(nu, nv) < 2 ||
        length > Math.min(maxPoints, Math.floor(maxStorage / 16)) || !Array.isArray(dabs) ||
        !count || count > Math.min(maxPoints, Math.floor(maxStorage / 32)) ||
        !Array.isArray(sun) || sun.length !== 3 ||
        ![radius ** 2, thickness ** 2, ...sun, ambient, sunGain].every(v => Number.isFinite(Math.fround(v))) ||
        !(radius > 0) || !(thickness > 0))
      throw new TypeError('A cloth chunk needs a valid fixed grid and splat binding');
    const packed = new ArrayBuffer(count * 32), weights = new Float32Array(packed), words = new Uint32Array(packed);
    const settings = new ArrayBuffer(48);
    new Uint32Array(settings).set([nu, nv, length, 0]);
    new Float32Array(settings).set([...sun, ambient, radius ** 2, thickness ** 2 - radius ** 2, sunGain], 4);
    const palette = [], offsets = new Map();
    for (let i = 0; i < count; i++) {
      const { corner, weights: w, colors } = dabs[i] ?? {};
      if (!Number.isInteger(corner) || corner < 0 || corner >= length - nu || corner % nu === nu - 1 ||
          !Array.isArray(w) || w.length !== 4 || !Array.from(w).every(v => Number.isFinite(v) && v >= 0 && v <= 1) ||
          !Array.isArray(colors) || !colors.length || colors.length > maxStorage / 4 ||
          !Array.from(colors).every(v => Number.isInteger(v) && v >= 0 && v <= 0xffffff))
        throw new TypeError('Invalid cloth splat binding at row ' + i);
      const key = colors.join();
      if (!offsets.has(key)) {
        if (palette.length + colors.length > maxStorage / 4)
          throw new RangeError('Cloth palette exceeds this WebGPU device limit');
        offsets.set(key, palette.length);
        for (const color of colors) palette.push(color);
      }
      weights.set(w, i*8);
      words.set([corner, offsets.get(key), colors.length], i*8+4);
    }
    const buffers = [];
    function allocate(label, size, flags, initial) {
      const buffer = device.createBuffer({ label, size, usage: flags });
      buffers.push(buffer);
      if (initial) device.queue.writeBuffer(buffer, 0, initial);
      return buffer;
    }
    function dispose() {
      for (const b of buffers) b.destroy();
    }
    try {
      const params = allocate('Cloth grid and lighting parameters', 48, usage.UNIFORM | usage.COPY_DST, settings);
      const pose = allocate('Cloth grid XYZ', length * 12, usage.STORAGE | usage.COPY_DST);
      const normal = allocate('Cloth grid normals', length * 16, usage.STORAGE);
      const mapping = allocate('Cloth splat bindings', packed.byteLength, usage.STORAGE | usage.COPY_DST, packed);
      const color = allocate('Cloth pigment ramps', palette.length * 4, usage.STORAGE | usage.COPY_DST, Uint32Array.from(palette));
      const groups = (pipeline, bindings) => device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
        entries: bindings.map((buffer, binding) => ({ binding, resource: { buffer } })) });
      const grid = groups(normals, [params, pose, normal]);
      const rows = groups(splats, [params, pose, normal, mapping, color, points]);
      return {
        bytes: buffers.reduce((sum, buffer) => sum + buffer.size, 0),
        dirty: false,
        update(positions) {
          if (!(positions instanceof Float32Array) || positions.length !== length*3 || !positions.every(Number.isFinite))
            throw new TypeError('Cloth pose needs one finite float32 XYZ position per grid point');
          device.queue.writeBuffer(pose, 0, positions);
          this.dirty = true;
          return positions.byteLength;
        },
        encode(pass) {
          pass.setPipeline(normals);
          pass.setBindGroup(0, grid);
          pass.dispatchWorkgroups(Math.ceil(length / groupSize));
          pass.setPipeline(splats);
          pass.setBindGroup(0, rows);
          pass.dispatchWorkgroups(Math.ceil(count / groupSize));
        },
        dispose
      };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  return { prepare };
}
