/* Compile conservative shortlists for the weighted RGB palette search. */
const PixelPaletteLookup = (() => {
  // Red varies fastest, then green and blue. The second half excludes background.
  const side = 32, cells = side ** 3, width = 256, height = 256, limit = 4;
  const minColors = 16;
  const weights = [.30, .55, .15].map(Math.fround);
  // Cover f32 rounding in the shader's subtraction, products and dot product.
  // Close decisions keep both candidates for the original distance comparison.
  const margin = 2e-6;
  const cache = new Map();

  function compile(colors, count = colors.length) {
    const palette = Array.from({ length: count }, (_, i) => colors[i] & 0xffffff);
    const key = palette.join(',');
    if (cache.has(key)) {
      const previous = cache.get(key);
      cache.delete(key);
      cache.set(key, previous);
      return previous;
    }
    const rgb = palette.map(color => [16, 8, 0].map(shift => Math.fround((color >>> shift & 255) / 255)));
    const comparisons = rgb.map(a => rgb.map(b => {
      // Squared-distance differences are affine. Their minimum over a cube
      // occurs at the corner selected independently by each slope's sign.
      const slope = a.map((v, i) => 2 * weights[i] * (b[i] - v) / side);
      const base = a.reduce((sum, v, i) => sum + weights[i] * (v * v - b[i] * b[i]), 0);
      return [...slope, base, slope.reduce((sum, v) => sum + Math.min(0, v), 0)];
    }));
    // A sentinel in the first channel requests the full search. In later
    // channels it terminates a shortlist kept in the original palette order.
    const texels = new Uint8Array(width * height * limit).fill(255);

    function mode(first, offset) {
      const seen = new Set(), initial = [];
      for (let i = first; i < count; i++) if (!seen.has(palette[i])) {
        seen.add(palette[i]);
        initial.push(i);
      }

      function visit(parent, x, y, z, size) {
        const ids = [];
        candidates: for (const id of parent) {
          const distances = comparisons[id];
          for (const other of parent) {
            const d = distances[other];
            if (d[0] * x + d[1] * y + d[2] * z + d[3] + d[4] * size > margin)
              continue candidates;
          }
          ids.push(id);
        }
        if (size === 1 || ids.length === 1) {
          if (ids.length > limit) return;
          for (let dz = 0; dz < size; dz++) for (let dy = 0; dy < size; dy++)
            for (let dx = 0; dx < size; dx++)
              texels.set(ids, (offset + x + dx + side * (y + dy + side * (z + dz))) * limit);
          return;
        }
        const half = size / 2;
        for (const dz of [0, half]) for (const dy of [0, half]) for (const dx of [0, half])
          visit(ids, x + dx, y + dy, z + dz, half);
      }
      if (initial.length) visit(initial, 0, 0, 0, side);
    }

    mode(0, 0);
    mode(count > 1 ? 1 : 0, cells);
    const result = Object.freeze({ width, height, texels });
    cache.set(key, result);
    if (cache.size > 8) cache.delete(cache.keys().next().value);
    return result;
  }

  function webgl(gl, texture, unit) {
    const sentinel = new Uint8Array(4).fill(255);
    let uploaded;
    function bind(table) {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      if (!uploaded || table && uploaded !== table) {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8UI, table?.width ?? 1, table?.height ?? 1,
          0, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, table?.texels ?? sentinel);
        uploaded = table ?? sentinel;
      }
      gl.activeTexture(gl.TEXTURE0);
    }
    return bind;
  }

  return Object.freeze({ compile, minColors, width, height, webgl });
})();
if (typeof module !== 'undefined') module.exports = PixelPaletteLookup; else globalThis[Symbol.for('ink-studio.pixel-palette-lookup')] = PixelPaletteLookup;
