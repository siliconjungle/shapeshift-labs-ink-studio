/* Analytic ray intervals for the zero surfaces of native hard CSG fields. */
(function (K) {
  const P = K.procedural, T = P.transforms, M = K.M;
  const plans = new WeakMap();
  const roundoff = 32 * Number.EPSILON;
  const maxLeaves = 64;

  function slabs(ox, oy, oz, dx, dy, dz, hx, hy, hz, out) {
    out.near = -Infinity;
    out.far = Infinity;
    out.flat = false;
    if (dx === 0) {
      if (Math.abs(ox) > hx) return false;
      out.flat = Math.abs(ox) === hx;
    } else {
      const a = (-hx - ox) / dx, b = (hx - ox) / dx;
      out.near = Math.min(a, b);
      out.far = Math.max(a, b);
    }
    if (dy === 0) {
      if (Math.abs(oy) > hy) return false;
      out.flat ||= Math.abs(oy) === hy;
    } else {
      const a = (-hy - oy) / dy, b = (hy - oy) / dy;
      out.near = Math.max(out.near, Math.min(a, b));
      out.far = Math.min(out.far, Math.max(a, b));
    }
    if (dz === 0) {
      if (Math.abs(oz) > hz) return false;
      out.flat ||= Math.abs(oz) === hz;
    } else {
      const a = (-hz - oz) / dz, b = (hz - oz) / dz;
      out.near = Math.max(out.near, Math.min(a, b));
      out.far = Math.min(out.far, Math.max(a, b));
    }
    return out.near <= out.far;
  }

  // Intersect a line with a sphere, or an infinite cylinder by dropping Y.
  // Use the closest point to avoid subtracting two large squared distances.
  function radial(ox, oy, oz, dx, dy, dz, radius, out) {
    const speed = dx * dx + dy * dy + dz * dz, rr = radius * radius;
    const mid = speed === 0 ? 0 : -(ox * dx + oy * dy + oz * dz) / speed;
    const x = ox + mid * dx, y = oy + mid * dy, z = oz + mid * dz;
    const gap = rr - (x * x + y * y + z * z);
    if (gap < -roundoff * rr) return false;
    if (speed === 0) {
      out.near = -Infinity;
      out.far = Infinity;
      out.flat = gap <= 0;
    } else {
      const extent = Math.sqrt(Math.max(0, gap) / speed);
      out.near = mid - extent;
      out.far = mid + extent;
      out.flat = false;
    }
    return true;
  }

  function cylinder(ox, oy, oz, dx, dy, dz, radius, height, out) {
    if (!radial(ox, 0, oz, dx, 0, dz, radius, out)) return false;
    if (dy === 0) {
      if (Math.abs(oy) > height) return false;
      out.flat ||= Math.abs(oy) === height;
    } else {
      const a = (-height - oy) / dy, b = (height - oy) / dy;
      out.near = Math.max(out.near, Math.min(a, b));
      out.far = Math.min(out.far, Math.max(a, b));
    }
    return out.near <= out.far;
  }

  function mergeSpan(out, part, start = -Infinity, end = Infinity) {
    const near = Math.max(start, part.near), far = Math.min(end, part.far);
    if (near > far) return;
    out.near = Math.min(out.near, near);
    out.far = Math.max(out.far, far);
    if (near < far && !part.flat) out.flat = false;
  }

  function capsule(ox, oy, oz, dx, dy, dz, radius, height, out, part) {
    out.near = Infinity;
    out.far = -Infinity;
    out.flat = true;
    if (cylinder(ox, oy, oz, dx, dy, dz, radius, height, part)) mergeSpan(out, part);
    // Both endpoint balls overlap the cylindrical core. Their union is convex.
    if (radial(ox, oy - height, oz, dx, dy, dz, radius, part)) mergeSpan(out, part);
    if (radial(ox, oy + height, oz, dx, dy, dz, radius, part)) mergeSpan(out, part);
      return out.near <= out.far;
  }

  function planeBreaks(cuts, o, d, half, near, far) {
    if (d === 0) return;
    const a = (-half - o) / d, b = (half - o) / d;
    if (a > near && a < far) cuts.push(a);
    if (b > near && b < far) cuts.push(b);
  }

  function roundedBox(ox, oy, oz, dx, dy, dz, hx, hy, hz, radius, out, part, cuts) {
    if (!slabs(ox, oy, oz, dx, dy, dz, hx, hy, hz, part)) return false;
    const { near, far } = part;
    hx -= radius;
    hy -= radius;
    hz -= radius;
    cuts.length = 0;
    planeBreaks(cuts, ox, dx, hx, near, far);
    planeBreaks(cuts, oy, dy, hy, near, far);
    planeBreaks(cuts, oz, dz, hz, near, far);
    cuts.push(far);
    cuts.sort(ascending);
    out.near = Infinity;
    out.far = -Infinity;
    out.flat = true;
    let start = near;
    for (let i = 0; i < cuts.length; i++) {
      const end = cuts[i], mid = start + (end - start) * .5;
      const x = ox + mid * dx, y = oy + mid * dy, z = oz + mid * dz;
      const outsideX = Math.abs(x) > hx, outsideY = Math.abs(y) > hy, outsideZ = Math.abs(z) > hz;
      // Between the six inner slab planes, each active axis contributes a
      // squared linear term to the distance squared from the inner box.
      if (radial(outsideX ? ox - Math.sign(x) * hx : 0, outsideY ? oy - Math.sign(y) * hy : 0,
        outsideZ ? oz - Math.sign(z) * hz : 0, outsideX ? dx : 0, outsideY ? dy : 0, outsideZ ? dz : 0, radius, part))
        mergeSpan(out, part, start, end);
      start = end;
    }
    return out.near <= out.far;
  }

  const ascending = (a, b) => a - b;

  function compile(node) {
    const leaves = [], cuts = [], events = [], span = {}, part = {};
    const near = new Float64Array(node.leaves), far = new Float64Array(node.leaves), flat = new Uint8Array(node.leaves);
    function expression(item, transform) {
      if (item.pose) return expression(item.child, transform ? T.combine(transform, item.pose) : item.pose);
      if (item.children) {
        const operands = item.children.map(child => expression(child, transform));
        const { operation } = item;
        // At an endpoint, keep three states. A zero may have no interior
        // on either side, as at a tangent or a shared face.
        return (at, tolerance) => {
          let sign = operands[0](at, tolerance);
          for (let i = 1; i < operands.length; i++) {
            if (operation === 'union' ? sign < 0 : sign > 0) break;
            const next = operands[i](at, tolerance);
            sign = operation === 'union' ? Math.min(sign, next) : Math.max(sign, operation === 'subtract' ? -next : next);
          }
          return sign;
        };
      }
      const id = leaves.length;
      leaves.push({ ...item, inverse: transform && M.inv(transform.R), position: transform?.t });
      return (at, tolerance) => {
        if (at < near[id] - tolerance || at > far[id] + tolerance) return 1;
        return flat[id] || at <= near[id] + tolerance || at >= far[id] - tolerance ? 0 : -1;
      };
    }
    const sign = expression(node);
    if (leaves.some(leaf => leaf.inverse && (!leaf.inverse.every(Number.isFinite) || !leaf.position.every(Number.isFinite)))) return;
    function firstHit(origin, direction, start, end) {
      if (start > end) return Infinity;
      events.length = 0;
      let startsOnFace = false;
      for (let i = 0; i < leaves.length; i++) {
        const leaf = leaves[i], { inverse, position, kind, radius, height, half, round } = leaf;
        let [ox, oy, oz] = origin, [dx, dy, dz] = direction;
        if (inverse) {
          const x = ox - position[0], y = oy - position[1], z = oz - position[2];
          ox = inverse[0] * x + inverse[1] * y + inverse[2] * z;
          oy = inverse[3] * x + inverse[4] * y + inverse[5] * z;
          oz = inverse[6] * x + inverse[7] * y + inverse[8] * z;
          const u = dx, v = dy, w = dz;
          dx = inverse[0] * u + inverse[1] * v + inverse[2] * w;
          dy = inverse[3] * u + inverse[4] * v + inverse[5] * w;
          dz = inverse[6] * u + inverse[7] * v + inverse[8] * w;
        }
        let hit;
        switch (kind) {
          case 'box': hit = round ? roundedBox(ox, oy, oz, dx, dy, dz, half[0], half[1], half[2], round, span, part, cuts)
            : slabs(ox, oy, oz, dx, dy, dz, half[0], half[1], half[2], span); break;
          case 'capsule': hit = capsule(ox, oy, oz, dx, dy, dz, radius, height, span, part); break;
          case 'cylinder': hit = cylinder(ox, oy, oz, dx, dy, dz, radius, height, span); break;
          case 'sphere': hit = radial(ox, oy, oz, dx, dy, dz, radius, span); break;
        }
        near[i] = hit ? span.near : Infinity;
        far[i] = hit ? span.far : -Infinity;
        flat[i] = span.flat;
        if (hit) {
          if (span.near >= start && span.near <= end) events.push(span.near);
          if (span.far !== span.near && span.far >= start && span.far <= end) events.push(span.far);
          startsOnFace ||= span.flat && span.near < start && span.far >= start;
        }
      }
      if (startsOnFace && sign(start, roundoff * Math.max(1, Math.abs(start))) === 0) return start;
      if (events.length > 1) events.sort(ascending);
      for (let i = 0; i < events.length; i++) {
        const at = events[i];
        if (at !== events[i - 1] && sign(at, roundoff * Math.max(1, Math.abs(at))) === 0) return at;
      }
      return Infinity;
    }
    return { firstHit, leaves: leaves.length };
  }

  const remember = (source, definition) => {
    if (definition && definition.leaves <= maxLeaves) plans.set(source, definition);
    return source;
  };
  const definition = source => plans.get(source);
  Object.defineProperty(P.sceneGraphSupport, 'csgIntervals', { value: Object.freeze({ remember, definition }) });
  Object.defineProperty(P.geometry, 'csgIntervalTrace', { value(source) {
    const node = definition(source);
    return node && compile(node);
  } });
})(KIT);
