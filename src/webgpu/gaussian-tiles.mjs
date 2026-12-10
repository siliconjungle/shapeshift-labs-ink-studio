import { opacityBoundsTag, opacityBoundsSteps, gaussianOpacityCutoff } from './gaussian-shaders.mjs';

export const gaussianTileSize = 16;
const binLanes = 128;
const batchSize = 32;
// Keep the depth bins at 16×16 and composite each 8×16 half independently.
// Each half can stop when its pixels are opaque, and both halves reuse the bin.
const rasterWidth = gaussianTileSize / 2;
const rasterHeight = gaussianTileSize;

const settingsSource = /* wgsl */ `
struct Settings {
  grid: vec2u,
  size: vec2u,
  middleWords: u32,
  topWords: u32,
  stride: u32,
  padding: u32,
  background: vec4f,
}
`;

const common = settingsSource + /* wgsl */ `
struct Ellipse {
  center: vec2f,
  axisX: vec2f,
  axisY: vec2f,
  rgb: u32,
  alpha: f32,
}
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var<storage, read> ellipses: array<Ellipse>;
@group(0) @binding(2) var<storage, read> keys: array<vec4u>;
@group(0) @binding(3) var<storage, read> draw: array<u32,4>;
`;

const clearShader = settingsSource + /* wgsl */ `
@group(0) @binding(0) var<uniform> settings: Settings;
@group(0) @binding(1) var<storage, read_write> masks: array<u32>;

@compute @workgroup_size(${binLanes})
fn main(@builtin(workgroup_id) tile: vec3u, @builtin(local_invocation_index) lane: u32) {
  let start = (tile.y * settings.grid.x + tile.x) * settings.stride;
  for (var i = lane; i < settings.topWords; i += ${binLanes}u) {
    masks[start + i] = 0u;
  }
  for (var middle = lane; middle < settings.middleWords; middle += ${binLanes}u) {
    let parent = start + settings.topWords + middle;
    var occupied = masks[parent];
    if (occupied == 0u) { continue; }
    masks[parent] = 0u;
    // The binning pass sets a parent bit for every fine word it writes.
    let children = start + settings.topWords + settings.middleWords + middle * 32u;
    while (occupied != 0u) {
      masks[children + firstTrailingBit(occupied)] = 0u;
      occupied &= occupied - 1u;
    }
  }
}
`;

const binShader = common + /* wgsl */ `
@group(0) @binding(4) var<storage, read_write> masks: array<atomic<u32>>;

@compute @workgroup_size(${binLanes})
fn main(@builtin(global_invocation_id) id: vec3u) {
  if (id.x >= draw[1]) { return; }
  // Reverse the existing stable back-to-front order, including equal-depth ties.
  let ellipse = ellipses[keys[draw[1] - 1u - id.x].w];
  // The render pipeline clips nonfinite vertices. Check the exponent bits
  // explicitly before converting a projected bound to an integer tile.
  let axisBits = bitcast<vec4u>(vec4f(ellipse.axisX, ellipse.axisY));
  let centerBits = bitcast<vec2u>(ellipse.center);
  if (any((axisBits & vec4u(0x7f800000u)) == vec4u(0x7f800000u)) ||
      any((centerBits & vec2u(0x7f800000u)) == vec2u(0x7f800000u))) { return; }
  let style = ellipse.rgb >> 24u;
  let scale = select(1.0, f32(style & ${opacityBoundsSteps - 1}u) / ${opacityBoundsSteps}.0,
    (style & ${opacityBoundsTag}u) != 0u);
  let center = vec2f(ellipse.center.x, -ellipse.center.y) + vec2f(settings.size) * .5;
  let quad = (abs(ellipse.axisX) + abs(ellipse.axisY)) * scale;
  let reach = sqrt(ellipse.axisX * ellipse.axisX + ellipse.axisY * ellipse.axisY);
  let extent = min(quad, reach) + .01;
  let last = vec2f(settings.grid - 1u);
  let lo = vec2u(clamp(floor((center - extent) / ${gaussianTileSize}.0), vec2f(0), last));
  let hi = vec2u(clamp(floor((center + extent) / ${gaussianTileSize}.0), vec2f(0), last));
  let word = id.x / 32u;
  let middle = word / 32u;
  let bit = 1u << (id.x % 32u);
  // Small bounds are cheaper to bin directly. Use the rectangular bounds
  // for degenerate or extreme projections, too.
  let narrowRows = hi.x > lo.x + 1u && hi.y > lo.y && all(reach > vec2f(.0001))
    && all(reach < vec2f(32768.0));
  var midSlope: f32;
  var spread: f32;
  var extreme: f32;
  var guard: f32;
  if (narrowRows) {
    // The top-down screen Y reverses the sign of the XY term.
    let cross = -(ellipse.axisX.x * ellipse.axisX.y + ellipse.axisY.x * ellipse.axisY.y);
    midSlope = cross / reach.y;
    spread = abs(ellipse.axisX.x * ellipse.axisY.y - ellipse.axisY.x * ellipse.axisX.y) / reach.y;
    extreme = clamp(midSlope / reach.x, -1.0, 1.0);
    // Pad the span against rounding in the rasterizer's inverse transform.
    guard = .025 + .00001 * (reach.x + reach.y + max(abs(center.x),abs(center.y)));
  }
  for (var y = lo.y; y <= hi.y; y++) {
    var firstX = lo.x;
    var lastX = hi.x;
    if (narrowRows) {
      // Extremes in a horizontal strip are either the ellipse extrema,
      // or the ellipse intersections with the nearest strip edge.
      let stripEdges = vec2f(f32(y), f32(y + 1u)) * ${gaussianTileSize}.0 - center.y;
      let strip = clamp((stripEdges + vec2f(-guard, guard)) / reach.y,
        vec2f(-1.0),vec2f(1.0));
      let t = clamp(vec2f(-extreme,extreme),vec2f(strip.x),vec2f(strip.y));
      let dx = midSlope * t + vec2f(-spread,spread) * sqrt(max(vec2f(0), (1.0-t)*(1.0+t)));
      let tiles = vec2u(clamp(floor((center.x + dx + vec2f(-guard,guard)) / ${gaussianTileSize}.0),
        vec2f(0),vec2f(last.x)));
      firstX = max(firstX, tiles.x);
      lastX = min(lastX, tiles.y);
    }
    for (var x = firstX; x <= lastX; x++) {
      let start = (y * settings.grid.x + x) * settings.stride;
      let previous = atomicOr(&masks[start + settings.topWords + settings.middleWords + word], bit);
      if (previous == 0u) {
        let before = atomicOr(&masks[start + settings.topWords + middle], 1u << (word % 32u));
        if (before == 0u) { atomicOr(&masks[start + middle / 32u], 1u << (middle % 32u)); }
      }
    }
  }
}
`;

const pairedOpacity = /* wgsl */ `
fn opacityAt(pixel: vec2f, sample: Sample) -> f32 {
  let delta = pixel - sample.center;
  let uv = vec2f(dot(delta, sample.invX), dot(delta, sample.invY));
  let radius = dot(uv, uv);
  if (!(radius <= 1.0)) { return 0.0; }
  return min(.99, sample.color.a * exp(-4.5 * radius));
}
`;

const rasterShader = paired => common + /* wgsl */ `
@group(0) @binding(4) var<storage, read> masks: array<u32>;
@group(0) @binding(5) var output: texture_storage_2d<rgba16float, write>;

struct Cursor {
  topWord: u32,
  middleWord: u32,
  fineWord: u32,
  topBits: u32,
  middleBits: u32,
  fineBits: u32,
}
struct Sample {
  center: vec2f,
  invX: vec2f,
  invY: vec2f,
  color: vec4f,
}
var<workgroup> remaining: atomic<u32>;
var<workgroup> batchCount: u32;
var<workgroup> ranks: array<u32, ${batchSize}>;
var<workgroup> samples: array<Sample, ${batchSize}>;

// Three levels of masks skip empty ranges of the global depth order.
// One lane gathers a batch for the tile, then the pixel lanes share it.
fn nextRank(start: u32, cursor: ptr<function, Cursor>) -> u32 {
  if ((*cursor).fineBits == 0u) {
    if ((*cursor).middleBits == 0u) {
      while ((*cursor).topBits == 0u) {
        if ((*cursor).topWord >= settings.topWords) { return 0xffffffffu; }
        (*cursor).topBits = masks[start + (*cursor).topWord];
        (*cursor).topWord++;
      }
      let topBit = firstTrailingBit((*cursor).topBits);
      (*cursor).topBits &= (*cursor).topBits - 1u;
      (*cursor).middleWord = ((*cursor).topWord - 1u) * 32u + topBit;
      (*cursor).middleBits = masks[start + settings.topWords + (*cursor).middleWord];
    }
    let middleBit = firstTrailingBit((*cursor).middleBits);
    (*cursor).middleBits &= (*cursor).middleBits - 1u;
    (*cursor).fineWord = (*cursor).middleWord * 32u + middleBit;
    (*cursor).fineBits = masks[start + settings.topWords + settings.middleWords + (*cursor).fineWord];
  }
  let bit = firstTrailingBit((*cursor).fineBits);
  (*cursor).fineBits &= (*cursor).fineBits - 1u;
  return (*cursor).fineWord * 32u + bit;
}

${paired ? pairedOpacity : ''}
@compute @workgroup_size(${rasterWidth}, ${paired ? rasterHeight / 2 : rasterHeight})
fn main(@builtin(global_invocation_id) id: vec3u, @builtin(workgroup_id) tile: vec3u,
    @builtin(local_invocation_index) lane: u32) {
  let size = settings.size;
  let origin = tile.xy * vec2u(${rasterWidth}u, ${rasterHeight}u);
  let parent = origin / ${gaussianTileSize}u;
  let start = (parent.y * settings.grid.x + parent.x) * settings.stride;
  ${paired ? `
  let a = vec2u(id.x, id.y * 2u);
  let b = a + vec2u(0u, 1u);
  let insideA = all(a < size);
  let insideB = all(b < size);
  let pixelA = vec2f(a) + .5 - vec2f(size) * .5;
  let pixelB = vec2f(b) + .5 - vec2f(size) * .5;
  var unfinishedA = insideA;
  var unfinishedB = insideB;
  var transmittanceA = 1.0;
  var transmittanceB = 1.0;
  var rgbA = vec3f(0);
  var rgbB = vec3f(0);
  ` : `
  let inside = all(id.xy < size);
  let pixel = vec2f(id.xy) + .5 - vec2f(size) * .5;
  var unfinished = inside;
  var transmittance = 1.0;
  var rgb = vec3f(0);
  `}
  var cursor: Cursor;
  if (lane == 0u) {
    let owned = min(vec2u(${rasterWidth}u, ${rasterHeight}u), size - origin);
    atomicStore(&remaining, owned.x * owned.y);
  }
  workgroupBarrier();
  loop {
    if (lane == 0u) {
      var count = 0u;
      if (atomicLoad(&remaining) > 0u) {
        while (count < ${batchSize}u) {
          let rank = nextRank(start, &cursor);
          if (rank == 0xffffffffu) { break; }
          ranks[count] = rank;
          count++;
        }
      }
      batchCount = count;
    }
    let count = workgroupUniformLoad(&batchCount);
    if (count == 0u) { break; }
    if (lane < count) {
      let ellipse = ellipses[keys[draw[1] - 1u - ranks[lane]].w];
      let inv = 1.0 / (ellipse.axisX.x * ellipse.axisY.y - ellipse.axisX.y * ellipse.axisY.x);
      samples[lane] = Sample(vec2f(ellipse.center.x, -ellipse.center.y),
        vec2f(ellipse.axisY.y, ellipse.axisY.x) * inv, -vec2f(ellipse.axisX.y, ellipse.axisX.x) * inv,
        vec4f(unpack4x8unorm(ellipse.rgb).rgb, ellipse.alpha));
    }
    workgroupBarrier();
    ${paired ? `
    // Each lane shares the sample load and keeps independent blend and stop states.
    if (unfinishedA || unfinishedB) {
      for (var i = 0u; i < count; i++) {
        let sample = samples[i];
        if (unfinishedA) {
          let alpha = opacityAt(pixelA, sample);
          if (alpha >= ${gaussianOpacityCutoff}) {
            rgbA += (transmittanceA * alpha) * sample.color.rgb;
            transmittanceA *= 1.0 - alpha;
            if (transmittanceA <= 1.0 / 1024.0) {
              unfinishedA = false;
              atomicSub(&remaining, 1u);
            }
          }
        }
        if (unfinishedB) {
          let alpha = opacityAt(pixelB, sample);
          if (alpha >= ${gaussianOpacityCutoff}) {
            rgbB += (transmittanceB * alpha) * sample.color.rgb;
            transmittanceB *= 1.0 - alpha;
            if (transmittanceB <= 1.0 / 1024.0) {
              unfinishedB = false;
              atomicSub(&remaining, 1u);
            }
          }
        }
        if (!unfinishedA && !unfinishedB) { break; }
      }
    }
    ` : `
    if (unfinished) {
      for (var i = 0u; i < count; i++) {
        let sample = samples[i];
        let delta = pixel - sample.center;
        let uv = vec2f(dot(delta, sample.invX), dot(delta, sample.invY));
        let radius = dot(uv, uv);
        if (!(radius <= 1.0)) { continue; }
        let alpha = min(.99, sample.color.a * exp(-4.5 * radius));
        if (alpha < ${gaussianOpacityCutoff}) { continue; }
        rgb += (transmittance * alpha) * sample.color.rgb;
        transmittance *= 1.0 - alpha;
        // The remaining color, including the background, has this weight.
        if (transmittance <= 1.0 / 1024.0) {
          unfinished = false;
          atomicSub(&remaining, 1u);
          break;
        }
      }
    }
    `}
    workgroupBarrier();
  }
  ${paired ? `
  if (insideA) {
    textureStore(output, a, vec4f(rgbA + settings.background.rgb * transmittanceA, 1));
  }
  if (insideB) {
    textureStore(output, b, vec4f(rgbB + settings.background.rgb * transmittanceB, 1));
  }
  ` : `
  if (inside) {
    textureStore(output, id.xy, vec4f(rgb + settings.background.rgb * transmittance, 1));
  }
  `}
}
`;

export function createGaussianTiles(device, resolve, group) {
  const usage = GPUBufferUsage;
  const gridLimit = device.limits.maxComputeWorkgroupsPerDimension;
  const maskLimit = Math.min(device.limits.maxStorageBufferBindingSize, device.limits.maxBufferSize, 64 * 1024 ** 2);
  const compute = (label, code) => device.createComputePipeline({ label, layout: 'auto',
    compute: { module: device.createShaderModule({ label, code }), entryPoint: 'main' } });
  const clear = compute('Clear occupied Gaussian tile mask words', clearShader);
  const bin = compute('Bin depth-ordered Gaussian splats', binShader);
  const raster = compute('Composite front-to-back Gaussian tiles', rasterShader(false));
  let pairedRaster;
  const settings = device.createBuffer({ size: 48, usage: usage.COPY_DST | usage.UNIFORM });
  const uniform = new Uint32Array(12), floats = new Float32Array(uniform.buffer);
  let current;
  function release() {
    current?.masks.destroy();
    current?.color.destroy();
    current = null;
  }
  return {
    prepare(work, input, width, height) {
      const cols = Math.ceil(width / gaussianTileSize), rows = Math.ceil(height / gaussianTileSize);
      const needed = Math.ceil(input / 32);
      if (current?.work === work && current.width === width && current.height === height && current.fineWords >= needed)
        return current;
      const fineWords = Math.max(needed, 1);
      const middleWords = Math.ceil(fineWords / 32), topWords = Math.ceil(middleWords / 32);
      const stride = fineWords + middleWords + topWords;
      const bytes = Math.ceil(cols * rows * stride / 4) * 16;
      if (Math.ceil(width / rasterWidth) > gridLimit || Math.ceil(height / rasterHeight) > gridLimit || bytes > maskLimit) return null;
      release();
      const masks = device.createBuffer({ label: 'Gaussian tile depth masks', size: bytes, usage: usage.STORAGE });
      let color;
      try {
        color = device.createTexture({ label: 'Gaussian tile color', size: [width, height], format: 'rgba16float',
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING });
        const view = { binding: 5, resource: color.createView() };
        const buffers = [settings, work.ellipses, work.keys, work.draw, masks];
        current = { work, width, height, cols, rows, fineWords, middleWords, topWords, stride, masks, color,
          clear: group(clear, settings, masks), bin: group(bin, ...buffers), raster: group(raster, ...buffers, view),
          resolve: group(resolve, { binding: 0, resource: view.resource }),
          bytes: bytes + width * height * 8,
          ready: false };
        return current;
      } catch (error) {
        color?.destroy();
        masks.destroy();
        throw error;
      }
    },
    setBackground(tile, background) {
      uniform.set([tile.cols, tile.rows, tile.width, tile.height, tile.middleWords, tile.topWords, tile.stride]);
      floats.set(background, 8);
      device.queue.writeBuffer(settings, 0, uniform);
    },
    bin(encoder, tile, input, timing) {
      const pass = encoder.beginComputePass({ label: 'Clear and bin Gaussian splats by screen tile', ...timing });
      pass.setPipeline(clear);
      pass.setBindGroup(0, tile.clear);
      pass.dispatchWorkgroups(tile.cols, tile.rows);
      pass.setPipeline(bin);
      pass.setBindGroup(0, tile.bin);
      pass.dispatchWorkgroups(Math.ceil(input / binLanes));
      pass.end();
    },
    draw(encoder, tile, output, startTime, endTime, paired) {
      if (paired && !tile.pairedRaster) {
        pairedRaster ??= compute('Composite adjacent Gaussian pixels', rasterShader(true));
        tile.pairedRaster = group(pairedRaster, settings, tile.work.ellipses, tile.work.keys, tile.work.draw, tile.masks,
          { binding: 5, resource: tile.color.createView() });
      }
      const pass = encoder.beginComputePass({ label: 'Composite Gaussian tiles', ...startTime });
      pass.setPipeline(paired ? pairedRaster : raster);
      pass.setBindGroup(0, paired ? tile.pairedRaster : tile.raster);
      pass.dispatchWorkgroups(Math.ceil(tile.width / rasterWidth), Math.ceil(tile.height / rasterHeight));
      pass.end();
      const finish = encoder.beginRenderPass({ label: 'Resolve Gaussian tile color',
        colorAttachments: [{ view: output, loadOp: 'clear', storeOp: 'store' }], ...endTime });
      finish.setPipeline(resolve);
      finish.setBindGroup(0, tile.resolve);
      finish.draw(3);
      finish.end();
    },
    invalidate() { if (current) current.ready = false; },
    get bytes() { return (current?.bytes ?? 0) + settings.size; },
    dispose() { release(); settings.destroy(); }
  };
}
