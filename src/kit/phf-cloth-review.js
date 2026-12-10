/* Authored cloth regions, bounded fixed-step review, and portable pose bakes. */
(function (K) {
  const format = 'ink-cloth-bake-v1', compactFormat = 'ink-cloth-delta-v1';
  const clipFrames = new WeakMap(), keyInterval = 30;
  const roles = Object.freeze(['pin', 'free', 'protected']);
  const budget = 8_000_000;
  const finite = values => {
    if (!Array.isArray(values) && !ArrayBuffer.isView(values)) return false;
    for (let i = 0; i < values.length; i++) {
      if (!Number.isFinite(values[i]) || !Number.isFinite(Math.fround(values[i]))) return false;
    }
    return Number.isSafeInteger(values.length);
  };
  const integer = (value, lo, hi) => Number.isInteger(value) && value >= lo && value <= hi;
  const point = (points, i) => [points[i * 3], points[i * 3 + 1], points[i * 3 + 2]];

  function mask(input, count) {
    if (!Array.isArray(input) || input.length !== count || Array.from(input).some(role => !roles.includes(role)))
      throw new TypeError('Cloth needs a pin, free, or protected region at every grid point');
    return Object.freeze(input.slice());
  }

  function sample(frames, fps, time) {
    if (!Number.isFinite(time)) throw new TypeError('Cloth sample time must be finite');
    const frame = K.clamp(time * fps, 0, frames.length - 1);
    const i = Math.floor(frame), f = frame - i;
    const result = Float32Array.from(frames[i]);
    if (f > 1e-9) for (let j = 0; j < result.length; j++) result[j] = K.mix(result[j], frames[i + 1][j], f);
    return result;
  }

  function checkHeader({ nu, nv, fps, regions, sourceTime = 0 }, frameCount) {
    if (!integer(nu, 2, 96) || !integer(nv, 2, 96) || !integer(fps, 30, 120) ||
        !integer(frameCount, 1, budget) || frameCount * nu * nv * 3 > budget ||
        !Number.isFinite(sourceTime) || sourceTime < 0)
      throw new TypeError('Invalid cloth bake or sample budget');
    return { nu, nv, fps, sourceTime, regions: mask(regions, nu * nv) };
  }

  function makeClip(header, poses) {
    const take = Object.freeze({ ...header, duration: (poses.length - 1) / header.fps,
      sample: time => sample(poses, header.fps, time),
      toJSON: () => ({ format, ...header, regions: header.regions.slice(), frames: poses.map(pose => Array.from(pose)) })
    });
    clipFrames.set(take, poses);
    return take;
  }

  function clip(payload) {
    if (payload?.format !== format || !Array.isArray(payload.frames))
      throw new TypeError('Invalid cloth bake or sample budget');
    const header = checkHeader(payload, payload.frames.length), length = header.nu * header.nv * 3;
    const poses = Array.from(payload.frames, frame => {
      if (frame?.length !== length || !finite(frame)) throw new TypeError('Invalid cloth bake frame');
      return Float32Array.from(frame);
    });
    return makeClip(header, poses);
  }

  function base64(bytes) {
    if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
    const pieces = [];
    for (let at = 0; at < bytes.length; at += 16384)
      pieces.push(String.fromCharCode(...bytes.subarray(at, at + 16384)));
    return btoa(pieces.join(''));
  }

  async function inflate(data, size) {
    const packed = typeof Buffer !== 'undefined' ? Buffer.from(data, 'base64') : Uint8Array.from(atob(data), c => c.charCodeAt(0));
    const reader = new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
    const output = new Uint8Array(size);
    let offset = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value.length > size - offset) throw new RangeError('Cloth clip exceeds its declared size');
        output.set(value, offset);
        offset += value.length;
      }
    } finally {
      await reader.cancel();
    }
    if (offset !== size) throw new RangeError('Cloth clip has the wrong decoded size');
    return output;
  }

  // Lane zero is stationary. Two-byte lanes hold signed offsets from the first pose.
  // Four-byte lanes preserve moving pins, protected points, and out-of-range samples exactly.
  function lanesFor(poses, regions, step) {
    const rest = poses[0], lanes = new Uint8Array(rest.length);
    for (let i = 0; i < rest.length; i++) {
      const free = regions[Math.floor(i / 3)] === 'free';
      for (let frame = 1; frame < poses.length; frame++) {
        const value = poses[frame][i];
        if (Object.is(value, rest[i])) continue;
        const q = Math.round((value - rest[i]) / step);
        if (!free || !integer(q, -32768, 32767) || Math.abs(Math.fround(rest[i] + q * step) - value) > step / 2) {
          lanes[i] = 4;
          break;
        }
        lanes[i] = 2;
      }
    }
    return lanes;
  }

  function visitBlocks(lanes, frameCount, visit) {
    const animated = [];
    for (let i = 0; i < lanes.length; i++) if (lanes[i]) animated.push(i);
    const stride = lanes.reduce((a, b) => a + b, 0);
    let block = lanes.length * 5;
    for (let key = 1; key < frameCount; key += keyInterval) {
      const count = Math.min(frameCount - key, keyInterval);
      for (let f = 0; f < count; f++) {
        let lane = block + f;
        for (const i of animated) {
          visit(key + f, i, lanes[i], lane, count, f === 0);
          lane += count * lanes[i];
        }
      }
      block += count * stride;
    }
  }

  async function pack(input, { step = 0.001 } = {}) {
    if (!Number.isFinite(step) || step <= 0) throw new TypeError('Cloth quantization step must be positive and finite');
    const take = clipFrames.has(input) ? input : clip(input), poses = clipFrames.get(take);
    const { nu, nv, fps, regions, sourceTime } = take, rest = poses[0];
    const lanes = lanesFor(poses, regions, step), stride = lanes.reduce((a, b) => a + b, 0);
    const bytes = new Uint8Array(lanes.length * 5 + stride * (poses.length - 1));
    bytes.set(lanes);
    const view = new DataView(bytes.buffer), previous = new Int32Array(lanes.length);
    const words = poses.map(pose => new Uint32Array(pose.buffer, pose.byteOffset, pose.length));
    for (let i = 0; i < lanes.length; i++) view.setUint32(lanes.length + i * 4, words[0][i], true);
    visitBlocks(lanes, poses.length, (frame, i, width, at, pitch, key) => {
      const value = width === 2 ? Math.round((poses[frame][i] - rest[i]) / step) : words[frame][i];
      const prior = key ? 0 : previous[i];
      const residual = width === 2 ? value - prior : value ^ prior;
      for (let b = 0; b < width; b++) bytes[at + b * pitch] = residual >>> (8 * b);
      previous[i] = value;
    });
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
    const data = base64(new Uint8Array(await new Response(stream).arrayBuffer()));
    return { format: compactFormat, nu, nv, fps, regions: regions.slice(), sourceTime,
      frameCount: poses.length, step, byteLength: bytes.length, data };
  }

  async function open(payload) {
    if (payload?.format !== compactFormat) return clip(payload);
    const { frameCount, step, byteLength, data } = payload, header = checkHeader(payload, frameCount);
    const length = header.nu * header.nv * 3, prefix = length * 5;
    if (!Number.isFinite(step) || step <= 0 || !integer(byteLength, prefix, prefix + (frameCount - 1) * length * 4) ||
        typeof data !== 'string' || !data.length || data.length % 4 ||
        data.length > Math.ceil((byteLength * 1.01 + 64) / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
      throw new TypeError('Invalid compressed cloth clip');
    const bytes = await inflate(data, byteLength), lanes = bytes.subarray(0, length);
    if (lanes.some((width, i) => width !== 0 && width !== 4 &&
          (width !== 2 || header.regions[Math.floor(i / 3)] !== 'free')) ||
        prefix + lanes.reduce((a, b) => a + b, 0) * (frameCount - 1) !== byteLength)
      throw new TypeError('Invalid cloth clip lanes');
    const view = new DataView(bytes.buffer), rest = new Float32Array(length), previous = new Int32Array(length);
    for (let i = 0; i < length; i++) rest[i] = view.getFloat32(length + i * 4, true);
    const poses = Array.from({ length: frameCount }, (_, frame) => frame === 0 ? rest : rest.slice());
    const words = poses.map(pose => new Uint32Array(pose.buffer, pose.byteOffset, pose.length));
    visitBlocks(lanes, frameCount, (frame, i, width, at, pitch, key) => {
      let residual = 0;
      for (let b = 0; b < width; b++) residual |= bytes[at + b * pitch] << (8 * b);
      const prior = key ? 0 : previous[i];
      if (width === 2) {
        const value = (residual + prior) << 16 >> 16;
        poses[frame][i] = rest[i] + value * step;
        previous[i] = value;
      } else {
        words[frame][i] = residual ^ prior;
        previous[i] = words[frame][i];
      }
    });
    if (!poses.every(finite)) throw new TypeError('Non-finite decoded cloth pose');
    return makeClip(header, poses);
  }

  function create(panel, { regions, fps = 60, maxSeconds = 8, minimum = 0.6, quietFor = 0.45, speed = 0.04 } = {}) {
    const { nu, nv } = panel ?? {}, points = nu * nv;
    const limit = Math.floor(maxSeconds * fps);
    if (!integer(nu, 2, 96) || !integer(nv, 2, 96) || typeof panel.makeProxy !== 'function' ||
        !integer(fps, 30, 120) || !Number.isFinite(maxSeconds) || maxSeconds < 1 || maxSeconds > 30 ||
        !Number.isFinite(minimum) || minimum < 0 || !Number.isFinite(quietFor) || quietFor <= 0 ||
        minimum + quietFor > maxSeconds || !Number.isFinite(speed) || speed <= 0 ||
        (limit + 1) * points * 3 > budget)
      throw new TypeError('Cloth review needs a panel and a bounded settle policy');
    let rolesByPoint = mask(regions ?? Array.from({ length: points }, (_, i) => i < nu ? 'pin' : 'free'), points);
    let run;
    function state() {
      return Object.freeze({ phase: run?.phase ?? 'idle', time: (run?.tick ?? 0) / fps,
        quiet: (run?.quiet ?? 0) / fps, maxSpeed: run?.maxSpeed ?? 0, frames: run?.frames.length ?? 0 });
    }
    function setRegions(input) {
      const next = mask(input, points);
      if (next.every((role, i) => role === rolesByPoint[i])) return rolesByPoint;
      rolesByPoint = next;
      run = undefined;
      return rolesByPoint;
    }
    function start(positions, { sourceTime = 0, pinAt, wind, sdf, spheres, gravity, damp, substeps } = {}) {
      if (positions?.length !== points * 3 || !finite(positions) || !Number.isFinite(sourceTime) || sourceTime < 0 ||
          [pinAt, wind, sdf].some(fn => fn !== undefined && typeof fn !== 'function') ||
          (gravity !== undefined && (gravity.length !== 3 || !finite(gravity))) ||
          (damp !== undefined && (!Number.isFinite(damp) || damp < 0)) ||
          (substeps !== undefined && !integer(substeps, 1, 32)) ||
          (spheres !== undefined && (!Array.isArray(spheres) || Array.from(spheres).some(sphere =>
            sphere?.c?.length !== 3 || !finite(sphere.c) || !Number.isFinite(sphere.r) || sphere.r < 0))))
        throw new TypeError('Cloth preview needs a finite current pose and valid solver inputs');
      const before = Float32Array.from(positions), roles = rolesByPoint;
      const sim = panel.makeProxy({
        pins: (i, j) => roles[j * nu + i] !== 'free',
        pinAt(i, j, rest, time) {
          const index = j * nu + i, captured = point(before, index);
          if (roles[index] !== 'pin' || !pinAt) return captured;
          const at = pinAt(index, captured, time);
          if (at?.length !== 3 || !finite(at)) throw new TypeError('Cloth pin target must be finite XYZ');
          return at;
        },
        ...(wind && { wind }), ...(sdf && { sdf }),
        ...(spheres && { spheres: spheres.map(sphere => ({ c: Array.from(sphere.c), r: sphere.r })) }),
        ...(gravity && { gravity: Array.from(gravity) }),
        ...(damp !== undefined && { damp }), ...(substeps !== undefined && { substeps })
      });
      sim.resetPose(before);
      run = { before, sourceTime, sim, tick: 0, quiet: 0, maxSpeed: 0, frames: [before], phase: 'running' };
      return state();
    }
    function advance(time) {
      if (!Number.isFinite(time) || time < 0 || !run) throw new TypeError('Start a preview before advancing its time');
      const end = Math.floor(Math.min(time, maxSeconds) * fps + 1e-8);
      while (run.phase === 'running' && run.tick < Math.min(end, limit)) {
        const tick = run.tick + 1, elapsed = tick / fps;
        const previous = run.frames.at(-1);
        let current;
        try {
          run.sim.step(1 / fps, elapsed);
          current = run.sim.X.slice(0, points * 3);
          if (!finite(current)) throw new Error('Cloth simulation produced a non-finite pose');
        } catch (error) {
          run.phase = 'failed';
          throw error;
        }
        let maximum = 0;
        for (let i = 0; i < current.length; i += 3)
          maximum = Math.max(maximum, Math.hypot(current[i] - previous[i],
            current[i + 1] - previous[i + 1], current[i + 2] - previous[i + 2]) * fps);
        run.tick = tick;
        run.maxSpeed = maximum;
        run.frames.push(current);
        run.quiet = elapsed >= minimum && maximum <= speed ? run.quiet + 1 : 0;
        if (run.quiet >= Math.ceil(quietFor * fps)) run.phase = 'settled';
        else if (tick === limit) run.phase = 'unsettled';
      }
      return state();
    }
    function at(time, { before = false } = {}) {
      if (!run || !Number.isFinite(time)) throw new TypeError('Start a cloth preview before sampling it');
      return before ? Float32Array.from(run.before) : sample(run.frames, fps, time);
    }
    function bake() {
      if (run?.phase === 'baked') return run.bake;
      if (run?.phase !== 'settled') throw new Error('Cloth must settle before it can be baked');
      const take = clip({ format, nu, nv, fps, regions: rolesByPoint, sourceTime: run.sourceTime, frames: run.frames });
      run.bake = take;
      run.phase = 'baked';
      return take;
    }
    return Object.freeze({ nu, nv, fps, state, regions: () => rolesByPoint, setRegions, start, advance, sample: at, bake,
      discard() { run = undefined; return state(); }
    });
  }

  K.cloth.review = Object.freeze({ create, clip, pack, open, roles });
})(KIT);
