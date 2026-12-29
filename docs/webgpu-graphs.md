# WebGPU texture and geometry graphs

Ink's WebGPU graph compiles a dependency graph of WGSL compute passes. A pass can read textures and buffers together and publish textures or buffers for other passes or for drawing. The GPU owns those resources between passes. Read them back explicitly when an authoring tool or export needs the bytes.

The graph is an opt-in browser module. Request a WebGPU device from a secure origin such as HTTPS or localhost. Ink's full scene renderer uses WebGL 2. The WebGPU Gaussian renderer renders imported clouds directly on the device. WebGPU resources can feed a WebGPU render pass on the same device. To use their data in the WebGL renderer, read back the resource and upload it to the scene.

## Run the gallery

From the repository root:

```sh
npm run build
python3 -m http.server 8180 --bind 127.0.0.1
```

Open [GPU Studies](http://127.0.0.1:8180/examples/webgpu-graphs/). Refraction generates and filters a texture. Change its channel shift or edit its WGSL and apply it live. Fold deforms a 16,641-vertex surface and shades it using the texture from Refraction. Pelagic opens sample PLY and SPZ assets or a local file and renders them through Ink's WebGL 2 pipeline. The [side-by-side viewer](../examples/live-gaussian/index.html) shares a camera between directional RGB and palette views. [Pelagic Current](../examples/gaussian-gpu/index.html) shows GPU culling, projection, and sorting with a denser imported cloud and timing receipts.

## Compile a graph

```js
import { createWebGPUGraph } from './webgpu.mjs';

const adapter = await navigator.gpu?.requestAdapter();
if (!adapter) throw new Error('WebGPU is unavailable');
const device = await adapter.requestDevice();

const graph = await createWebGPUGraph(device, {
  resources: {
    source: { type: 'buffer', size: 16 },
    positions: { type: 'buffer', size: 16 }
  },
  nodes: [{
    id: 'double',
    shader: `
      @group(0) @binding(0) var<storage, read> source: array<f32>;
      @group(0) @binding(1) var<storage, read_write> positions: array<f32>;
      @compute @workgroup_size(4)
      fn main(@builtin(global_invocation_id) id: vec3u) {
        positions[id.x] = source[id.x] * 2.0;
      }
    `,
    bindings: [
      { resource: 'source', mode: 'read-buffer' },
      { resource: 'positions', mode: 'write-buffer' }
    ],
    workgroups: [1]
  }]
});

graph.writeBuffer('source', Float32Array.of(1, 2, 3, 4));
graph.run(['positions']);
const values = new Float32Array((await graph.readBuffer('positions')).buffer);
console.log(values); // [2, 4, 6, 8]
graph.dispose();
device.destroy();
```

The same module also exports `planWebGPUGraph(definition)` for dependency and resource validation without a device. A graph has one writer per resource. Declare additional resources for consecutive stages. Nodes can appear in any order. Inputs with no producer can be uploaded with `writeBuffer()` or `writeTexture()`. A `write-buffer` binding is read/write in WGSL, so a node can evolve its own persistent state. Dependencies between nodes must be acyclic.

| Resource or setting | Contract |
| --- | --- |
| Buffer | `{ type: 'buffer', size }` in bytes, a multiple of four. WGSL defines attribute layout. The GPU buffer can also be used for vertices, indices, or indirect commands. |
| Texture | `{ type: 'texture', width, height, format }`. Formats are `rgba8unorm`, `rgba16float`, `rgba32float`, and `r32float`. Use `textureLoad` for reads and `textureStore` for output. |
| Bindings | Array positions become bindings in group 0. Modes are `read-buffer`, `write-buffer`, `uniform`, `read-texture`, and `write-texture`. |
| Dispatch | `workgroups` gives one to three dispatch dimensions. WGSL declares the thread dimensions with `@workgroup_size`. Guard writes at the edges when dispatch dimensions round up. The default entry point is `main`. |
| Execution | `run(outputs?)` submits commands. `encode(encoder, outputs?)` appends them to a caller's command encoder for rendering in the same submission. Requested outputs limit dispatch to the nodes that produce them and their dependencies. |
| Interop | `get(name)` exposes a borrowed GPU buffer or texture. Use it on the same device. `readBuffer()` and `readTexture()` return byte arrays. Texture readback is tightly packed with no row padding. |
| Ownership | `dispose()` releases resources allocated by the graph. The caller owns the device. Shader or device validation errors reject compilation, leaving an existing graph available to finish rendering. |

For an image-to-geometry workflow, see the gallery's [shader kernels](../examples/webgpu-graphs/kernels.mjs) and [canvas integration](../examples/webgpu-graphs/demo.mjs).

## Import Gaussian splats

```sh
node cli/ink-studio.js render scan.ply --raw --out preview.png
node cli/ink-studio.js turn scan.spz --raw --n 4 --out views.png
```

The same input path works with `sheet`, `clip`, and `snap`. Use `--size` to fit the cloud to a different world size and `--up z` for Z-up captures. Use `--raw` for the imported colors or choose Ink's palette tools for a stylized resolve.

```js
const ink = require('@shapeshift-labs/ink-studio');

async function frame(file) {
  const cloud = await ink.readGaussianSplat(file);
  const world = await ink.gaussianSplatWorld(cloud, { size: 6 });
  return ink.render(world, { w: 640, h: 480, raw: true });
}
```

In the browser, import `decodeGaussianSplat(bytes)` and `gaussianSplatWorld(cloud)` from `webgl.mjs`. Pass the resulting world to `createRenderer()` as you would a baked Ink scene. The PLY-only synchronous function `decodeGaussianPly()` and the async `decodeGaussianSpz()` are available from the same entry.

To keep coefficients on the GPU and shade from the current camera:

```js
const world = gaussianSplatWorld(await decodeGaussianSplat(bytes), {
  colorMode: 'rgb',
  palette: [0x0b1523, 0x24465c, 0x4089a8, 0x86d3d3, 0xcd7e7b, 0xffd5b0]
});
renderer.render(world, { camera, gaussianColor: 'palette', width: 320, height: 240 });
```

- `colorMode: 'rgb'` uses the decoded directional RGB. `colorMode: 'palette'` uses the same shading and resolves the composited pixels against the world palette.
- `gaussianColor` switches a live world between `'rgb'`, `'palette'`, and its packed `'baked'` fallback. The live RGB and palette choices control palette resolve even when the frame supplies `raw`.
- `colorMode: 'baked'` is the default. The CLI and CPU renderer use the packed fallback, including any source-space `viewDirection` supplied at import.
- Live color evaluates degrees 0–4 on the GPU. Perspective rays run from the camera to each splat. Orthographic rays are parallel. The importer keeps the coefficients in source coordinates and applies the inverse of its up-axis rotation to the rays.
- A live cloud uses 12 bytes of RGB coefficient data per term and point before texture padding. For large files, set the decoder's `maxPoints` to suit the device.

- **PLY.** Graphdeco-style Gaussian vertices in ASCII or binary, in either byte order. The first element must be `vertex` with scalar fields for position, log-scale, quaternion, opacity logit, and DC color. Contiguous higher-order SH properties are retained through degree 4.
- **SPZ.** Niantic SPZ versions 1–4. Versions 1–3 use gzip. Version 4 uses Zstandard, decoded natively in supported Node runtimes or with the included fzstd fallback. Ink decodes the core attributes and reports optional extension and antialias flags. Extension payloads and SPZ-specific antialias rendering are outside the Ink world conversion.
- **World conversion.** The decoder retains XYZ, scales, normalized XYZW rotation, opacity and SH coefficients in typed arrays. World conversion fits the cloud and packs each Gaussian's covariance for Ink's renderer. It uses DC color by default. Set `viewDirection: [x, y, z]` in source coordinates to bake the retained harmonics for a fixed viewing direction. Use a live color mode in WebGL to evaluate those coefficients during orbiting.
- **Limits.** Decoding defaults to a four-million-point maximum. Hosts can pass a lower `maxPoints`. A file named `.gsz` must contain a recognized PLY or SPZ payload. Derivative's [Point File In reference](https://docs.derivative.ca/Point_File_In_POP) and [file-type table](https://docs.derivative.ca/File_Types) list `.spz` for this format.

### Render a cloud with GPU visibility

The WebGPU renderer accepts a world from the PLY, SPZ, or GSZ decoder and
draws its baked RGB into a WebGPU texture. Use the same orbit camera
settings as the scene renderer. Set `viewDirection` in `gaussianSplatWorld`
to bake directional color before upload. The WebGL viewer continues to
offer live harmonic color, palette resolve, and its scene and material tools.

```js
import { createGaussianSplatRenderer, decodeGaussianSplat, gaussianSplatWorld } from './webgpu.mjs';

const adapter = await navigator.gpu.requestAdapter();
const device = await adapter.requestDevice({
  requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : []
});
const format = navigator.gpu.getPreferredCanvasFormat();
const context = canvas.getContext('webgpu');
context.configure({ device, format, alphaMode: 'opaque' });
const renderer = await createGaussianSplatRenderer(device, { format });

const cloud = await decodeGaussianSplat(bytes, { maxPoints: renderer.maxSplats });
renderer.setWorld(gaussianSplatWorld(cloud, { size: 6 }));
const report = await renderer.render(context.getCurrentTexture(), {
  yaw: .5, pitch: -.1, profile: true
});
console.log(report);
```

Upload a cloud once with `setWorld` and reuse it across camera moves. A
compute pass projects the full covariance, checks the near and far planes
and the projected three-sigma bounds, and compacts the survivors. A GPU
depth sort orders that compact list back to front, breaking equal depths by
original source index. The visible count limits both indirect sort dispatches
and the indirect draw. The draw consumes the projected ellipses directly.
The normal frame path transfers a 96-byte camera uniform and returns
immediately after submitting commands.

For moving geometry, reserve a resident buffer with
`renderer.uploadChunk(rows, { order, capacity })`, where `capacity` is a
number of splats. Call `renderer.updateChunk(handle, nextRows)` to replace its
active rows. The stable order ID and allocation are reused. The method returns
the number of splat bytes written. Pass an empty `Float32Array` to hide the
chunk while retaining the buffer for a later update.

For a fixed-grid `KIT.cloth` panel, upload its binding once and send the grid
positions on each pose change. This works with live simulation positions and
[cloth takes](cloth-review.md#bake-and-replay) sampled into a `Float32Array`.

```js
const cape = renderer.uploadClothChunk(panel, take.sample(0), { order: 1 });
renderer.updateClothChunk(cape, take.sample(time));
renderer.renderChunks(target, world, [scenery, cape]);
```

Each update writes 12 bytes per grid point. The GPU updates the normals and
Gaussian rows once before projection and depth sorting. The chunk is transient
and uses the panel's own pigment ramps and sun. Supply positions for that
panel only, in its row-major XYZ order. Use the CPU path for tears and when
stage painters modify the cloth's rows. Dispose the chunk when removing the
panel from the scene.

Pass `transient: true` to `uploadChunk` for chunks that move independently
of the scenery. At a fixed view, the renderer can retain the scenery's
projection and depth order, sort the transient chunks, and merge the two
runs on the GPU. This path covers the built-in affine renderer and Colored
Contours with at least 4,096 scenery splats and a transient input at most a
quarter as large. Chunk order and source-row order break ties in both the
merge and the full sort. Camera changes use the full sort, and writes to a
scenery chunk invalidate its retained run. Profiling reports
`staticOrderReused` when the merge uses the retained run.

The renderer retains the last projection and depth order for the built-in
projection path. A draw can reuse them when its projection settings, active
chunks, and uploaded camera values match. Writing a selected chunk invalidates
the result. Writing a chunk outside the last draw leaves it reusable. Each
draw still rasterizes to its requested target. Custom point adapters project
on every draw because they may read caller-owned textures that change in place.

Request `profile: true` for a diagnostic frame. It reads back the count and
optional timestamps. `sortCapacity` is the active padded count in the sort.
The report lists the cloud bytes uploaded since the previous frame and the
camera bytes separately with CPU enqueue timings. A `projectionReused` frame
reports zero camera upload bytes and zero time for the skipped GPU passes.
On a device created with
`timestamp-query`, `gpuMs` gives distinct timings for projection and culling,
sorting, and the raster pass including fragment shading and blending. Devices
without timestamps return `gpuMs: null` with the same counts and upload data.
Call `dispose()` when the renderer is no longer needed.

### Composite dense Gaussian clouds in tiles

Pass `gaussianRaster: 'tiles'` in the frame or `world.look` for clouds with
substantial overdraw. The renderer bins the projected splats into 16×16-pixel
tiles and walks the existing depth order from front to back. Two 8×16
workgroups share each tile's bin. Each pixel stops when its remaining
transmittance is at most 1/1024, and each half stops when all its pixels
finish. A stationary view can reuse the bins while changing the background
or the output texture. When rebinning, the renderer clears the previously
occupied mask words using their parent bits.

Use `gaussianRaster: 'tiles-paired'` to let each lane composite two adjacent
pixels from the same splat batch. Each pixel still has independent coverage,
blending and early termination. This can reduce GPU time for small splats or
thin strokes. Results depend on the scene and GPU, so compare
`gpuMs.raster` across your camera path before enabling it. A frame report
with `pairedRaster: true` used this mode.

Use `gaussianRaster: 'tiles-row'` to composite four horizontal pixels per
lane. They share the splat load and the vertical offset. The renderer
still evaluates the Gaussian and blends in depth order for each pixel.
This can help with wide marks and long strokes. Small splats can be slower
with this mode, so compare a representative set of camera views before
selecting it. A frame report with `rowRaster: true` used this mode.

Tile compositing accumulates in float on the GPU before writing the output.
Expect small color differences from blending directly into an 8-bit target.
Profile the intended views before enabling it. Sparse clouds often draw
faster with quads. `tiledRaster` in the frame report shows whether the tiled
path ran, and `gpuMs.raster` includes binning and the final resolve. The tiled
path supports ordinary affine Gaussians on RGBA8 and BGRA8 unorm targets.
Custom footprints, point adapters, ray projection, selective transparency,
compensated filtering, contours, and frames beyond the tile workspace budget
use their existing raster paths.

### Filter a dense moving wash

`createGaussianWashRenderer(device, options)` composites many faint,
same-color marks as one WebGPU effect. Each frame, give it projected
`Float32Array` XY pairs in top-left render-target pixel coordinates, with
pixel centers at half-integers. All marks share one screen-aligned
Gaussian footprint, one already-shaded pigment in the target's color space,
and a single normalized depth. The renderer stamps the fractional
centers into a grid, applies two one-dimensional optical-depth filters,
and blends one premultiplied layer. The cubic stamp and the four-term
optical-depth series approximate the continuous compositing result.

```js
import { createGaussianWashRenderer } from './webgpu.mjs';

const wash = await createGaussianWashRenderer(device, {
  width, height, capacity: 8192,
  sigma: [11, 8.6], opacity: 0.095, color: [0.39, 0.56, 0.74],
  format: 'rgba8unorm', depthFormat: 'depth24plus'
});

wash.update(projectedCenters, 0.5);
wash.prepare(encoder);
// Begin a full-target render pass that loads scene color and reads opaque depth.
wash.draw(pass);
```

Use a new instance when the dimensions or the footprint change. Each axis
accepts a standard deviation of 4 to 20 pixels. The filter radius grows
with capacity and opacity to keep even overlapping marks' omitted tails
faint. Opacity is capped at 0.15 per mark. With `depthFormat`, attach the
scene's depth buffer read-only in the draw pass. Place the wash between
transparent draws that lie wholly behind or in front where they overlap.
If an effect needs two depths, give each layer its own instance. Call
`update` once before encoding and submitting each frame, pass an empty
array when there are no marks, and call `dispose()` when finished.

The grid has a fixed cost even with few marks. Profile dense washes at
the intended art resolution and footprint size. Direct drawing is
typically faster for sparse effects and narrow marks.

### Preview Gaussian clouds during navigation

Set `gaussianPreview: 'stochastic'` on the frame or in `world.look` and pass
`navigating: true` while the camera moves. The preview skips depth sorting and
uses four depth-tested samples per pixel. It can show visible grain, particularly
on close or translucent subjects. Pass `navigating: false` or omit it on the
next draw to restore the frame's regular sorted renderer.

The preview supports affine coverage on RGBA8 and BGRA8 unorm targets.
Ray projection, selective transparency, custom point adapters, contour
targets, compensated filtering and pixel-area filtering use their regular
paths. Profile frames report `stochasticPreview: true` when the preview ran.
Try it on the orbit slider in [the WebGPU reef demo](../examples/gaussian-gpu/)
with `?preview=stochastic`.

### Share projection for Colored Contours

Create the renderer with `{ contours: true }`. Supply a double-resolution
color texture as the target and set `depth`, `nativeColor`, and `nativeDepth`
on the frame. Both color textures use the renderer format. Both depth textures
use `rgba8unorm`. Set `RENDER_ATTACHMENT | TEXTURE_BINDING` on all four
textures when passing them to the palette resolve. The renderer projects and
sorts once, then draws each grid with its own coverage and snapping. Profiling
reports `highRaster` and `nativeRaster` as well as the full raster interval.

```js
const renderer = await createGaussianSplatRenderer(device, { contours: true });
const resolve = await createGaussianContourResolve(device);
renderer.setWorld(world);
renderer.render(high, { depth, nativeColor: native, nativeDepth });
resolve.resolve(output, { high, depth, native, nativeDepth }, { colors: world.pal });
```

Import both factories from `webgpu.mjs`. The resolve accepts packed
`0xRRGGBB` palette colors and optional `grade` RGB triples in the range 0–1.
Use `dither` to set ordered dithering and `ao` and `reach` for the native depth
occlusion pass. The contour path uses affine projection and center-depth order.

A host can change appearance, position, covariance, or visibility before
projection through `pointAdapter`. Supply WGSL defining
`fn adaptPoint(point: Point, order: u32) -> Point`. The point contains four
`vec4f` fields named `position`, `covariance0`, `covariance1`, and `extra`.
`position.w` holds opacity and `covariance0.w` holds packed pigment with red
in the low byte. Set opacity to zero to cull a point. For optional frame uniforms,
set `bytes` and provide `uniforms(frame)` returning a typed view of that length
for group 0 binding 5. For optional sampled textures, provide `textureViews`
in binding order starting at group 0 binding 6. The host owns those textures
and can update their contents without re-uploading the splats.

### Filter Gaussian footprints on the art grid

Set `gaussianFilter` on the frame or in `world.look` for headless, WebGL,
and WebGPU renders. The WebGPU option also works with resident chunks.

```js
const gaussianFilter = { footprint: 'compensated', projection: 'auto', variance: 0.3 };
renderer.render(context.getCurrentTexture(), { gaussianFilter });
```

- **Compensated footprint.** Add a pixel-scale Gaussian blur to the projected
  covariance. Lower peak opacity by the square root of the old determinant
  divided by the new determinant. This preserves the integrated contribution
  of an isolated Gaussian before truncation and compositing. `variance`
  defaults to .3 and is measured in native art-pixel squared units.
- **Pixel-area footprint.** Set `footprint: 'pixel-area'` to integrate the
  affine Gaussian over the square art pixel. For thin splats the filter uses a
  Gaussian CDF for one screen axis and weighted integration on the other, with
  separate intervals where a diagonal crosses the pixel's edges. Splats whose
  smaller projected standard deviation is at least half a pixel use a
  mass-preserving blur with the square pixel's variance of `1/12`. The CDF
  approximation comes from [Analytic-Splatting](https://arxiv.org/abs/2403.11056).
  Use affine projection and leave `variance` at its pixel-area default of zero.
  WebGPU uses the hardware splat rasterizer and center-depth ordering for this
  option. The Colored Contours shader keeps its existing coverage rules.
- **Ray projection.** For each pixel, sample the Gaussian at its strongest
  contribution along that camera ray between the near and far planes.
  The three-sigma envelope sets the screen bounds. This keeps oblique and
  close splats from inheriting the shape of a single center Jacobian. The
  existing center-depth draw order still applies. Orthographic shots use
  the affine projection.
- **Automatic projection.** Set `projection: 'auto'` to select per Gaussian
  as the camera moves. Studio uses ray projection when the three-sigma depth
  envelope crosses the near plane or the estimated perspective displacement
  exceeds 0.4 pixels on the render grid. Smaller projected changes use the
  affine footprint. Orthographic views use affine projection.
- Set compensated filtering independently of the projection. The defaults
  are `footprint: 'legacy'` and `projection: 'affine'`. Set `variance: 0` with
  compensated filtering, ray projection, or automatic projection for an unblurred footprint. The scene renderers
  apply the profile to eligible Gaussian dabs. Authored footprint masks,
  analytic curves, and continuous opaque surface coverage keep their
  own rules.

WebGPU accumulates compensated and pixel-area splat color in half precision before
resolving to the output. WebGL uses half precision for these filters when
supported. Choose the target or art-grid size before
rendering. For pixel-art delivery, enlarge the resolved grid by nearest
neighbor.

```sh
node cli/ink-studio.js render examples/gaussian-filter-distant.js --w 224 --h 128 --px 1 --raw --gaussian-footprint pixel-area --out distant.png
node cli/ink-studio.js render examples/gaussian-filter-close.js --w 224 --h 128 --px 1 --raw --gaussian-footprint compensated --gaussian-projection ray --out close.png
```

[Aster Relay](../examples/gaussian-filter/) compares both settings live on
a 224 × 128 grid and lets you shift the camera across pixels. The filter
uses the screen-space form of the Mip-Splatting footprint. The ray mode
uses the closest point in whitened Gaussian space. [Mip-Splatting paper](https://arxiv.org/abs/2311.16493) · [Perspective-correct Gaussian evaluation](https://onlinelibrary.wiley.com/doi/full/10.1111/cgf.70014)

### Stream Gaussian chunks

Build a pack from a PLY, SPZ, or GSZ input.

```sh
node scripts/pack-gaussian-chunks.mjs scan.ply packs/scan 2 .2,.1,.05,0 6
```

The arguments after the destination are the spatial cell size, nested
voxel sizes, fitted world size, and optional up axis. A final voxel size
of zero keeps the finest records. The packer groups samples into
spatial chunks, matches the moments of each coarser voxel, and records the
largest source-center displacement per tier. The `manifest.json` records
bounds, levels, revisions, and chunk filenames. The default `raw` encoding
writes little-endian `.bin` payloads with 64 bytes per splat.
Serve the manifest and its files together over HTTP. Code can use
`packGaussianChunks(world, { layer: index => 'foliage', ...settings })`
to assign layer IDs before writing a pack.

Use `--lod boundary` or `{ lod: 'boundary' }` to keep authored
`world.renderMetadata.materialIds` separate within each voxel. For
unlabeled rows, the packer can split on large pigment changes. It also
checks each group for gaps between visible footprints and weights the
fit by opacity and projected area. The pack retains material IDs so
`stream-splats edit` can rebuild the same kind of tiers.
Boundary-aware tiers can keep more splats at the same voxel size. Use
larger voxels if you need to fit the same splat budget.

Use `--encoding irc1` to write order-preserving `.irc` payloads. IRC1
defaults to bounded position and covariance quantization. Add `--lossless`
to preserve every packed float bit. The programmatic options are
`{ encoding: 'irc1' }` and `{ encoding: 'irc1', lossless: true }`.

```sh
node scripts/pack-gaussian-chunks.mjs scan.ply packs/scan-irc --encoding irc1
node scripts/pack-gaussian-chunks.mjs scan.ply packs/scan-exact --encoding irc1 --lossless
```

Each level declares its `encoding` and `payloadBytes`. This length
describes the asset after any HTTP content encoding has been removed.
Older manifests with implicit raw `.bin` levels still load, and a
manifest can mix raw and IRC1 levels. Programmatic packing retains the
unencoded rows in `level.data` and exposes the compressed bytes in
`level.payload` for IRC1. Quantized packs derive chunk bounds from the
decoded footprints and include any position drift in the LOD error.

Pass an authored splat-fit asset to rebuild a pack with source edits.
Use the same world size and up axis that you used while editing.

```sh
node scripts/pack-gaussian-chunks.mjs scan.ply packs/scan 2 .2,.1,.05,0 6 --splat-fit scan-fit.json
```

The pack carries baked RGB pigment, coverage and footprint trims,
transforms, and added or retired rows. Edited rows stay intact across
tiers while surrounding rows remain eligible for voxel merging. The
streamed renderer supports covariance-based footprints with center depth.
The WebGPU pack is a baked RGB derivative of the editable scan.
Repacking the same directory keeps IDs tied to spatial cells, reuses
unchanged files and revisions, and publishes the new manifest after its
payloads are available.

To deploy an existing pack as two static files, build a byte-range archive.

```sh
node scripts/pack-gaussian-archive.mjs packs/scan/manifest.json
```

Serve the resulting `manifest.archive.json` and the `archive-*.bin` named
in it. Pass the archive manifest to the same renderer and scheduler. The
archive preserves the encoded bytes of every level and places nearby cells
in the same tier near one another. The browser combines adjacent levels
requested together and gives each byte range its own cache URL.

The static host must return `206 Partial Content` with `Content-Range`
and serve the archive without content encoding. For cross-origin hosting,
expose `Content-Range` through CORS. Cache the content-addressed archive
as immutable and allow the manifest to revalidate. Stream editing can
reuse archived levels and publish changed levels as loose files. Rerun
the archive command to consolidate those changes for deployment.
[Virtual Mesh static streaming](https://github.com/ericflo/webgpu-virtual-mesh/blob/563e2b04bdfeeb52ebbcc7da6d061f2a433a4167/ARCHITECTURE.md)

Use `--bootstrap-bytes 65536` to embed up to 64 KiB of coarse payloads
for the manifest's opening camera. The exporter favors chunks with larger
projected coverage. Supply `--width`, `--height`, or `--ortho` to match
the opening viewport. The streaming loader uses these bytes when the
camera admits the corresponding chunks. It defaults to coarse-first
loading for an inline preview and accepts `coarseFirst: false` to
override that choice. Use a zero budget for a manifest whose readers
usually start from unrelated views.

After creating a WebGPU renderer and loading Ink's browser toolkit:

```js
import { createGaussianChunkStream } from './webgpu.mjs';

const url = new URL('./packs/scan/manifest.json', location.href);
const manifest = await (await fetch(url)).json();
const stream = createGaussianChunkStream(renderer, KIT, manifest, {
  url,
  budgetBytes: 6 * 1024 * 1024,
  maxSplats: 70000,
  projectedError: { targetPx: 3, hysteresis: .2 },
  guardPixels: 16,
  layers: { foliage: { maxSplats: 20000, splatsPerPixel: .6 } }
});
const report = await stream.render(context.getCurrentTexture(), { yaw: .5, profile: true });
console.log(report.stream);
```

For frequent chunk turnover, pass `chunkArenaBytes` to
`createGaussianSplatRenderer` to reserve a shared GPU buffer. Resident
chunks use aligned ranges that become available when a chunk is released.
Chunks that cannot fit a free range use their own buffer. Transient
chunks and cloth use dedicated buffers. `renderer.chunkArenaStats()`
reports allocated and peak range bytes, allocation count, and fallback
count. The reserve grows GPU memory use when a scene keeps few chunks
resident, so size it against a measured streaming budget.

Advance by rendering frames as the camera moves and while the shot has
pending loads. The renderer uploads each admitted chunk as it arrives,
draws from the resident buffers, and sorts their visible splats together.
The byte budget caps chunk buffers and in-flight reservations at decoded
GPU size. The stream report includes `payloadBytes` and `decodeCpuMs`
for successful loads since the previous render. The render
report lists reusable projection and sort workspace separately as
`workBytes`. The visible splat ceiling applies before GPU culling, so
the profiled GPU visible count is at or below that ceiling. The optional
footprint atlas is reported separately as `stream.footprintBytes`.

Use `coarseFirst: true` to load and draw a cold chunk's coarsest tier
while the tier selected by projected error is fetched. Both tiers reserve
space within `budgetBytes`. If only the selected tier fits, the stream
requests it directly. The stream refines when the selected tier is
resident, and `ready()` waits for those selected tiers. The extra preview
requests can increase the time to full detail.

Set `visibilityRefinement: true` for scenes with substantial occlusion
where coarse tiers give acceptable coverage. It enables coarse-first
loading and samples chunk contributions in a small, asynchronous GPU
pass. The stream prioritizes projected-error refinements by sampled
coverage. Selected chunks still refine, and up to two nearby unsampled
chunks can prefetch detail. A camera change can reveal coarse detail
before the fine tier arrives. Thin or faint contributions can also
remain coarse if the probe misses them. Ray projection, selective
transparency, contour grids and compensated or pixel-area filters use
the regular projected-error policy.

While streaming, keep rendering so new samples can schedule refinements.
`ready()` waits for the tiers requested by the latest plan.
`stream.visibilityRefinement` reports the probe status and number of
observed chunk IDs. When the device supports GPU timing,
`gpuMs.chunkVisibility` measures the probe's raster pass on sampled frames.

Set `uploadBytesPerFrame` to spread uploads from completed loads across
renders. One oversized chunk can upload alone so it always makes progress.
Keep rendering while waiting for `ready()` with this option enabled.
Set `decodedCacheBytes` to retain decoded chunks by revision after GPU
eviction, so returning to an area can skip fetching and decoding those chunks.
The stream reports queued uploads and cache usage when enabled.

Refresh a running stream with the newly published manifest. The next
render uses its revisions to reload changed visible chunks while retaining
the existing handles for unchanged ones.

The stream indexes chunk bounds for camera queries. At a fixed view, manifest
updates only retest added or moved bounds. The per-render `stream.interestChanges`
reports `added`, `removed`, and `updated` arrays of chunk IDs since the previous
render. The query includes the guard band when enabled. A change to a matched
chunk's bounds, layer, subjects, or level definition counts as `updated`.
These events describe spatial interest before residency and draw budgets apply.

```js
const response = await fetch(url, { cache: 'no-cache' });
if (!response.ok) throw new Error('Could not refresh the Gaussian pack');
stream.updateManifest(await response.json());
```

Call `stream.dispose()` before disposing the renderer.

Run the [Glasswater Transect demo](../examples/gaussian-stream/) with:

```sh
npm run build
node examples/gaussian-stream/prepare.mjs
python3 -m http.server 8180 --bind 127.0.0.1
```

Open [Glasswater Transect](http://127.0.0.1:8180/examples/gaussian-stream/)
and play the dolly or scrub the camera. The receipt shows the resident
chunks, draw tiers, memory, visible splats, and per-layer limits.

## Stream an opaque triangle mesh

Pack a triangulated PLY with XYZ positions and optional RGB and normals.
The packer groups nearby faces, simplifies each group at several levels,
and fixes shared vertices to the same positions and attributes at every
level. Existing open edges stay in place. The packer samples each
simplified surface against the original to estimate its projected
error. The browser can show neighboring chunks at different levels
while loading higher detail for the current view.

```sh
npm run build
node scripts/pack-opaque-mesh.mjs scan.ply /tmp/ink-mesh-pack
python3 -m http.server 8180 --bind 127.0.0.1
```

Put the generated pack under your web root and open the
[opaque mesh viewer](../examples/opaque-mesh-stream/index.html).
Supply its manifest URL with `?manifest=/path/to/manifest.json`.
The defaults use a five-unit extent and up to 2,048 triangles per
chunk before simplification. Use `--size`, `--chunk-triangles`, and
`--ratios` to set the extent, chunk size, and tiers.

Use `--group-chunks 4` to bake coarser levels across spatial groups.
The simplifier can remove edges inside a group and keeps the exterior
positions and attributes fixed. The browser chooses the grouped level
by projected error and replaces it once all finer chunks in the group
are ready. Nearby and distant groups can use different levels in the
same frame. The argument accepts 2, 4, or 8, or 0 for individual
chunks. Larger groups can save draws at a distance and make each
refinement load more geometry at once. While changing between
refined levels, the stream shares unchanged child buffers across
the old and new levels. Allow room for both levels in the budget
to keep coverage during a transition. The budget reserves complete
levels and the frame receipt reports actual GPU buffer bytes.

The packer uses local 16-bit indices by default. The browser also
loads existing packs with 32-bit indices. Use `--index-format uint32`
when building a pack for an older viewer.

To deploy an existing mesh pack as two static files, build an archive
from its loose manifest.

```sh
node scripts/pack-opaque-mesh-archive.mjs /tmp/ink-mesh-pack/manifest.json
```

Serve `manifest.archive.json` and the `mesh-archive-*.bin` named in it,
then pass that manifest URL to the viewer. No mesh rebake is needed.
The viewer fetches the requested byte ranges and batches adjacent
chunks in the same request. The host must return `206 Partial Content`
with `Content-Range`, and serve the archive without content encoding.
For cross-origin hosting, expose `Content-Range` through CORS. The
content-addressed archive can use immutable caching.

Add `--compress` to write `manifest.compressed.archive.json`. Each mesh
level can be decoded independently. The packer transposes vertex bytes for
gzip and keeps raw levels when that saves space. The viewer uses compressed
sizes for range requests and decoded sizes for GPU budgeting. The archive
still needs to be served without HTTP content encoding.

```js
import { createOpaqueMeshChunkStream } from './webgpu.mjs';

const url = new URL('./packs/scan/manifest.json', location.href);
const manifest = await (await fetch(url)).json();
const stream = await createOpaqueMeshChunkStream(device, KIT, manifest, {
  url, format, budgetBytes: 32 * 1024 * 1024, maxTriangles: 500000,
  projectedError: { targetPx: 1.5, hysteresis: .15 }
});
const receipt = stream.render(context.getCurrentTexture(), { yaw: .5 });
console.log(receipt.triangles, receipt.bytes);
```

Advance the stream each frame while the camera moves or chunks are
loading. Call `stream.dispose()` to release its GPU resources. The
preview shades vertex colors with a directional light. For textured
reconstructions and residual splats, see [Scan to mesh](scan-to-mesh.md).

### Occlude splats with streamed meshes

Draw the mesh into the frame’s color target and a caller-owned
single-sampled `depth24plus` texture with the same dimensions. Draw
the splats into that color target with the same depth texture and the
camera snapshot returned by the mesh pass.

```js
const target = context.getCurrentTexture();
// Keep this depth texture across frames and recreate it when the target resizes.
const opaqueDepth = device.createTexture({
  size: [target.width, target.height], format: 'depth24plus',
  usage: GPUTextureUsage.RENDER_ATTACHMENT
});
const { cameraSnapshot } = stream.render(target, { yaw: .5, opaqueDepth });
gaussians.renderChunks(target, world, handles, { cameraSnapshot, opaqueDepth });
```

Each mesh render clears color and depth before drawing the currently
resident chunks. The splat draw blends into the resulting color and
reads depth without writing it. Affine footprints use center depth,
so place surface pigment just above the mesh along its normal. Perspective
ray footprints test depth at each sample. Draw opaque coverage in the
mesh and leave thin details or pigment in the splat layer.

Shared depth uses the sorted raster path with uncompensated coverage.
Tile rasterization and stochastic previews use this path when shared
depth is supplied. Draw contours, selective transparency, and
pixel-area filtering separately. The splat profile counts projected
splats before the per-pixel depth test, and stream visibility feedback
uses its conservative fallback in this mode.

For dense interiors, enable `opaqueDepthCull: true` when creating the
Gaussian renderer and include `GPUTextureUsage.TEXTURE_BINDING` on the
depth texture. Studio reduces the current depth into a max-depth pyramid
and checks the bounds of groups of 128 ordinary affine splats before
projecting and sorting. An opening in the opaque depth keeps groups
that could show through it. The profile reports the surviving splats
and `gpuMs.opaqueDepthPyramid` when GPU timestamps are available.

Use `opaqueDepthCull: false` in a frame to skip the pyramid in open views.
Ray-projected, custom-footprint, transient, and updated chunks keep their
ordinary projection and per-pixel depth test. With culling active,
Studio projects against fresh depth every frame so mesh edits and
newly streamed chunks can reveal splats at a fixed camera.

With `opaqueDepthCull: true`, opt into `spatialDepthGroups: true` at
renderer creation to assign nearby splats to the same visibility groups.
This builds a Morton index during static upload and tests groups of 64
instead of 128. Allow four extra GPU bytes per eligible row, one 32-byte
bounds record per group, and temporary host workspace. Original row
IDs still determine depth ties. Updates discard the index along with the
bounds. Compare the same camera path with and without spatial grouping
before choosing it for an asset. Already coherent rows may perform better
in their original order.

## Inspect a patch while orbiting

In the [Pelagic viewer](../examples/live-gaussian/index.html), click either view
or move the cursor with the arrow keys and press Enter. The marker follows the
selected splat in world space. **Base (DC)** shows its constant color and
**Live splat RGB** shows its evaluated harmonics. **Palette pixel** shows the
swatch actually rendered through that patch after the cloud is composited.
The viewer hides the swatch when the splat's contribution falls below the
visibility threshold.

Small orbit steps can flag a swatch jump. **Check ±1°** samples the nearby
views without moving the displayed camera. A jump requires a weighted RGB
distance of at least 24 on the 8-bit scale over at most two degrees of orbit,
with the selected splat visible in both samples.

Hosts can use `createGaussianColorInspector(renderer, world, { width, height })`
from `webgl.mjs`. Pass normalized top-left coordinates and the same camera
frame to `select(u, v, frame)`. After the palette render, call
`inspect(frame, readPalettePixel)` with a callback that reads an RGB pixel at
the returned integer grid coordinates. Coordinates start at the top left.
Pass successive inspection samples to `gaussianSwatchJump(before, after)`
to compare visible swatches on the selection.

### Paint a mask on an imported cloud

In [Pelagic](../examples/live-gaussian/index.html), select **Paint** and drag
over either view. The brush picks nearby visible contributors and retains
their splat indices. Turn the cloud to continue the same mask from another
angle. **Show mask** displays its visible coverage in the palette view. **Erase**, **Undo**,
and **Clear mask** let you revise it.

- **Mask ramp** quantizes the painted region against its own editable swatches.
- **Protect painted pixels** lets the region keep its resolved pixels when
  **Pixel cleanup** is enabled. Ramp and cleanup controls work independently.
- Translucent splats participate through the same back-to-front opacity
  compositing as the color pass. A foreground occluder can hide painted splats.

For browser hosts, import `createSplatMaskPainter` from `webgl.mjs`. Create
it with `(renderer, world, { width, height })` using the palette render's art
grid. Call `stroke(points, frame, { radius, erase })` with normalized
top-left points and a radius in art pixels. Use the returned mask or read
`painter.mask` after `undo()` or `clear()`. The mask can be stored as JSON
and reused with the same imported cloud and vertex order:

```js
renderer.render(world, {
  ...frame, gaussianColor: 'palette', clean: true,
  splatPaint: { mask: painter.mask, ramp: [0x432640, 0x974a5b, 0xf08a62, 0xffdda0], protect: true }
});
```

### Export an indexed turntable sheet

Open **Turntable sheet** in [Pelagic](../examples/live-gaussian/index.html).
Enter angles in degrees in the order you want them to play. Set the tile size,
columns, FPS, and the minimum visible coverage for the cutout. **Build preview**
renders the actual indexed frames. Play the loop or step through the frames
with the pivot crosshair visible. The preview reports empty frames and frames
that touch the tile border.

Download the indexed PNG and JSON sidecar after checking the loop. All tiles
share a palette, including any applied mask ramp, and use the same orthographic
framing and center pivot. The cutout uses splat coverage and reserves a separate
transparent palette entry. JSON includes top-left tile rectangles, tile-local
pivots in pixels, yaw angles in degrees and frame durations in seconds.

Select **Bake normals** before building the preview to export a matching RGBA
normal PNG. Inspect the normal colors or move the light in **Toon light**.
The normal sheet stores view-space XYZ in RGB, with X right, Y up, and +Z toward
the camera. Alpha zero marks a missing normal. Gaussian normals are estimates
from the visible splats' covariance axes. Export coverage and a normal's alpha
can differ where the visible splats lack a reliable surface axis.

Hosts can call `renderer.captureTurntable(world, { angles, width, height, columns,
fps, cutoff, pivot, frame, normals })` for an imported live Gaussian world. `cutoff`
ranges from above zero to one and `pivot` is a world-space XYZ point.
The result contains the shared indexed pixels and their metadata.
`encodeGaussianTurntablePNG(sheet)` from `webgl.mjs` produces a PNG Blob
from that same result. With `normals: true`, the result also contains `normal`
RGBA bytes in the same tile layout. Encode them with
`encodeGaussianTurntableNormalPNG(sheet)`.

Format references. [Graphdeco PLY implementation](https://github.com/graphdeco-inria/gaussian-splatting/blob/main/scene/gaussian_model.py) · [Niantic SPZ](https://github.com/nianticlabs/spz) · [WebGPU specification](https://www.w3.org/TR/webgpu/)

See [Pixel Processor](pixel-processor.md) to run a portable typed image program on CPU and WebGPU and compare its samples.
