import { captureStreamingCamera } from '../webgl/view.mjs';
import { decodeGaussianChunkPayload, gaussianRecordBytes, gaussianRecordFloats, inspectGaussianChunkManifest } from '../gaussian-chunks.mjs';
import { gaussianChunkBytes } from './gaussian-renderer.mjs';
import { createGaussianChunkInterest } from './gaussian-interest.mjs';
import { createChunkPayloadReader } from './chunk-payload-reader.mjs';

const noObservations = new Map();
const visibilityInterval = 8;

function inlinePayload(base64) {
  const decoded = atob(base64), bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i);
  return bytes;
}

function nearbyCamera(a, b) {
  if (!a || a.ortho !== b.ortho || a.pixelHeight !== b.pixelHeight || a.aspect !== b.aspect ||
      a.near !== b.near || a.far !== b.far ||
      Math.abs(a.tangent - b.tangent) > .02 * a.tangent) return false;
  const distance = Math.hypot(...a.eye.map((value, i) => value - b.eye[i]));
  const facing = (first, second) => first[0] * second[0] + first[1] * second[1] + first[2] * second[2];
  return distance <= (a.ortho ? .04 * a.tangent : .15) &&
    facing(a.back, b.back) >= .9995 && facing(a.right, b.right) >= .9995;
}

export function createGaussianChunkStream(renderer, toolkit, manifest, {
  url, fetch: fetchFile = globalThis.fetch, budgetBytes, maxSplats, layers,
  projectedError = {}, guardPixels = 12, startsPerFrame, concurrency, uploadBytesPerFrame, decodedCacheBytes = 0,
  coarseFirst, visibilityRefinement = false
} = {}) {
  const kit = toolkit?.KIT ?? toolkit;
  const createSceneStream = kit?.procedural?.chunks?.createSceneStream ?? toolkit?.procedural?.chunks?.createSceneStream;
  if (!createSceneStream || typeof fetchFile !== 'function' || !renderer?.uploadChunk)
    throw new TypeError('Gaussian streaming needs the Ink toolkit, WebGPU renderer, and a fetch callback');
  if (!Number.isSafeInteger(maxSplats) || maxSplats < 1 || maxSplats > renderer.maxSplats)
    throw new RangeError('Gaussian stream splat budget exceeds the renderer limit or is invalid');
  if (!Number.isSafeInteger(decodedCacheBytes) || decodedCacheBytes < 0 ||
      uploadBytesPerFrame !== undefined && (!Number.isSafeInteger(uploadBytesPerFrame) || uploadBytesPerFrame < 1))
    throw new RangeError('Gaussian streaming needs valid decoded cache and per-frame upload byte budgets');
  if (typeof visibilityRefinement !== 'boolean') throw new TypeError('visibilityRefinement must be a boolean');
  const base = new URL('.', url);
  const readPayload = createChunkPayloadReader(fetchFile);
  const footprintAPI = kit?.splatFootprints ?? toolkit?.splatFootprints;
  const bakeCache = kit?.authoring?.bakeCache ?? toolkit?.authoring?.bakeCache;
  if (decodedCacheBytes && !bakeCache) throw new TypeError('Decoded chunk caching needs the Ink Studio bake cache');
  const cache = decodedCacheBytes ? bakeCache.create({ maxBytes: decodedCacheBytes }) : undefined;
  const waiting = new Set();
  let uploadScheduled = false;
  const visibility = kit?.procedural?.chunks?.visibility ?? toolkit?.procedural?.chunks?.visibility;
  const interest = createGaussianChunkInterest(visibility?.visible);
  const inlinePreview = Array.isArray(manifest?.chunks) &&
    manifest.chunks.some(chunk => Array.isArray(chunk?.levels) && chunk.levels[0]?.inline !== undefined);
  let cameraWorld, atlas, atlasKey, definitions = new Map(), nextOrder = 0, disposed = false;
  let uploads = { bytes: 0, cpuMs: 0, chunks: 0 }, loads = 0, evictions = 0;
  let payloadBytes = 0, decodeCpuMs = 0;
  const visibilityEnabled = visibilityRefinement && renderer.chunkVisibility === true;
  let observation, lastProbe, pendingProbe = false, manifestEpoch = 0, renderedFrames = 0;

  function updateManifest(next) {
    if (disposed) throw new Error('Gaussian stream is disposed');
    inspectGaussianChunkManifest(next);
    const { archive } = next;
    const archiveUrl = archive && new URL(archive.file, base);
    const styles = next.footprints ?? [];
    const key = JSON.stringify(styles);
    const slots = styles.map(Boolean);
    const slotMask = slots.join(',');
    const currentDefinitions = new Map();
    let orderCursor = nextOrder;
    const currentRows = next.chunks.map(chunk => {
      const previous = definitions.get(chunk.id);
      const order = previous?.order ?? orderCursor++;
      const profile = chunk.footprints ? chunk.footprintRevision ?? key : null;
      const mask = chunk.footprints ? slotMask : null;
      const previousLevels = previous && previous.profile === profile && previous.mask === mask ? previous.levels : null;
      const levels = [];
      for (const level of chunk.levels) {
        const { id, file, revision, splats, error, maxDistance } = level;
        if (splats > maxSplats) continue;
        const encoding = level.encoding ?? 'raw', size = level.payloadBytes ?? splats * gaussianRecordBytes;
        const packed = encoding === 'gpu1' && typeof renderer.uploadPackedChunk === 'function';
        const range = level.offset === undefined ? undefined : { url: archiveUrl, offset: level.offset, bytes: archive.bytes };
        const old = previousLevels?.[levels.length];
        const oldRange = old?.input.range;
        const sameRange = oldRange?.url.href === range?.url.href && oldRange?.offset === range?.offset &&
          oldRange?.bytes === range?.bytes;
        if (old && sameRange && old.input.inline === level.inline && old.id === id && old.file === file && old.sourceRevision === revision && old.splats === splats &&
            old.error === error && old.maxDistance === maxDistance && old.input.encoding === encoding && old.input.size === size) {
          levels.push(old);
        } else {
          const pointBytes = packed ? size : gaussianChunkBytes(splats);
          const boundsBytes = renderer.chunkBoundsBytes?.(splats,Boolean(chunk.footprints)) ?? 0;
          levels.push({ id, file, sourceRevision: revision, splats, error, maxDistance,
            revision: JSON.stringify([revision, file, size, profile]), bytes: pointBytes+boundsBytes,
            input: { url: new URL(file, base), order, slots: chunk.footprints ? slots : undefined, encoding, size, packed, range, inline: level.inline } });
        }
      }
      currentDefinitions.set(chunk.id, { order, profile, mask, levels });
      return { id: chunk.id, layer: chunk.layer, levels, bounds: {
        min: chunk.bounds.min.slice(), max: chunk.bounds.max.slice()
      }, subjects: chunk.subjects?.slice() };
    }).filter(row => row.levels.length);
    if (key !== atlasKey) {
      const currentAtlas = slots.some(Boolean) ? renderer.createFootprintAtlas(styles, footprintAPI) : undefined;
      atlas?.dispose();
      atlas = currentAtlas;
      atlasKey = key;
    }
    definitions = currentDefinitions;
    nextOrder = orderCursor;
    interest.replace(currentRows);
    cameraWorld = next.world;
    observation = lastProbe = undefined;
    manifestEpoch++;
  }

  function upload(input, data, splats, fetchedBytes, decodeTime) {
    const handle = input.packed
      ? renderer.uploadPackedChunk(data, { count:splats, order:input.order })
      : renderer.uploadChunk(data, { order: input.order, ...(input.slots && { footprints: true }) });
    uploads.bytes += handle.bytes;
    uploads.cpuMs += handle.cpuMs;
    uploads.chunks++;
    payloadBytes += fetchedBytes;
    decodeCpuMs += decodeTime;
    loads++;
    return handle;
  }

  function queueUpload(bytes, publish, signal) {
    if (uploadBytesPerFrame === undefined) return publish();
    return new Promise((resolve, reject) => {
      const abort = () => {
        waiting.delete(job);
        reject(signal.reason);
      };
      const job = { bytes, flush() {
        signal.removeEventListener('abort', abort);
        try { resolve(publish()); }
        catch (error) { reject(error); }
      } };
      signal.addEventListener('abort', abort, { once: true });
      waiting.add(job);
    });
  }

  function scheduleUploads() {
    if (!waiting.size || uploadScheduled) return;
    uploadScheduled = true;
    // Let the residency scheduler withdraw stale loads after this frame's
    // camera update before any queued upload writes to the GPU.
    queueMicrotask(() => {
      uploadScheduled = false;
      if (disposed) return;
      let used = 0;
      for (const job of waiting) {
        if (used && job.bytes > uploadBytesPerFrame - used) break;
        waiting.delete(job);
        job.flush();
        used += job.bytes;
      }
    });
  }

  const planner = createSceneStream({
    budgetBytes, maxSplats, projectedError, layers, guardPixels, startsPerFrame, concurrency,
    coarseFirst: (coarseFirst ?? inlinePreview) || visibilityEnabled, maxPortals: 0,
    maxCandidates: 65536,
    query: (_view, planes, guard) => interest.query(planes, guard),
    async load({ input, splats, revision, bytes }, { signal }) {
      const key = cache && JSON.stringify([input.url.href, revision, splats, input.encoding]);
      let data = cache?.read('gaussianChunk', key);
      let fetchedBytes = 0, decodeTime = 0;
      if (!data) {
        const payload = input.inline === undefined ? await readPayload(input, signal) : inlinePayload(input.inline);
        signal.throwIfAborted();
        const decodeStart = performance.now();
        data = input.packed ? payload : decodeGaussianChunkPayload(payload, splats, input.encoding);
        decodeTime = performance.now() - decodeStart;
        fetchedBytes = input.inline === undefined ? payload.byteLength : 0;
        if (input.slots) for (let i = 0; i < data.length; i += gaussianRecordFloats) {
          const slot = data[i + 11];
          if (slot !== 0 && (!input.slots[slot - 1] || !Number.isFinite(data[i + 12]) || data[i + 12] <= 0))
            throw new TypeError('Gaussian chunk references an invalid footprint profile');
        }
        cache?.write('gaussianChunk', key, data);
      }
      signal.throwIfAborted();
      return queueUpload(bytes, () => upload(input, data, splats, fetchedBytes, decodeTime), signal);
    },
    sizeOf: handle => handle.bytes,
    splatsOf: handle => handle.count,
    release(handle) {
      handle.dispose();
      evictions++;
    }
  });

  try {
    updateManifest(manifest);
  } catch (error) {
    planner.dispose();
    throw error;
  }

  function render(target, { selected, ...frame } = {}) {
    const viewTarget = frame.nativeColor ?? target;
    const { snapshot, camera } = captureStreamingCamera(cameraWorld, frame, viewTarget.width, viewTarget.height);
    renderedFrames++;
    const profile = visibilityEnabled ? JSON.stringify([frame.gaussianFilter ?? cameraWorld.look?.gaussianFilter,
      frame.splatOrder ?? cameraWorld.look?.splatOrder, Boolean(frame.nativeColor)]) : undefined;
    const sameView = observation && observation.profile === profile && nearbyCamera(observation.camera, camera);
    const visibleDetail = visibilityEnabled && !(sameView && observation.visible === null)
      ? (sameView && observation.visible) || noObservations : undefined;
    const scene = planner.advance({ place: 'cloud', camera, selected, visibleDetail });
    scheduleUploads();
    const entries = scene.views[0].entries;
    const handles = entries.map(row => row.value);
    const requestProbe = visibilityEnabled && !pendingProbe &&
      entries.some(row => definitions.get(row.chunk)?.levels.at(-1)?.id !== row.level) &&
      (!lastProbe || renderedFrames - lastProbe.frame >= visibilityInterval &&
        (lastProbe.profile !== profile || !nearbyCamera(lastProbe.camera, camera) ||
          handles.length !== lastProbe.handles.length || handles.some((handle, i) => handle !== lastProbe.handles[i])));
    const next = renderer.renderChunks(target, cameraWorld, handles,
      { ...frame, cameraSnapshot: snapshot, ...(atlas && { footprintAtlas: atlas }),
        ...(requestProbe && { visibilityFeedback: true }) }, uploads);
    if (requestProbe) {
      lastProbe = { camera, profile, handles, frame: renderedFrames };
      pendingProbe = true;
      const epoch = manifestEpoch;
      Promise.resolve(next).then(report => report.visibilityFeedback).catch(() => null).then(coverage => {
        pendingProbe = false;
        if (disposed || manifestEpoch !== epoch) return;
        const visible = coverage ? new Map() : null;
        if (visible) for (const row of entries) {
          const pixels = coverage.get(row.value.order);
          if (pixels) visible.set(row.chunk, pixels);
        }
        observation = { camera, profile, visible };
      });
    }
    uploads = { bytes: 0, cpuMs: 0, chunks: 0 };
    const failures = planner.failures();
    const stream = { ...planner.stats(), loads, evictions, ...scene.budget, failures, payloadBytes, decodeCpuMs,
      interestChanges: interest.changes(),
      ...(visibilityEnabled && { visibilityRefinement: { pending: pendingProbe, observed: sameView ? observation.visible?.size ?? null : null } }),
      ...(cache && { decodedCache: cache.stats() }),
      ...(uploadBytesPerFrame !== undefined && { uploadBytesPerFrame, queuedUploads: waiting.size }),
      ...(atlas && { footprintBytes: atlas.bytes }),
      pending: Math.max(0, scene.budget.admitted - scene.budget.ready - failures.length),
      chunks: entries.map(({ chunk, layer, level, fallback, errorPx }) => ({ chunk, layer, level, fallback, errorPx })) };
    payloadBytes = decodeCpuMs = 0;
    return frame.profile ? next.then(draw => ({ ...draw, stream })) : { ...next, stream };
  }
  return Object.freeze({ render, updateManifest, snapshot: planner.snapshot, stats: planner.stats, retry: planner.retry,
    ready: planner.ready,
    dispose() {
      if (disposed) return;
      disposed = true;
      planner.dispose();
      cache?.clear();
      atlas?.dispose();
    }
  });
}
