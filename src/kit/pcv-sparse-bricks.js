/* Copy-on-write XYZ samples for local edits to an analytical field. */
(function (K) {
  const P = K.procedural, { freeze } = P.data;
  const states = new WeakMap();
  const finite = Number.isFinite, integer = Number.isSafeInteger;
  const coordinate = (v, test) => Array.isArray(v) && v.length === 3 && Array.from(v).every(test);
  const field = v => finite(v) && finite(Math.fround(v));
  const label = v => v === null || (typeof v === 'string' && v.length > 0);
  const empty = Object.freeze({ offset: 0, material: null, medium: null });
  const channels = ['offset', 'material', 'medium'];
  const entry = (channel, index) => channel === null || typeof channel !== 'object' ? channel : channel[index];
  const compress = channel => channel.every(value => value === channel[0]) ? channel[0] : channel;
  const mix = (a, b, t) => a + (b - a) * t;
  const keyOf = index => index.join('/');
  // Packed offsets are an internal storage format. Any inexact match on the
  // fixed-point grid is an escape, so all callers still see the same float32.
  const escape = 65535;
  function packOffsets(values) {
    const first = values[0], count = values.length, originalBytes = values.byteLength;
    let uniform = true, nonzero = 0, low = Infinity, high = -Infinity;
    for (const value of values) {
      if (value !== first) uniform = false;
      if (Object.is(value, -0)) return compress(values);
      if (value === 0) continue;
      nonzero++;
      if (value < low) low = value;
      if (value > high) high = value;
    }
    if (uniform) return first;

    // Leave room for the packed header and extra typed-array views.
    const sparseBytes = nonzero * 4 + Math.ceil(count / 32) * 6;
    const budget = Math.min(originalBytes - 64, sparseBytes - 1);
    const limit = Math.floor((budget - count * 2) / 6);
    if (limit >= 0) {
      const step = low === high ? 1 : 2 ** Math.ceil(Math.log2((high - low) / (escape - 2)));
      const codes = new Uint16Array(count), exceptions = [], indices = [];
      for (let i = 0; i < count; i++) {
        const value = values[i];
        if (value === 0) continue;
        const index = Math.round((value - low) / step);
        if (index < escape - 1 && Math.fround(low + index * step) === value) {
          codes[i] = index + 1;
        } else {
          codes[i] = escape;
          exceptions.push(value);
          indices.push(i);
          if (exceptions.length > limit) break;
        }
      }
      if (exceptions.length <= limit)
        return { codes, origin: low, step, indices: Uint16Array.from(indices), values: Float32Array.from(exceptions) };
    }
    if (sparseBytes <= originalBytes - 64) {
      const mask = new Uint32Array(Math.ceil(count / 32)), occupied = new Float32Array(nonzero);
      const prefix = new Uint16Array(mask.length);
      for (let i = 0, at = 0; i < count; i++) {
        const word = i >>> 5, bit = i & 31;
        if (!bit) prefix[word] = at;
        if (values[i] === 0) continue;
        mask[word] |= 1 << bit;
        occupied[at++] = values[i];
      }
      return { mask, prefix, values: occupied };
    }
    return values;
  }

  function populationCount(bits) {
    bits -= (bits >>> 1) & 0x55555555;
    bits = (bits & 0x33333333) + ((bits >>> 2) & 0x33333333);
    bits = (bits + (bits >>> 4)) & 0x0f0f0f0f;
    return (Math.imul(bits, 0x01010101) >>> 24);
  }

  function offsetEntry(offsets, index) {
    if (typeof offsets === 'number') return offsets;
    if (offsets instanceof Float32Array) return offsets[index];
    if (offsets.mask) {
      const word = index >>> 5, bit = 1 << (index & 31), occupied = offsets.mask[word];
      return occupied & bit ? offsets.values[offsets.prefix[word] + populationCount(occupied & (bit - 1))] : 0;
    }
    const code = offsets.codes[index];
    if (!code) return 0;
    if (code !== escape) return Math.fround(offsets.origin + (code - 1) * offsets.step);
    const { indices, values } = offsets;
    let low = 0, high = indices.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (indices[mid] < index) low = mid + 1;
      else high = mid;
    }
    return values[low];
  }

  function expandOffsets(packed, output) {
    const { codes, origin, step, mask, values } = packed;
    let at = 0;
    if (codes) {
      for (let i = 0; i < output.length; i++) {
        const code = codes[i];
        output[i] = code === 0 ? 0 : code === escape ? values[at++] : origin + (code - 1) * step;
      }
    } else {
      for (let i = 0; i < output.length; i++)
        output[i] = mask[i >>> 5] & (1 << (i & 31)) ? values[at++] : 0;
    }
  }

  function createPool({ maxEntries = 4096 } = {}) {
    if (!integer(maxEntries) || maxEntries < 1 || maxEntries > 65536)
      throw new RangeError('A sparse brick pool needs 1–65536 entries');
    const entries = new Map();
    function intern(values) {
      const bits = new Uint32Array(values.buffer, values.byteOffset, values.length);
      let hash = values.length, uniform = true;
      const first = bits[0];
      for (const word of bits) {
        hash = Math.imul(hash ^ word, 16777619);
        if (word !== first) uniform = false;
      }
      if (uniform) return values[0];

      const cached = entries.get(hash);
      const existing = cached?.ref.deref();
      if (cached?.length === bits.length && existing && values.every((value, i) =>
        Object.is(value, offsetEntry(existing, i)))) return existing;

      const packed = packOffsets(values);
      if (typeof packed === 'number') return packed;
      if (!cached && entries.size === maxEntries) entries.delete(entries.keys().next().value);
      entries.set(hash, { length: bits.length, ref: new WeakRef(packed) });
      return packed;
    }
    return Object.freeze({
      create(options) { return createField(options, typeof WeakRef === 'function' ? intern : packOffsets); },
      clear() { entries.clear(); }
    });
  }

  function smoothMin(a, b, amount) {
    if (amount === 0) return Math.min(a, b);
    const h = Math.max(0, amount - Math.abs(a - b)) / amount;
    return Math.min(a, b) - h * h * amount / 4;
  }

  function create(options = {}) {
    return createField(options, packOffsets);
  }

  function createField({ cell = 0.25, brickSize = 8, base = () => 1 } = {}, storeOffsets) {
    if (!finite(cell) || cell < 1e-6 || !integer(brickSize) || brickSize < 2 || brickSize > 32 ||
        !finite(cell * brickSize) || typeof base !== 'function')
      throw new TypeError('Sparse bricks need a positive cell size, 2–32 samples per axis and a base field');
    const length = brickSize ** 3, lineage = {};
    function readOffsets(value) {
      if (typeof value === 'number' || value instanceof Float32Array) return value;
      const output = new Float32Array(length);
      expandOffsets(value, output);
      return output;
    }
    const pointOK = v => finite(v) && Math.abs(v / cell) < 2 ** 40 - brickSize;
    const lattice = value => {
      const q = value / cell, near = Math.round(q);
      return Math.abs(q - near) <= Number.EPSILON * 4 * Math.max(1, Math.abs(q)) ? near : q;
    };
    const checked = v => {
      if (!field(v)) throw new RangeError('Sparse brick distances must be finite and representable');
      return v;
    };
    function sameChannel(p, q) {
      return p === q || (p != null && q != null && typeof p === 'object' && typeof q === 'object' &&
        p.every((value, i) => value === q[i]));
    }
    const sameOffsets = (a,b) => a === b || typeof a !== 'number' && typeof b !== 'number' &&
      sameChannel(readOffsets(a),readOffsets(b));
    const equal = (a,b) => a === b || sameOffsets(a.offset,b.offset) &&
      sameChannel(a.material,b.material) && sameChannel(a.medium,b.medium);
    function box(index) {
      const first = index.map(v => v * brickSize);
      return { min: first.map(v => (v - 1) * cell), max: first.map(v => (v + brickSize) * cell) };
    }
    function snapshot(map) {
      let result;
      function location(i, j, k) {
        const bx = Math.floor(i / brickSize), by = Math.floor(j / brickSize), bz = Math.floor(k / brickSize);
        const index = (i - bx * brickSize) + brickSize * (j - by * brickSize + brickSize * (k - bz * brickSize));
        return [bx + '/' + by + '/' + bz, index];
      }
      function offsetAt(i, j, k) {
        const [key, index] = location(i, j, k);
        return offsetEntry(map.get(key)?.offset ?? 0, index);
      }
      function queries(x, y, z) {
        if (![x, y, z].every(pointOK)) throw new RangeError('Sparse brick queries need bounded finite XYZ coordinates');
        return [lattice(x), lattice(y), lattice(z)];
      }
      function distance(x, y, z, fallback = base) {
        const p = queries(x, y, z), value = checked(fallback(x, y, z));
        return withOffset(p[0], p[1], p[2], value);
      }
      function withOffset(x, y, z, value) {
        const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z);
        if (!affectsLatticeColumn(i, k)) return value;
        const u = x - i, v = y - j, w = z - k;
        const [key, index] = location(i, j, k);
        const slice = brickSize * brickSize;
        const oneBrick = (u === 0 || index % brickSize !== brickSize - 1) &&
          (v === 0 || Math.floor(index / brickSize) % brickSize !== brickSize - 1) &&
          (w === 0 || index < length - slice);
        const offsets = oneBrick ? map.get(key)?.offset ?? 0 : null;
        const sample = oneBrick ? (x, y, z) => offsetEntry(offsets, index + x + y * brickSize + z * slice)
          : (x, y, z) => offsetAt(i + x, j + y, k + z);
        const row = (dy, dz) => {
          const a = sample(0, dy, dz);
          return u === 0 ? a : mix(a, sample(1, dy, dz), u);
        };
        const plane = dz => v === 0 ? row(0, dz) : mix(row(0, dz), row(1, dz), v);
        return checked(value + (w === 0 ? plane(0) : mix(plane(0), plane(1), w)));
      }
      const sampling = P.geometry?.sdfSampling, baseGrid = sampling?.grid(base);
      if (baseGrid) sampling.setGrid(distance, {
        sample: (x,y,z) => distance(x,y,z,baseGrid.sample),
        fill(xs, ys, zs, out) {
          if (!xs.every(pointOK) || !ys.every(pointOK) || !zs.every(pointOK))
            throw new RangeError('Sparse brick queries need bounded finite XYZ coordinates');
          baseGrid.fill(xs,ys,zs,out);
          const gx=xs.map(lattice), gy=ys.map(lattice), gz=zs.map(lattice);
          for (let z=0,i=0;z<gz.length;z++) for (let y=0;y<gy.length;y++) for (let x=0;x<gx.length;x++,i++)
            out[i]=withOffset(gx[x],gy[y],gz[z],checked(out[i]));
        }
      });
      function attributes(x, y, z) {
        const [i, j, k] = queries(x, y, z).map(Math.round), [key, index] = location(i, j, k);
        const brick = map.get(key) ?? empty;
        return { material: entry(brick.material, index), medium: entry(brick.medium, index) };
      }
      function mediumField(id) {
        if (!label(id) || id === null) throw new TypeError('A medium field needs a nonempty ID');
        return (x, y, z) => attributes(x, y, z).medium === id ? -1 : 1;
      }
      function publish(next, key, brick) {
        if (equal(brick, empty)) next.delete(key);
        else next.set(key, brick);
      }
      function setBrick(index, { offset, material, medium } = {}) {
        if (!coordinate(index, v => integer(v) && pointOK(v * brickSize * cell)) ||
            offset !== undefined && !field(offset) || material !== undefined && !label(material) ||
            medium !== undefined && !label(medium))
          throw new TypeError('A uniform brick needs integer XYZ indices and valid channels');
        const key = keyOf(index), old = map.get(key) ?? empty;
        const brick = { offset: offset === undefined ? old.offset : Math.fround(offset),
          material: material === undefined ? old.material : material, medium: medium === undefined ? old.medium : medium };
        if (equal(old, brick)) return result;
        const next = new Map(map);
        publish(next, key, brick);
        return snapshot(next);
      }
      function edit({ bounds, sdf, operation = 'paint', smooth = 0, material, medium, weight, transform, maxSamples = 524288 } = {}) {
        if (!coordinate(bounds?.min, pointOK) || !coordinate(bounds?.max, pointOK) ||
            bounds.min.some((v, axis) => v > bounds.max[axis]) ||
            !['paint', 'union', 'subtract', 'reshape'].includes(operation) ||
            (sdf !== undefined || operation==='union' || operation==='subtract') && typeof sdf !== 'function' ||
            (operation==='reshape' ? typeof transform!=='function' : transform!==undefined) ||
            weight !== undefined && typeof weight !== 'function' ||
            !field(smooth) || smooth < 0 || material !== undefined && !label(material) ||
            medium !== undefined && !label(medium) || !integer(maxSamples) || maxSamples < 1 || maxSamples > 4000000)
          throw new TypeError('Invalid bounded sparse brush');
        const low = bounds.min.map(v => Math.ceil(lattice(v))), high = bounds.max.map(v => Math.floor(lattice(v)));
        const counts = high.map((v, p) => v - low[p] + 1);
        if (counts.some(n => n < 1)) return result;
        if (counts.reduce((a, b) => a * b, 1) > maxSamples) throw new RangeError('Sparse brush exceeds its sample budget');
        const touched = new Map(), sculpting = operation !== 'paint';
        for (let k = low[2]; k <= high[2]; k++) for (let j = low[1]; j <= high[1]; j++) for (let i = low[0]; i <= high[0]; i++) {
          const xyz = [i * cell, j * cell, k * cell], influence = weight ? weight(...xyz) : 1;
          if (!finite(influence) || influence < 0 || influence > 1) throw new RangeError('Sparse brush weights must be in [0, 1]');
          if (!influence) continue;
          const brush = sdf ? checked(sdf(...xyz)) : -1;
          const [key, index] = location(i, j, k), previous = map.get(key) ?? empty;
          const old = sculpting ? offsetEntry(previous.offset, index) : 0;
          let offset = old;
          if (sculpting) {
            const baseline = checked(base(...xyz)), value = baseline + old;
            const edited = operation==='reshape' ? transform(...xyz,value) :
              operation==='union' ? smoothMin(value,brush,smooth) : -smoothMin(-value,brush,smooth);
            const next = checked(edited - baseline);
            offset = Math.fround(checked(influence === 1 ? next : mix(old, next, influence)));
          }
          const m = influence >= .5 && brush <= 0 && material !== undefined ? material : entry(previous.material, index);
          const water = influence >= .5 && brush <= 0 && medium !== undefined ? medium : entry(previous.medium, index);
          if (offset === old && m === entry(previous.material, index) && water === entry(previous.medium, index)) continue;
          if (!touched.has(key)) {
            const unpack = (channel, Type) => channel != null && typeof channel === 'object' ?
              channel.slice() : new Type(length).fill(channel);
            touched.set(key, { offset: previous.offset, changedOffsets: false,
              material: unpack(previous.material, Array), medium: unpack(previous.medium, Array) });
          }
          const brick = touched.get(key);
          if (offset !== old) {
            if (!brick.changedOffsets) {
              const previousOffsets = brick.offset;
              brick.offset = typeof previousOffsets === 'number' ? new Float32Array(length).fill(previousOffsets)
                : previousOffsets instanceof Float32Array ? previousOffsets.slice() : readOffsets(previousOffsets);
              brick.changedOffsets = true;
            }
            brick.offset[index] = offset;
          }
          brick.material[index] = m;
          brick.medium[index] = water;
        }
        if (touched.size === 0) return result;
        const next = new Map(map);
        for (const [key, brick] of touched) publish(next, key, {
          offset: brick.changedOffsets ? storeOffsets(brick.offset) : brick.offset, material: compress(brick.material), medium: compress(brick.medium)
        });
        return snapshot(next);
      }
      function changesFrom(previous, {channel} = {}) {
        if (channel !== undefined && !channels.includes(channel)) throw new TypeError('Unknown sparse brick channel');
        if (previous === result) return [];
        const old = previous == null ? null : states.get(previous);
        if (previous != null && !old) throw new TypeError('Expected a sparse brick snapshot');
        const at = key => key.split('/').map(Number);
        if (old && (old.cell !== cell || old.brickSize !== brickSize))
          return freeze([...old.map.keys()].map(key => old.box(at(key))).concat([...map.keys()].map(key => box(at(key)))));
        const previousMap = old?.map ?? new Map();
        return freeze([...new Set([...previousMap.keys(), ...map.keys()])].sort().filter(key => {
          const a = previousMap.get(key) ?? empty, b = map.get(key) ?? empty;
          if (channel === undefined) return !equal(a,b);
          return channel === 'offset' ? !sameOffsets(a.offset,b.offset) : !sameChannel(a[channel],b[channel]);
        }).map(key => box(at(key))));
      }
      function sampleChangesFrom(previous, {channels: selected=channels} = {}) {
        if (!Array.isArray(selected) || Array.from(selected).some(name=>!channels.includes(name)) ||
            new Set(selected).size!==selected.length)
          throw new TypeError('Sample changes need a list of distinct sparse brick channels');
        if (previous===result) return [];
        const old=previous==null ? undefined : states.get(previous);
        if (previous!=null && old?.lineage!==lineage)
          throw new TypeError('Sample changes require snapshots from the same sparse field');
        const previousMap=old?.map ?? new Map(), resultRows=[];
        for (const key of [...new Set([...previousMap.keys(),...map.keys()])].sort()) {
          const a=previousMap.get(key) ?? empty, b=map.get(key) ?? empty;
          if (a===b) continue;
          const origin=key.split('/').map(n=>Number(n)*brickSize);
          for (const name of selected) {
            if (a[name] === b[name]) continue;
            const diff=name === 'offset' ? sampleDiff(readOffsets(a.offset),readOffsets(b.offset),origin)
              : sampleDiff(a[name],b[name],origin);
            if (diff) resultRows.push(Object.freeze({key,channel:name,...diff}));
          }
        }
        return Object.freeze(resultRows);
      }

      function sampleDiff(before,after,origin) {
        if (before===after) return;
        const dense=value=>value!==null && typeof value==='object';
        const all=!dense(before) && !dense(after), last=brickSize-1;
        const rows=all ? null : new Uint32Array(brickSize**2);
        const low=origin.map(()=>all ? 0 : last), high=origin.map(()=>all ? last : 0);
        let samples=all ? length : 0;
        if (rows) {
          for (let z=0,i=0;z<brickSize;z++) for (let y=0;y<brickSize;y++) for (let x=0;x<brickSize;x++,i++) {
            if (entry(before,i)===entry(after,i)) continue;
            rows[y+z*brickSize] |= 1<<x;
            samples++;
            if (x<low[0]) low[0]=x;
            if (y<low[1]) low[1]=y;
            if (z<low[2]) low[2]=z;
            if (x>high[0]) high[0]=x;
            if (y>high[1]) high[1]=y;
            if (z>high[2]) high[2]=z;
          }
        }
        if (!samples) return;
        const min=low.map((n,i)=>origin[i]+n), max=high.map((n,i)=>origin[i]+n);
        const lattice=freeze({min,max}), bounds=freeze({min:min.map(n=>n*cell),max:max.map(n=>n*cell)});
        return {samples,lattice,bounds,touches(box) {
          if (box.min.some((n,i)=>n>max[i] || box.max[i]<min[i])) return false;
          if (!rows) return true;
          const lo=box.min.map((n,i)=>Math.max(n,min[i])-origin[i]);
          const hi=box.max.map((n,i)=>Math.min(n,max[i])-origin[i]);
          const bits=(0xffffffff<<lo[0]) & (0xffffffff>>>(31-hi[0]));
          for (let z=lo[2];z<=hi[2];z++) for (let y=lo[1];y<=hi[1];y++)
            if (rows[y+z*brickSize]&bits) return true;
          return false;
        }};
      }

      let uniform = 0, sculpted = 0;
      const columns = new Set();
      for (const [key, brick] of map) {
        if (channels.every(c => brick[c] === null || typeof brick[c] !== 'object')) uniform++;
        if (brick.offset !== 0) {
          sculpted++;
          const [x, , z] = key.split('/');
          columns.add(x + '/' + z);
        }
      }
      function affectsColumn(x, z) {
        return affectsLatticeColumn(Math.floor(lattice(x)), Math.floor(lattice(z)));
      }
      function affectsLatticeColumn(i, k) {
        if (columns.size === 0) return false;
        const bx = Math.floor(i / brickSize), bz = Math.floor(k / brickSize);
        const nx = Math.floor((i + 1) / brickSize), nz = Math.floor((k + 1) / brickSize);
        return columns.has(bx + '/' + bz) || columns.has(nx + '/' + bz) ||
          columns.has(bx + '/' + nz) || columns.has(nx + '/' + nz);
      }
      result = Object.freeze({ cell, brickSize, distance, attributes, mediumField, setBrick, edit, changesFrom, sampleChangesFrom, affectsColumn,
        stats: freeze({ bricks: map.size, uniform, dense: map.size - uniform, sculpted }) });
      states.set(result, { map, cell, brickSize, box, lineage });
      return result;
    }
    return snapshot(new Map());
  }

  P.sparseBricks = Object.freeze({ create, createPool, isSnapshot: value => states.has(value),
    sharesBase: (a,b) => states.has(a) && states.get(a).lineage === states.get(b)?.lineage });
})(KIT);
