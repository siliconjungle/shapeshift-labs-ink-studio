/* Signed fields for native sculpt shapes, CSG, meshing and orthogonal sections. */
(function (K) {
  const P = K.procedural, A = P.sceneGraph, T = P.transforms;
  const { integer, range, vector, bounds, pixels, color, sliceAxes, csgIntervals } = P.sceneGraphSupport;

  const metadata = new WeakMap();
  const nativeCombinations = new WeakMap(), geometryAliases = new WeakMap();
  const latticeGrids = new WeakMap(), nativeGrids = new WeakMap();
  const batchSize = 32;
  const emptyTags = Object.freeze({ objectId: '', materialId: '', color: null });
  const readUntagged = () => emptyTags;
  const untagged = Object.freeze({ work: 1, objects: [], materials: [] });
  const info = source => metadata.get(source) ?? untagged;
  const evaluate = source => typeof source === 'function' ? source : source.sample.bind(source);
  function scalar(sample) {
    const value = typeof sample === 'number' ? sample : sample?.value;
    if (!Number.isFinite(value)) throw new RangeError('Signed distance sample must be finite');
    return value;
  }

  function field(sample, extent, { read, work = 1, objects = [], materials = [], intervals } = {}, compile) {
    if (work > 4096) throw new RangeError('Signed field exceeds its composition budget');
    const box = P.data.freeze(bounds(extent));
    metadata.set(sample, P.data.freeze({ read, work, objects, materials, compile }));
    const source = Object.freeze(Object.assign(sample, { bounds: box }));
    return csgIntervals.remember(source, intervals);
  }

  function extent(source, override) {
    return bounds(override ?? source?.bounds ?? (source?.lo && { min: source.lo, max: source.hi }));
  }

  function bricks(source, time, channel, fallback) {
    const { compile, work } = info(source);
    if (!compile || work < 16) return fallback;
    // Dense jobs amortize compilation. Sparse queries use the ordinary
    // evaluator until they have revisited the same brick.
    const { min, max } = source.bounds;
    const size = max.map((end, i) => end - min[i]);
    const edge = Math.max(...size) / 16, radius = Math.sqrt(3) * edge / 2;
    if (!(edge > 0) || !Number.isFinite(radius)) return fallback;
    const [nx, ny, nz] = size.map(length => Math.ceil(length / edge));
    const plans = new Array(nx * ny * nz);
    const [left, bottom, back] = min;
    let attempts = 0, foundPruning = false, exhausted = false;
    return (x, y, z) => {
      if (exhausted) return fallback(x, y, z, time);
      const ix = Math.floor((x-left)/edge), iy = Math.floor((y-bottom)/edge), iz = Math.floor((z-back)/edge);
      if (!(ix >= 0 && ix < nx && iy >= 0 && iy < ny && iz >= 0 && iz < nz)) return fallback(x, y, z, time);
      const index = ix + nx * (iy + ny * iz);
      let plan = plans[index];
      if (typeof plan !== 'function') {
        const visits = plan ?? 0;
        if (visits < 7) {
          plans[index] = visits + 1;
          return fallback(x, y, z, time);
        }
        const brick = compile(left+(ix+.5)*edge, bottom+(iy+.5)*edge, back+(iz+.5)*edge, radius, time);
        // Overlapping operands may offer no useful pruning at this scale.
        if (brick.pruned) foundPruning = true;
        else if (!foundPruning && ++attempts >= 12) exhausted = true;
        plan = plans[index] = brick.pruned ? brick[channel] ?? readUntagged : fallback;
      }
      return plan(x, y, z, time);
    };
  }

  function nativeGrid(source, time) {
    const { compile, work } = info(source);
    if (!compile || work < 16) return;
    const { min, max } = source.bounds, size = max.map((value, i) => value-min[i]);
    const edge = Math.max(...size)/16, radius = Math.sqrt(3)*edge/2;
    if (!(edge > 0) || !Number.isFinite(radius)) return;
    const [nx, ny, nz] = size.map(length => Math.ceil(length/edge));
    const limits = [nx, ny, nz], plans = new Array(nx*ny*nz), scratch = [];
    const points = new Float64Array(batchSize * 3), values = new Float64Array(batchSize), indices = new Uint32Array(batchSize);
    const buffer = slot => scratch[slot] ??= new Float64Array(batchSize*3);
    let attempts = 0, foundPruning = false;
    function brick(value, axis) {
      const id = Math.floor((value-min[axis])/edge);
      return id >= 0 && id < limits[axis] ? id : -1;
    }
    function compiled(x, y, z) {
      return x === -1 || y === -1 || z === -1 ? undefined : plans[x+nx*(y+ny*z)];
    }
    function spans(coordinates, axis) {
      const result = [];
      for (let start = 0; start < coordinates.length;) {
        const id = brick(coordinates[start], axis);
        let end = start + 1;
        while (end < coordinates.length && brick(coordinates[end], axis) === id) end++;
        result.push({ start, end, id });
        start = end;
      }
      return result;
    }
    function fill(xs, ys, zs, out) {
      const xr = spans(xs, 0), yr = spans(ys, 1), zr = spans(zs, 2);
      // Evaluate each expression over its part of the lattice, then scatter
      // into the original XYZ order used for crossings and topology.
      for (const z of zr) for (const y of yr) for (const x of xr) {
        let plan;
        const count = (x.end-x.start)*(y.end-y.start)*(z.end-z.start);
        if (count >= 8 && x.id !== -1 && y.id !== -1 && z.id !== -1) {
          const key = x.id+nx*(y.id+ny*z.id);
          plan = plans[key];
          if (plan === undefined && (foundPruning || attempts < 12)) {
            plan = compile(min[0]+(x.id+.5)*edge,min[1]+(y.id+.5)*edge,min[2]+(z.id+.5)*edge,radius,time,true);
            if (plan.pruned) foundPruning = true;
            else { attempts++; plan = null; }
            plans[key] = plan;
          }
        }
        if (!plan) {
          for (let k=z.start;k<z.end;k++) for (let j=y.start;j<y.end;j++) {
            const offset = xs.length*(j+ys.length*k);
            for (let i=x.start;i<x.end;i++) out[offset+i] = scalar(source(xs[i],ys[j],zs[k],time));
          }
          continue;
        }
        let lane=0;
        for (let k=z.start;k<z.end;k++) for (let j=y.start;j<y.end;j++) {
          const offset = xs.length*(j+ys.length*k);
          for (let i=x.start;i<x.end;i++) {
            points[lane]=xs[i];
            points[batchSize+lane]=ys[j];
            points[2*batchSize+lane]=zs[k];
            indices[lane]=offset+i;
            if (++lane===batchSize) {
              plan.batch(points,lane,values,buffer,0);
              for (let n=0;n<lane;n++) out[indices[n]]=scalar(values[n]);
              lane=0;
            }
          }
        }
        if (lane) {
          plan.batch(points,lane,values,buffer,0);
          for (let n=0;n<lane;n++) out[indices[n]]=scalar(values[n]);
        }
      }
    }
    function sample(x,y,z) {
      const plan = compiled(brick(x,0),brick(y,1),brick(z,2));
      return scalar((plan?.sample ?? source)(x,y,z,time));
    }
    return {fill,sample};
  }

  function sdfLatticeGrid(source) {
    const wrapped = latticeGrids.get(source);
    if (wrapped) return wrapped();
    if (!nativeGrids.has(source)) nativeGrids.set(source, nativeGrid(source, undefined));
    return nativeGrids.get(source);
  }

  function sampler(source, time = 0) {
    if (!P.graphTypes.validator('field')(source) || !Number.isFinite(time))
      throw new TypeError('Signed distance sampling needs a field and finite time');
    const sample = bricks(source, time, 'sample', evaluate(source)), { compile, work } = info(source);
    let remaining = 120e6;
    function charge(count) {
      remaining -= count * work;
      if (remaining < 0) throw new RangeError('Signed field exceeds its sampling work budget');
    }
    const checked = (x, y, z) => {
      charge(1);
      return scalar(sample(x, y, z, time));
    };
    if (compile && work >= 16) latticeGrids.set(checked, () => {
      const grid = nativeGrid(source, time);
      if (!grid) return;
      return {
        fill(xs, ys, zs, out) {
          charge(out.length);
          grid.fill(xs, ys, zs, out);
        },
        sample(x,y,z) {
          charge(1);
          return grid.sample(x,y,z);
        }
      };
    });
    return checked;
  }

  function tagCatalog(sources, fallback = '') {
    const table = key => ['', ...(fallback ? [fallback] : []),
      ...[...new Set(sources.flatMap(source => info(source)[key]))].filter(label => label !== fallback).sort()];
    const objects = table('objects'), materials = table('materials');
    const index = ids => new Map(ids.map((id, i) => [id, i]));
    return { objects, materials, objectIndex: index(objects), materialIndex: index(materials) };
  }

  function tagSampler(source, time = 0) {
    const { read, work } = info(source);
    if (!read) return null;
    const sample = bricks(source, time, 'read', read);
    let remaining = 120e6;
    return (x, y, z) => {
      remaining -= work;
      if (remaining < 0) throw new RangeError('Signed field exceeds its attribute sampling work budget');
      return sample(x, y, z, time);
    };
  }

  function tag(source, { objectId = '', materialId = '', color: pigment } = {}) {
    if (!P.graphTypes.validator('field')(source)) throw new TypeError('Surface attributes need a signed field');
    if (![objectId, materialId].every(id => typeof id === 'string' && id.length <= 100 && id.trim() === id))
      throw new RangeError('Signed field IDs need up to 100 characters without surrounding whitespace');
    if (Array.isArray(pigment) && pigment.length === 4) {
      if (pigment[3] !== 1) throw new RangeError('Signed-field pigment needs opaque sRGB');
      pigment = pigment.slice(0, 3);
    }
    const rgb = pigment === undefined ? null : P.data.freeze(color(pigment));
    const { read, work, objects, materials, compile } = info(source), sample = evaluate(source);
    const apply = previous => ({ objectId: objectId || previous.objectId, materialId: materialId || previous.materialId,
      color: rgb ?? previous.color });
    const fixed = Object.freeze(apply(emptyTags));
    const withoutReader = read ? () => apply(emptyTags) : () => fixed;
    const tagged = reader => reader ? (x, y, z, time) => apply(reader(x, y, z, time)) : withoutReader;
    const taggedField = field((x, y, z, time) => scalar(sample(x, y, z, time)), extent(source), {
      read: tagged(read), work: work + 1, intervals: csgIntervals.definition(source), objects: objectId ? [objectId] : objects, materials: materialId ? [materialId] : materials
    }, compile && ((x, y, z, radius, time, batched) => {
      const plan = compile(x, y, z, radius, time, batched);
      return { ...plan, read: tagged(plan.read) };
    }));
    if (compile) geometryAliases.set(taggedField, geometryAliases.get(source) ?? source);
    return taggedField;
  }

  function shape(kind, { center = [0, 0, 0], radius = .7, half = [.6, .6, .6], round = 0,
    major = .68, minor = .19, length = 1, rotation = [0, 0, 0] } = {}) {
    if (!vector(center, 3) || !vector(rotation, 3)) throw new RangeError('SDF shape needs a finite center and rotation');
    const S = makeSculpt(makeBuilder(1, [0, 0xffffff])), held = { hold: true };
    const positive = n => range(n, .0001, 1e4);
    let dimensions, sd;
    if (kind === 'sphere' && positive(radius)) {
      dimensions = [radius, radius, radius];
      sd = S.ball([0, 0, 0], radius, null, held).sd;
    } else if (kind === 'box' && vector(half, 3) && half.every(positive) && range(round, 0, Math.min(...half))) {
      dimensions = half.slice();
      sd = S.box([0, 0, 0], dimensions, null, { ...held, rd: round }).sd;
    } else if (kind === 'torus' && positive(major) && positive(minor) && minor < major) {
      dimensions = [major + minor, minor, major + minor];
      sd = S.torus([0, 0, 0], major, minor, null, held).sd;
    } else if (kind === 'capsule' && positive(length) && positive(radius)) {
      dimensions = [radius, length / 2 + radius, radius];
      // A capsule is the distance to a centered segment minus its radius.
      sd = (x, y, z) => Math.hypot(x, Math.max(0, Math.abs(y) - length / 2), z) - radius;
    } else if (kind === 'cylinder' && positive(length) && positive(radius)) {
      dimensions = [radius, length / 2, radius];
      sd = (x, y, z) => {
        const edge = Math.hypot(x, z) - radius, cap = Math.abs(y) - length / 2;
        return Math.hypot(Math.max(0, edge), Math.max(0, cap)) + Math.min(0, Math.max(edge, cap));
      };
    } else throw new RangeError('Invalid sphere, rounded box, torus, capsule or cylinder dimensions');
    const b = { min: dimensions.map(n => -n * 1.002), max: dimensions.map(n => n * 1.002) };
    const batch = (p, count, out) => {
      for (let i = 0; i < count; i++) out[i] = scalar(sd(p[i], p[batchSize+i], p[2*batchSize+i]));
    };
    const intervals = kind === 'torus' ? undefined : { kind, radius, half: dimensions, round, height: length / 2, leaves: 1 };
    const solid = field(sd, b, { intervals }, (x, y, z, radius, _time, batched) => {
      const distance = sd(x, y, z);
      // Native primitives are 1-Lipschitz. Pad the radius for arithmetic
      // at brick boundaries and accumulated affine roundoff.
      const reach = radius + 1e-12 * Math.max(1, Math.abs(x), Math.abs(y), Math.abs(z), radius, Math.abs(distance));
      return Number.isFinite(distance) && Number.isFinite(reach)
        ? { sample: sd, low: distance-reach, high: distance+reach, ...(batched && { batch }) }
        : { sample: sd, low: -Infinity, high: Infinity, ...(batched && { batch }) };
    });
    return center.some(Boolean) || rotation.some(Boolean) ? transformSDF(solid, { position: center, rotation }) : solid;
  }

  function transformSDF(source, { bounds: explicitBounds, ...options } = {}) {
    const pose = T.local(options), scale = T.distanceScale(pose), inverse = K.M.inv(pose.R), domain = extent(source, explicitBounds);
    if (!P.graphTypes.validator('field')(source)) throw new TypeError('Transform needs a signed field');
    const sample = evaluate(source), { read, work, objects, materials, compile } = info(source);
    const local = fn => (x, y, z, time) => {
      const a = x - pose.t[0], b = y - pose.t[1], c = z - pose.t[2];
      return fn(inverse[0] * a + inverse[1] * b + inverse[2] * c,
        inverse[3] * a + inverse[4] * b + inverse[5] * c, inverse[6] * a + inverse[7] * b + inverse[8] * c, time);
    };
    const toLocal = local((x, y, z) => [x, y, z]);
    const child = csgIntervals.definition(source);
    const intervals = child && { child, pose, leaves: child.leaves };
    return field(local((x, y, z, time) => scalar(sample(x, y, z, time)) * scale), T.bounds(pose, domain),
      { read: read && local(read), work: work + 1, objects, materials, intervals }, compile && ((x, y, z, radius, time, batched) => {
        const [a, b, c] = toLocal(x, y, z);
        const reach = (radius + 1e-12 * Math.max(1, Math.abs(x), Math.abs(y), Math.abs(z))) / scale;
        const plan = compile(a, b, c, reach, time, batched);
        const batch = batched && ((p, count, out, buffer, slot) => {
          const coords = buffer(slot);
          for (let i=0;i<count;i++) {
            const a=p[i]-pose.t[0], b=p[batchSize+i]-pose.t[1], c=p[2*batchSize+i]-pose.t[2];
            coords[i] = inverse[0]*a + inverse[1]*b + inverse[2]*c;
            coords[batchSize+i] = inverse[3]*a + inverse[4]*b + inverse[5]*c;
            coords[2*batchSize+i] = inverse[6]*a + inverse[7]*b + inverse[8]*c;
          }
          plan.batch(coords,count,out,buffer,slot+1);
          for (let i = 0; i < count; i++) out[i] = scalar(out[i] * scale);
        });
        return { sample: local((x, y, z, t) => plan.sample(x, y, z, t) * scale), read: plan.read && local(plan.read),
          low: plan.low*scale, high: plan.high*scale, pruned: plan.pruned, ...(batched && { batch }) };
      }));
  }

  function combine(sources, { operation = 'union' } = {}) {
    if (!Array.isArray(sources) || !integer(sources.length, operation === 'subtract' ? 2 : 1, 32) ||
        !['union', 'intersection', 'subtract'].includes(operation)) throw new RangeError('Invalid signed-field combination');
    return combineFields(sources, operation);
  }

  function nativeOperands(sources, operation) {
    const subtract = operation === 'subtract', seen = new Set();
    // A subtraction keeps its body separate from its cutters. Within an
    // associative fold, the earliest equal geometry owns distances and tags.
    const operands = subtract ? [sources[0]] : [];
    for (let i = subtract ? 1 : 0; i < sources.length; i++) {
      const source = sources[i], nested = nativeCombinations.get(source);
      const items = !subtract && nested?.operation === operation ? nested.operands : [source];
      for (const item of items) {
        const geometry = geometryAliases.get(item) ?? item;
        if (seen.has(geometry)) continue;
        seen.add(geometry);
        operands.push(item);
      }
    }
    return operands;
  }

  function combineFields(sources, operation) {
    const boxes = sources.map(source => extent(source));
    const union = operation === 'union', subtract = operation === 'subtract', fold = union ? Math.min : Math.max;
    const bound = boxes[0];
    if (!subtract) for (const box of boxes.slice(1)) for (let i = 0; i < 3; i++) {
      bound.min[i] = fold(bound.min[i], box.min[i]);
      bound.max[i] = -fold(-bound.max[i], -box.max[i]);
    }
    // A disjoint intersection is an empty field with a valid domain for consumers.
    if (bound.min.some((n, i) => n >= bound.max[i])) {
      const domain = extent(sources[0]);
      for (const box of boxes.slice(1)) for (let i = 0; i < 3; i++) {
        domain.min[i] = Math.min(domain.min[i], box.min[i]);
        domain.max[i] = Math.max(domain.max[i], box.max[i]);
      }
      Object.assign(bound, domain);
    }
    const definitions = sources.map(info), body = subtract ? definitions[0] : undefined;
    const work = definitions.reduce((sum, item) => sum + item.work, 1);
    const native = definitions.every(item => item.compile);
    const operands = native ? nativeOperands(sources, operation) : sources;
    const terms = operands.map(info);
    const { sample, read } = foldOperands(operands.map(evaluate), terms, union, body);
    const children = sources.map(csgIntervals.definition);
    const intervals = children.every(Boolean) && { operation, children, leaves: children.reduce((n, child) => n + child.leaves, 0) };
    const combined = field(sample, bound, {
      work, read, intervals,
      objects: (subtract ? definitions.slice(0, 1) : definitions).flatMap(item => item.objects),
      materials: definitions.flatMap(item => item.materials)
    }, native ? (x, y, z, radius, time, batched) => {
      const plans = terms.map((item, i) => {
        const plan = item.compile(x, y, z, radius, time, batched);
        return subtract && i !== 0 ? { ...plan, negative: true, low: -plan.high, high: -plan.low } : plan;
      });
      let low = plans[0].low, high = plans[0].high;
      for (let i = 1; i < plans.length; i++) {
        low = fold(low, plans[i].low);
        high = fold(high, plans[i].high);
      }
      // Strict separation also preserves the first operand on a tie.
      const selected = plans.filter(plan => union ? plan.low <= high : plan.high >= low);
      const pruned = selected.length < plans.length || plans.some(plan => plan.pruned);
      const evaluator = pruned ? foldOperands(selected.map(plan => plan.sample), selected, union, body, true) : { sample, read };
      return { ...evaluator, low, high, pruned, ...(batched && { batch: foldBatch(selected, union) }) };
    } : undefined);
    if (native) nativeCombinations.set(combined, { operation, operands });
    return combined;
  }

  function foldBatch(plans, union) {
    const first = plans[0];
    if (plans.length === 1 && !first.negative) return first.batch;
    return (p, count, out, buffer, slot) => {
      first.batch(p,count,out,buffer,slot);
      if (first.negative) for (let i=0;i<count;i++) out[i] = -out[i];
      const next = buffer(slot);
      for (let j=1;j<plans.length;j++) {
        const plan = plans[j];
        plan.batch(p,count,next,buffer,slot+1);
        for (let i=0;i<count;i++) {
          const distance = plan.negative ? -next[i] : next[i];
          if (union ? distance < out[i] : distance > out[i]) out[i] = distance;
        }
      }
    };
  }

  function foldOperands(evaluations, definitions, union, body, compiled = false) {
    const firstNegative = definitions[0].negative === true, subtract = body !== undefined;
    if (compiled && evaluations.length === 1 && !firstNegative) {
      return { sample: evaluations[0], read: definitions[0].read };
    }
    function take(x, y, z, time, tags) {
      let best = scalar(evaluations[0](x, y, z, time)), winner = 0;
      if (firstNegative) best = -best;
      for (let i = 1; i < evaluations.length; i++) {
        const distance = scalar(evaluations[i](x, y, z, time)), candidate = subtract ? -distance : distance;
        if (union ? candidate < best : candidate > best) {
          best = candidate;
          winner = i;
        }
      }
      if (!tags) return best;
      const selected = definitions[winner].read?.(x, y, z, time);
      if (!subtract || winner === 0 && !firstNegative) return selected ?? emptyTags;
      const base = body.read?.(x, y, z, time) ?? emptyTags;
      return selected ? { objectId: base.objectId, materialId: selected.materialId || base.materialId,
        color: selected.color ?? base.color } : base;
    }
    return { sample: (x, y, z, time) => take(x, y, z, time, false),
      read: (body?.read || definitions.some(item => item.read)) ? (x, y, z, time) => take(x, y, z, time, true) : undefined };
  }

  function repeat(source, { count = [2, 1, 1], spacing = [1.5, 1.5, 1.5], center = [0, 0, 0], idPrefix = '' } = {}) {
    if (!vector(count, 3) || !count.every(n => integer(n, 1, 32)) || count[0] * count[1] * count[2] > 256 ||
        !vector(spacing, 3) || !spacing.every(n => range(n, .0001, 1e4)) || !vector(center, 3))
      throw new RangeError('Signed field repeat needs positive spacing and 1–256 copies, up to 32 per axis');
    if (typeof idPrefix !== 'string' || idPrefix.trim() !== idPrefix || idPrefix.length > 92)
      throw new RangeError('Signed field repeat needs an ID prefix up to 92 characters without surrounding whitespace');
    const copies = [];
    for (let z = 0; z < count[2]; z++) for (let y = 0; y < count[1]; y++) for (let x = 0; x < count[0]; x++) {
      const position = [x, y, z].map((n, axis) => center[axis] + (n - (count[axis] - 1) / 2) * spacing[axis]);
      const copy = transformSDF(source, { position });
      copies.push(idPrefix ? tag(copy, { objectId: idPrefix + '/' + x + '/' + y + '/' + z }) : copy);
    }
    return combineFields(copies, 'union');
  }

  function symmetry(source, { axis = 'x', plane = 0 } = {}) {
    const i = ['x', 'y', 'z'].indexOf(axis);
    if (i === -1 || !Number.isFinite(plane)) throw new RangeError('Signed field symmetry needs an axis and a finite plane');
    const position = [0, 0, 0], scale = [1, 1, 1];
    position[i] = 2 * plane;
    scale[i] = -1;
    return combineFields([source, transformSDF(source, { position, scale })], 'union');
  }

  function sdfMesh(source, { bounds: explicitBounds, time = 0, color: tint = '#b7bccb', ...options } = {}) {
    return K.sdf.toMesh(sampler(source, time), { ...options, bounds: extent(source, explicitBounds), color: color(tint) });
  }

  function facetedSDF(source,{bounds:explicitBounds,time=0,appearance={},...options}={}) {
    const plan=K.facets.fromSdf(sampler(source,time),{...options,bounds:extent(source,explicitBounds)});
    return {value:plan,mesh:K.facets.toMesh(plan,appearance)};
  }

  function slices(source, { width = 32, height = 32, count = 20, axis = 'z', bounds: explicitBounds, time = 0,
    level = 0, color: tint = '#b7bccb' } = {}) {
    const size = pixels(width, height, 131072);
    if (!integer(count, 1, 256) || size * count > 131072 || !Object.hasOwn(sliceAxes, axis) || !Number.isFinite(level))
      throw new RangeError('Invalid signed-field slice count, axis or level');
    const domain = extent(source, explicitBounds), sample = sampler(source, time);
    const center = domain.min.map((n, i) => (n + domain.max[i]) / 2);
    const [a, b, c] = sliceAxes[axis](domain.max.map((n, i) => n - domain.min[i])).map(Math.abs);
    const pixelSize = [a / width, b / height], spacing = c / count;
    const base = color(tint), tags = tagSampler(source, time);
    const { objects, materials, objectIndex, materialIndex } = tagCatalog([source]);
    const objectId = [], materialId = [];
    const rgb8 = new Map();
    function pixel(rgb) {
      if (!rgb8.has(rgb)) rgb8.set(rgb, [...rgb.map(n => Math.round(n * 255)), 255]);
      return rgb8.get(rgb);
    }
    const value = Array.from({ length: count }, (_, z) => {
      const data = new Uint8Array(size * 4), owners = new Uint16Array(size), paints = new Uint16Array(size);
      for (let y = 0, p = 0; y < height; y++) for (let x = 0; x < width; x++, p++) {
        const point = sliceAxes[axis]([(x + .5 - width / 2) * pixelSize[0], (height / 2 - y - .5) * pixelSize[1],
          (z + .5 - count / 2) * spacing]).map((n, i) => n + center[i]);
        if (sample(...point) > level) continue;
        const surface = tags?.(...point) ?? emptyTags;
        data.set(pixel(surface.color ?? base), p * 4);
        owners[p] = objectIndex.get(surface.objectId);
        paints[p] = materialIndex.get(surface.materialId);
      }
      objectId.push({ width, height, data: owners, channels: 1 });
      materialId.push({ width, height, data: paints, channels: 1 });
      return { width, height, data, channels: 4 };
    });
    return { value, objectId, materialId, layout: { axis, pixelSize, spacing, center, objects, materials } };
  }

  function boundSDF(source, domain) {
    if (!P.graphTypes.validator('field')(source)) throw new TypeError('Bounds need a signed field');
    const sample = evaluate(source), { work, compile, ...tags } = info(source);
    const bounded = field((x, y, z, time) => scalar(sample(x, y, z, time)), domain,
      { ...tags, work: work + 1, intervals: csgIntervals.definition(source) }, compile);
    if (compile) geometryAliases.set(bounded, geometryAliases.get(source) ?? source);
    return bounded;
  }

  Object.assign(A, { shape, boundSDF, transformSDF, combineSDF: combine, sdfMesh, facetedSDF, sdfSlices: slices,
    repeatSDF: repeat, symmetrySDF: symmetry, tagSDF: tag, sdfTags: tagSampler, sdfTagCatalog: tagCatalog,
    sdfExtent: extent, sdfSampler: sampler });
  Object.assign(P.sceneGraphSupport, { sdfExtent: extent, sdfSampler: sampler,
    boundedSDF: (sample, extent, options) => field(sample, extent, options),
    sdfBrickSampler: source => bricks(source, undefined, 'sample', source) });
  Object.defineProperty(P.geometry, 'sdfSampling', { value: Object.freeze({
    grid: sdfLatticeGrid, setGrid: (source, sample) => latticeGrids.set(source, () => sample)
  }) });
})(KIT);
