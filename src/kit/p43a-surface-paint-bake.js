/* Bake local Gaussian pigment over the connected edges of an indexed surface. */
(function (K) {
  const { V } = K;
  const { sampling } = K.procedural;
  const array = value => Array.isArray(value) || ArrayBuffer.isView(value) && !(value instanceof DataView);
  const inRange = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
  const integer = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;

  function tangent(axis, normal) {
    return V.norm(V.mad(axis, normal, -V.dot(axis, normal)), V.perp(normal));
  }

  function transport(axis, from, to) {
    const cosine = V.dot(from, to);
    if (cosine < -.9999) return tangent(axis, to);
    const turn = V.cross(from, to), swing = V.cross(turn, axis);
    return tangent(V.mad(V.add(axis, swing), V.cross(turn, swing), 1 / (1 + cosine)), to);
  }

  function bakeSurfacePaint(geometry, marks, { maxTraversals = 12000000 } = {}) {
    const { positions, indices } = geometry ?? {};
    const vertices = positions?.length / 3, triangles = indices?.length / 3;
    if (!array(positions) || !integer(vertices, 3, 200000) ||
        !array(indices) || !integer(triangles, 1, 262144) ||
        !Array.isArray(marks) || marks.length > 4096 || !integer(maxTraversals, 1, 40000000))
      throw new RangeError('Surface paint needs a bounded indexed mesh, marks and traversal budget');
    for (const coordinate of positions) if (!inRange(coordinate, -1e6, 1e6))
      throw new RangeError('Surface paint positions must be finite XYZ triples');
    for (const vertex of indices) if (!integer(vertex, 0, vertices - 1))
      throw new RangeError('Surface paint indices must reference existing vertices');
    const brushes = Array.from(marks, mark => {
      const { triangle, weights, sigma, direction = [1, 0, 0], color, opacity = 1 } = mark ?? {};
      if (!integer(triangle, 0, triangles - 1) || !Array.isArray(weights) || weights.length !== 3 ||
          !Array.from(weights).every(n => inRange(n, 0, 1)) ||
          Math.abs(weights[0] + weights[1] + weights[2] - 1) > 1e-6 ||
          !Array.isArray(sigma) || sigma.length !== 2 || !Array.from(sigma).every(n => inRange(n, 1e-6, 1000)) ||
          !Array.isArray(direction) || direction.length !== 3 ||
          !Array.from(direction).every(n => inRange(n, -1e6, 1e6)) || V.len(direction) < 1e-9 ||
          !integer(color, 0, 0xffffff) || !inRange(opacity, 0, 1))
        throw new RangeError('Surface paint marks need a triangle, barycentric weights, sigma, direction, RGB24 and opacity');
      return { triangle, weights, sigma, direction, color, opacity };
    });

    const cornerTints = new Float32Array(indices.length * 4);
    const work = { marks: brushes.length, paintedVertices: 0, traversals: 0 };
    if (!brushes.some(mark => mark.opacity)) return { cornerTints, tintBlend: 'alpha-blend', work };
    const points = Array.from({ length: vertices }, (_, i) => Array.from(positions.slice(i * 3, i * 3 + 3)));
    const normals = points.map(() => [0, 0, 0]);
    const neighbors = points.map(() => new Set());
    const faceNormal = (a, b, c) => V.cross(V.sub(points[b], points[a]), V.sub(points[c], points[a]));
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2];
      const area = faceNormal(a, b, c);
      if (V.len(area) < 1e-18) continue;
      normals[a] = V.add(normals[a], area);
      normals[b] = V.add(normals[b], area);
      normals[c] = V.add(normals[c], area);
      neighbors[a].add(b).add(c);
      neighbors[b].add(a).add(c);
      neighbors[c].add(a).add(b);
    }
    for (let i = 0; i < vertices; i++) {
      const length = V.len(normals[i]);
      normals[i] = length > 0 ? V.mul(normals[i], 1 / length) : [0, 1, 0];
    }
    const adjacent = neighbors.map((verts, a) => Array.from(verts, b => {
      const delta = V.sub(points[b], points[a]);
      const distance = V.len(delta);
      const normal = V.norm(V.add(normals[a], normals[b]), normals[a]);
      const alongSurface = V.mad(delta, normal, -V.dot(delta, normal));
      const length = V.len(alongSurface);
      const step = length > 1e-12 ? V.mul(alongSurface, distance / length) : delta;
      return { vertex: b, distance, normal, step };
    }));
    const pigments = new Float32Array(vertices * 4);
    const distances = new Float64Array(vertices), stamps = new Uint32Array(vertices);
    const heap = new ProceduralHeap((a, b) => a.distance < b.distance ||
      a.distance === b.distance && a.vertex < b.vertex);
    const edge = Math.exp(-4.5);

    for (const [index, brush] of brushes.entries()) {
      const { triangle, weights, sigma, direction, color, opacity } = brush;
      if (!opacity) continue;
      const stamp = index + 1, widest = Math.max(...sigma);
      const [a, b, c] = Array.from(indices.slice(triangle * 3, triangle * 3 + 3));
      const area = faceNormal(a, b, c), length = V.len(area);
      if (length < 1e-18) throw new RangeError('Surface paint cannot anchor to a degenerate triangle');
      const normal = V.mul(area, 1 / length), axis = tangent(direction, normal);
      const lateral = V.cross(normal, axis);
      const origin = V.add(V.add(V.mul(points[a], weights[0]), V.mul(points[b], weights[1])), V.mul(points[c], weights[2]));
      const rgb = [color >> 16, (color >> 8) & 255, color & 255].map(value => value / 255);
      for (const vertex of [a, b, c]) {
        const offset = V.sub(points[vertex], origin), distance = V.len(offset);
        if (distance >= 3 * widest) continue;
        stamps[vertex] = stamp;
        distances[vertex] = distance;
        heap.push({ vertex, distance, u: V.dot(offset, axis), v: V.dot(offset, lateral),
          axis: transport(axis, normal, normals[vertex]) });
      }
      while (heap.size) {
        const current = heap.pop(), from = current.vertex;
        if (current.distance !== distances[from]) continue;
        // Unfold the shortest connected path in the transported brush frame.
        // Geodesic distance also fences paths that curve back towards the mark.
        const radius = Math.max(current.distance / widest, Math.hypot(current.u / sigma[0], current.v / sigma[1]));
        if (radius < 3) {
          const at = from * 4, alpha = opacity * (Math.exp(-.5 * radius * radius) - edge) / (1 - edge);
          if (!pigments[at + 3]) work.paintedVertices++;
          for (let i = 0; i < 3; i++) pigments[at + i] = alpha * rgb[i] + (1 - alpha) * pigments[at + i];
          pigments[at + 3] = alpha + (1 - alpha) * pigments[at + 3];
        }
        for (const link of adjacent[from]) {
          if (++work.traversals > maxTraversals) throw new RangeError('Surface paint exceeds its traversal budget');
          const vertex = link.vertex, distance = current.distance + link.distance;
          if (distance >= 3 * widest || stamps[vertex] === stamp && distances[vertex] <= distance) continue;
          stamps[vertex] = stamp;
          distances[vertex] = distance;
          const axis = transport(current.axis, normals[from], link.normal);
          heap.push({ vertex, distance, u: current.u + V.dot(link.step, axis),
            v: current.v + V.dot(link.step, V.cross(link.normal, axis)),
            axis: transport(axis, link.normal, normals[vertex]) });
        }
      }
    }
    for (let i = 0; i < indices.length; i++) {
      const at = indices[i] * 4;
      cornerTints.set(pigments.subarray(at, at + 4), i * 4);
    }
    return { cornerTints, tintBlend: 'alpha-blend', work };
  }

  sampling.bakeSurfacePaint = bakeSurfacePaint;
})(KIT);
