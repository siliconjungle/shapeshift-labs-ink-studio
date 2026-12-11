/* Light-space optical depth for bounded participating media. */
const VolumeOpacityMap = (() => {
  const volumeField = typeof VolumeField === 'undefined' ? require('./volume-field.js') : VolumeField;
  const maxHarmonics = 12;
  const phases = 4096;
  let sine;
  const mix = (a, b, t) => a + (b - a) * t;
  const cross = ([a, b, c], [x, y, z]) => [b * z - c * y, c * x - a * z, a * y - b * x];
  const unit = value => {
    const length = Math.hypot(...value);
    return value.map(n => n / length);
  };

  function prepare(settings, light, outerAngle, time) {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings))
      throw new TypeError('A spotlight medium shadow needs settings');
    const { field, density = 1, resolution = 40, samples = 64, harmonics = 8 } = settings;
    const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
    if (typeof field?.sample !== 'function' || !Number.isFinite(density) || density < 0 ||
        !integer(resolution, 4, 96) || !integer(samples, 8, 128) ||
        !integer(harmonics, 1, Math.min(maxHarmonics, samples - 1)) || outerAngle > 89.9)
      throw new RangeError('Invalid spotlight medium shadow field, cone, or map settings');
    const bounds = volumeField.bounds(field.bounds);
    if (!density || !light.castsShadow || !(light.intensity || light.surfaceIntensity)) return undefined;
    let sample;
    return (x, y, z) => {
      sample ??= build(field, bounds, light, outerAngle, time, density, resolution, samples, harmonics);
      return sample(x, y, z);
    };
  }

  function build(field, { min, max }, { at, direction: forward, radius }, outerAngle, time, density,
    resolution, samples, harmonics) {
    const [ox, oy, oz] = at;
    const right = unit(cross(Math.abs(forward[1]) < .98 ? [0, 1, 0] : [0, 0, 1], forward));
    const up = cross(forward, right);
    const tangent = Math.tan(outerAngle * Math.PI / 180);
    const size = resolution + 1;
    const near = new Float32Array(size * size);
    const inverseDepth = new Float32Array(size * size);
    const thickness = new Float32Array(size * size);
    const coefficients = new Float32Array(size * size * harmonics);
    const weights = new Float64Array(samples * harmonics);
    // Expand on an even extension of each ray interval. The cosine basis avoids
    // joining opposite ends of a smoke profile when their densities differ.
    for (let i = 0; i < samples; i++) for (let k = 0; k < harmonics; k++) {
      const frequency = (k + 1) * Math.PI;
      weights[i * harmonics + k] = 2 * Math.cos(frequency * (i + .5) / samples) / frequency;
    }
    if (!sine) {
      sine = new Float32Array((phases + 1) * maxHarmonics);
      for (let i = 0; i <= phases; i++)
        for (let k = 0; k < maxHarmonics; k++)
          sine[i * maxHarmonics + k] = Math.sin((k + 1) * Math.PI * i / phases);
    }

    for (let row = 0; row < size; row++) for (let col = 0; col < size; col++) {
      const index = row * size + col;
      const u = (2 * col / resolution - 1) * tangent;
      const v = (2 * row / resolution - 1) * tangent;
      const ray = unit(forward.map((f, i) => f + u * right[i] + v * up[i]));
      let entry = 0;
      let exit = radius;
      for (let axis = 0; axis < 3; axis++) {
        if (Math.abs(ray[axis]) < 1e-12) {
          if (at[axis] < min[axis] || at[axis] > max[axis]) exit = 0;
        } else {
          const a = (min[axis] - at[axis]) / ray[axis];
          const b = (max[axis] - at[axis]) / ray[axis];
          entry = Math.max(entry, Math.min(a, b));
          exit = Math.min(exit, Math.max(a, b));
        }
      }
      if (exit - entry <= 1e-9) continue;
      const step = (exit - entry) / samples;
      near[index] = entry;
      inverseDepth[index] = 1 / (exit - entry);
      const [dx, dy, dz] = ray;
      const offset = index * harmonics;
      let total = 0;
      for (let i = 0; i < samples; i++) {
        const distance = entry + (i + .5) * step;
        const amount = field.sample(ox + dx * distance, oy + dy * distance, oz + dz * distance, time) * density * step;
        if (!(amount >= 0 && Number.isFinite(Math.fround(amount))))
          throw new RangeError('Spotlight medium shadow density must be finite and nonnegative');
        total += amount;
        for (let k = 0; k < harmonics; k++) coefficients[offset + k] += weights[i * harmonics + k] * amount;
      }
      if (!Number.isFinite(Math.fround(total))) throw new RangeError('Spotlight medium shadow optical depth overflow');
      thickness[index] = total;
    }

    function depthAt(index, distance) {
      const total = thickness[index];
      if (!total) return 0;
      const depth = (distance - near[index]) * inverseDepth[index];
      if (depth <= 0) return 0;
      if (depth >= 1) return total;
      const offset = index * harmonics;
      const phase = depth * phases;
      const bin = Math.floor(phase);
      const tap = bin * maxHarmonics;
      const frac = phase - bin;
      let depthSum = total * depth;
      for (let k = 0; k < harmonics; k++)
        depthSum += coefficients[offset + k] * mix(sine[tap + k], sine[tap + maxHarmonics + k], frac);
      return Math.max(0, Math.min(total, depthSum));
    }

    return (x, y, z) => {
      const dx = x - ox, dy = y - oy, dz = z - oz;
      const forwardDepth = dx * forward[0] + dy * forward[1] + dz * forward[2];
      if (forwardDepth <= 0) return 1;
      const scale = 1 / (forwardDepth * tangent);
      const u = (scale * (dx * right[0] + dy * right[1] + dz * right[2]) + 1) * resolution / 2;
      const v = (scale * (dx * up[0] + dy * up[1] + dz * up[2]) + 1) * resolution / 2;
      if (u < 0 || u > resolution || v < 0 || v > resolution) return 1;
      const col = Math.min(resolution - 1, Math.floor(u));
      const row = Math.min(resolution - 1, Math.floor(v));
      const index = row * size + col;
      const distance = Math.hypot(dx, dy, dz);
      // Nearby rays can have different entry and exit depths. Reconstruct first,
      // then interpolate optical depth at the receiver's world-space distance.
      const a = mix(depthAt(index, distance), depthAt(index + 1, distance), u - col);
      const b = mix(depthAt(index + size, distance), depthAt(index + size + 1, distance), u - col);
      return Math.exp(-mix(a, b, v - row));
    };
  }

  return Object.freeze({ prepare });
})();
if (typeof module !== 'undefined') module.exports = VolumeOpacityMap;
