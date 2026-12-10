/* Bounded standalone signed-field rendering on the native art camera grid. */
(function (K) {
  const P = K.procedural, A = P.sceneGraph, V = K.V;
  const { integer, range, pixels, color, sdfExtent, sdfSampler } = P.sceneGraphSupport;
  const clamp = n => Math.max(0, Math.min(1, n));

  function shadeByte(level, pigment, shadeSteps) {
    const resolved = shadeSteps ? Math.round(clamp(level) * shadeSteps) / shadeSteps : clamp(level);
    return Math.round(255 * clamp(pigment * (.23 + resolved * 1.05)));
  }

  function rasterFrame({ w, h, rgb, alpha }) {
    const data = new Uint8Array(w * h * 4);
    for (let i = 0, j = 0; i < w * h; i++, j += 4) {
      data[j] = rgb[i * 3];
      data[j + 1] = rgb[i * 3 + 1];
      data[j + 2] = rgb[i * 3 + 2];
      data[j + 3] = alpha?.[i] ?? 255;
    }
    return { width: w, height: h, channels: 4, data };
  }

  function sdfRender(source, { width = 128, height = 128, time = 0, camera, lights = [], bounds,
    color: tint = '#b88964', background = '#171e31', transparent = false, steps = 104, epsilon,
    stepScale = .76, shades = 8, shadows = true, raySolver = 'march' } = {}) {
    const size = pixels(width, height, 524288), domain = sdfExtent(source, bounds);
    const radius = V.dist(domain.min, domain.max) / 2;
    epsilon ??= Math.min(.0012, radius / Math.max(width, height) * .28);
    if (!integer(steps, 4, 256) || !range(epsilon, 1e-9, radius * .25) || !range(stepScale, .001, 1) ||
        !integer(shades, 0, 256) || typeof transparent !== 'boolean' || typeof shadows !== 'boolean' ||
        !['march', 'intervals'].includes(raySolver) || size * steps > 36e6) throw new RangeError('Signed-field render exceeds its settings or work budget');
    const sample = sdfSampler(source, time), target = V.lerp(domain.min, domain.max, .5);
    const perspective = A.camera({ target, dist: Math.max(.6, radius * 3.7), yaw: .42, pitch: .25, ...camera });
    const view = CameraLens.frame({ cam: perspective, radius }, { t: time }, width, height);
    const focal = height / (2 * view.tangent * (view.ortho ? view.dist : 1));
    const rays = CameraLens.rays(view.view, view.pose.eye, width, height, focal, view.ortho);
    const illumination = A.lightOptions(lights);
    const sun = illumination.liveSun ?? A.light('sun').settings;
    const locals = AreaLights.prepare(illumination.areaLights, { time });
    const shadeSteps = Math.max(0, shades - 1);
    const ambientShade = Math.round(clamp(sun.ambient) * shadeSteps);
    const saturated = shadeSteps ? ambientShade === shadeSteps : sun.ambient >= 1;
    const shadowCaster = shadows && !saturated;
    const sunCastsShadow = shadowCaster && sun.shadows && sun.intensity > 0;
    // With no other lights, both sun outcomes stay in the ambient bin
    // until the full sunlight reaches its upper rounding boundary.
    const sunShadowThreshold = locals.length === 0 && shadeSteps ? ambientShade + .5 : 0;
    // Broad bins can hide the whole range of several coloured lights.
    const boundLocals = shadowCaster && shadeSteps >= 1 && shadeSteps <= 3 && locals.some(light => light.shadows);
    const pending = boundLocals ? new Float64Array((locals.length + 1) * 8) : null;
    const white = [1, 1, 1];
    if (size * steps * (2 + locals.length) > 84e6) throw new RangeError('Signed-field lights exceed the ray work budget');
    const tags = A.sdfTags(source, time);
    const { objects, materials, objectIndex, materialIndex } = A.sdfTagCatalog([source], 'signed-field');
    const base = color(tint), backdrop = color(background).map(n => Math.round(n * 255));
    const rgb = new Uint8Array(size * 3), alpha = transparent ? new Uint8Array(size) : undefined;
    const coverage = new Float32Array(size), depth = new Float32Array(size).fill(Infinity);
    const normal = new Float32Array(size * 3), position = new Float32Array(size * 3);
    const objectId = new Uint32Array(size), materialId = new Uint32Array(size);

    const sampled = P.geometry.sampledSDFTrace?.(source);
    const tiles = bounds === undefined && size >= 1024 ? sampled?.tileRanges(view,focal,width,height) : undefined;
    const intervalPlan = raySolver === 'intervals' ? P.geometry.csgIntervalTrace(source) : null;
    // A ray can visit two endpoints per leaf. Bound that extra traversal
    // separately from the legacy distance-query budget.
    const intervals = intervalPlan && size * (2 + locals.length) * 2 * intervalPlan.leaves ** 2 <= 84e6
      ? intervalPlan : null;
    const sunHint = sampled && sunCastsShadow && { cell: -1 };
    const localHints = sampled && shadowCaster && !boundLocals && locals.map(light => light.shadows && { cell: -1 });
    let queries = 0, hits = 0, sampledRays = 0, intervalRays = 0;
    function trace(origin, direction, start, end, anyHit, hint) {
      if (sampled && bounds === undefined) {
        sampledRays++;
        return sampled.trace(origin,direction,start,end,anyHit,hint);
      }
      const span = [start, end];
      for (let axis = 0; axis < 3; axis++) if (!SceneOptics.slab(span, origin[axis], direction[axis],
        domain.min[axis] - epsilon, domain.max[axis] + epsilon)) return Infinity;
      if (sampled) {
        sampledRays++;
        return sampled.trace(origin,direction,span[0],span[1],anyHit,hint);
      }
      if (intervals) {
        intervalRays++;
        return intervals.firstHit(origin, direction, span[0], span[1]);
      }
      let distance = span[0];
      for (let step = 0; step < steps && distance <= span[1]; step++) {
        const sd = sample(origin[0] + distance * direction[0], origin[1] + distance * direction[1], origin[2] + distance * direction[2]);
        queries++;
        if (Math.abs(sd) <= epsilon) return distance;
        distance += Math.max(epsilon * .3, Math.abs(sd) * stepScale);
      }
      return Infinity;
    }

    function recordLight(at, heading, reach, cast, gain, rgb) {
      pending[at] = heading[0];
      pending[at + 1] = heading[1];
      pending[at + 2] = heading[2];
      pending[at + 3] = reach;
      pending[at + 4] = Number(cast);
      for (let i = 0; i < 3; i++) pending[at + 5 + i] = gain * rgb[i];
      return at + 8;
    }

    function resolveLights(end, origin, ink, lit) {
      const low = lit.slice(), high = lit.slice();
      for (let at = 0; at < end; at += 8) for (let i = 0; i < 3; i++) {
        const value = pending[at + 5 + i];
        if (!pending[at + 4]) low[i] += value;
        high[i] += value;
      }
      // Visibility only adds nonnegative light. Each bound adds it in the
      // same order as the renderer, including near shade transitions.
      if (low.every((level, i) =>
        shadeByte(level, ink[i], shadeSteps) === shadeByte(high[i], ink[i], shadeSteps))) return low;
      for (let at = 0; at < end; at += 8) {
        if (pending[at + 4] && trace(origin, [pending[at], pending[at + 1], pending[at + 2]], 0, pending[at + 3], true) < Infinity)
          continue;
        for (let i = 0; i < 3; i++) lit[i] += pending[at + 5 + i];
      }
      return lit;
    }

    for (let y = 0, p = 0; y < height; y++) for (let x = 0; x < width; x++, p++) {
      const tile = tiles ? (x>>3)+(y>>3)*tiles.cols : -1;
      if (tiles && !Number.isFinite(tiles.near[tile])) {
        if (!transparent) rgb.set(backdrop, p * 3);
        continue;
      }
      const { origin, direction, axial } = rays(x + .5, height - y - .5);
      const near = tiles ? Math.max(view.clipNear,tiles.near[tile]) : view.clipNear;
      const far = tiles ? Math.min(view.clipFar,tiles.far[tile]) : view.clipFar;
      const at = near <= far ? trace(origin, direction, near / axial, far / axial) : Infinity;
      if (!Number.isFinite(at)) {
        if (!transparent) rgb.set(backdrop, p * 3);
        continue;
      }
      const point = V.mad(origin, direction, at), [u, v, w] = point;
      const n = V.norm(sampled ? sampled.differences(u,v,w,epsilon) : [sample(u + epsilon, v, w) - sample(u - epsilon, v, w),
        sample(u, v + epsilon, w) - sample(u, v - epsilon, w), sample(u, v, w + epsilon) - sample(u, v, w - epsilon)],
      V.mul(direction, -1));
      const originBias = V.mad(point, n, epsilon * 5), sunDot = Math.max(0, V.dot(n, sun.direction));
      const direct = sun.intensity * sunDot, bright = sun.ambient + direct;
      let pendingEnd = 0, level = sun.ambient;
      if (boundLocals) {
        if (direct > 0) pendingEnd = recordLight(0, sun.direction, radius * 2.5, sunCastsShadow, direct, white);
      } else if (sunDot > 0 && (!sunCastsShadow || bright * shadeSteps >= sunShadowThreshold &&
          trace(originBias, sun.direction, 0, radius * 2.5, true, sunHint) === Infinity)) level = bright;
      let lit = [level, level, level];
      for (let index=0; index<locals.length; index++) {
        const light = locals[index];
        const delta = V.sub(light.at, point), range = V.len(delta);
        if (range < 1e-7 || range >= light.radius) continue;
        const heading = V.mul(delta, 1 / range);
        let facing = V.dot(n, heading);
        if (light.shape !== 'line') {
          const incidence = -V.dot(light.normal, heading);
          facing *= Math.max(0, light.twoSided ? Math.abs(incidence) : incidence);
        }
        const reach = range - epsilon * 2;
        if (facing <= 0 || !boundLocals && shadowCaster && light.shadows &&
            trace(originBias, heading, 0, reach, true, localHints?.[index]) < Infinity) continue;
        const gain = facing * (1 - range / light.radius) ** 2 * light.intensity;
        if (boundLocals) {
          if (gain > 0) pendingEnd = recordLight(pendingEnd, heading, reach, light.shadows, gain, light.rgb);
        } else for (let i = 0; i < 3; i++) lit[i] += gain * light.rgb[i];
      }
      const surface = tags?.(u, v, w), ink = surface?.color ?? base;
      if (pendingEnd) lit = resolveLights(pendingEnd, originBias, ink, lit);
      for (let i = 0; i < 3; i++) rgb[p * 3 + i] = shadeByte(lit[i], ink[i], shadeSteps);
      hits++;
      if (alpha) alpha[p] = 255;
      coverage[p] = 1;
      depth[p] = at * axial;
      position.set(point, p * 3);
      normal.set(n, p * 3);
      objectId[p] = objectIndex.get(surface?.objectId || 'signed-field');
      materialId[p] = materialIndex.get(surface?.materialId || 'signed-field');
    }
    const frame = { w: width, h: height, rgb, ...(alpha && { alpha }), passes: {
      w: width, h: height, coverage, depth, normal, position, objectPosition: position, objectId, materialId, objects, materials
    } };
    return { value: rasterFrame(frame), frame, report: { width, height, hits, queries, ...(sampled && { sampledRays }), ...(intervals && { intervalRays }),
      projection: view.ortho ? 'orthographic' : 'perspective', camera: P.conversions.fromCameraFrame(view, width, height) } };
  }

  Object.assign(A, { renderSDF: sdfRender, rasterFrame });
})(KIT);
