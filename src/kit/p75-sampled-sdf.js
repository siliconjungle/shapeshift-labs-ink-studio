/* Exact ray intersections with the trilinear surface of a sampled SDF. */
(function (K) {
  const G = K.procedural.geometry;
  const traces = new WeakMap();
  const boxUnitsPerCell = 32;
  const finiteXYZ = p => Array.isArray(p) && p.length === 3 && Array.from(p).every(Number.isFinite);
  const clamp = (n, low, high) => Math.max(low, Math.min(high, n));

  function earliestRoot(a, b, c, d, anyHit) {
    const tolerance = 32 * Number.EPSILON * Math.max(Math.abs(a), Math.abs(b), Math.abs(c), Math.abs(d));
    const value = t => ((d*t+c)*t+b)*t+a;
    let first = Infinity, second = Infinity;
    // Split the cubic into monotone pieces so a thin or tangent interval
    // can still hit when its two end points have the same sign.
    if (Math.abs(d) <= tolerance) {
      if (Math.abs(c) > tolerance) first = -b/(2*c);
    } else {
      const discriminant = c*c-3*d*b;
      if (discriminant >= 0) {
        const q = -c-(c < 0 ? -1 : 1)*Math.sqrt(discriminant);
        const x = q/(3*d), y = q ? b/q : x;
        first = Math.min(x,y);
        second = Math.max(x,y);
      }
    }
    let lower = 0, lowValue = a;
    for (let i = 0; i < 3; i++) {
      const upper = i === 0 ? first : i === 1 ? second : 1;
      if (upper <= lower || upper > 1) continue;
      const highValue = value(upper);
      if (Math.abs(lowValue) <= tolerance) return lower;
      if ((lowValue < 0) !== (highValue < 0)) {
        // Visibility uses the root's existence, so skip refining its depth.
        if (anyHit) return lower;
        let l = lower, r = upper;
        for (let j = 0; j < 32; j++) {
          const middle = (l+r)/2;
          if ((value(middle) < 0) === (lowValue < 0)) l = middle;
          else r = middle;
        }
        return (l+r)/2;
      }
      if (Math.abs(highValue) <= tolerance) return upper;
      lower = upper;
      lowValue = highValue;
    }
    return Infinity;
  }

  function cellRay(values, at, x, y, z, u, v, w, anyHit) {
    const a = values[at], b = values[at+1], c = values[at+2], d = values[at+3];
    const e = values[at+4], f = values[at+5], g = values[at+6], h = values[at+7];
    return earliestRoot(a+b*x+c*y+d*z+e*x*y+f*x*z+g*y*z+h*x*y*z,
      b*u+c*v+d*w+e*(x*v+y*u)+f*(x*w+z*u)+g*(y*w+z*v)+h*(u*y*z+v*x*z+w*x*y),
      e*u*v+f*u*w+g*v*w+h*(u*v*z+u*w*y+v*w*x), h*u*v*w, anyHit);
  }

  function faceTime(coordinate, origin, direction, inverse) {
    return Number.isFinite(inverse) ? (coordinate - origin) * inverse : (coordinate - origin) / direction;
  }

  function crossingInCell(coefficients, at, x, y, z, u, v, w, guard) {
    // Keep the witness inside the cell and require a sign change with slack.
    // Tangencies and lattice-face hits keep the usual solver.
    const x0=x+u*.03125,y0=y+v*.03125,z0=z+w*.03125;
    const x1=x+u*.96875,y1=y+v*.96875,z1=z+w*.96875;
    if (Math.min(x0,y0,z0,x1,y1,z1)<=guard || Math.max(x0,y0,z0,x1,y1,z1)>=1-guard) return false;
    const a=coefficients[at], b=coefficients[at+1], c=coefficients[at+2], d=coefficients[at+3];
    const e=coefficients[at+4], f=coefficients[at+5], g=coefficients[at+6], h=coefficients[at+7];
    const lo=a+b*x0+c*y0+d*z0+e*x0*y0+f*x0*z0+g*y0*z0+h*x0*y0*z0;
    const hi=a+b*x1+c*y1+d*z1+e*x1*y1+f*x1*z1+g*y1*z1+h*x1*y1*z1;
    const margin=(8*guard+1e-13)*(Math.abs(a)+Math.abs(b)+Math.abs(c)+Math.abs(d)+Math.abs(e)+Math.abs(f)+Math.abs(g)+Math.abs(h));
    return lo < -margin && hi > margin || hi < -margin && lo > margin;
  }

  function assignBrickSpans(bricks, width, height, depth) {
    const levels = [{ occupancy:bricks, width, height, depth }];
    // A byte stores aligned region widths up to 128 cells.
    while (levels.length<6 && (width>1 || height>1 || depth>1)) {
      const child = levels.at(-1);
      width = (width+1)>>1;
      height = (height+1)>>1;
      depth = (depth+1)>>1;
      const occupancy = new Uint8Array(width*height*depth);
      for (let z=0,i=0;z<child.depth;z++) for (let y=0;y<child.height;y++) for (let x=0;x<child.width;x++,i++) {
        if (child.occupancy[i]) occupancy[(x>>1)+width*((y>>1)+height*(z>>1))] = 1;
      }
      levels.push({occupancy,width,height,depth});
    }
    // Store the largest empty ancestor at each brick. The ray loop reads
    // one byte to choose between a surface cell and an empty region.
    for (let level=levels.length-1;level>=0;level--) {
      const current = levels[level], parent = levels[level+1], span = 4<<level;
      const { occupancy, width, height, depth } = current;
      for (let z=0,i=0;z<depth;z++) for (let y=0;y<height;y++) for (let x=0;x<width;x++,i++) {
        if (occupancy[i]) continue;
        const above = parent && parent.occupancy[(x>>1)+parent.width*((y>>1)+parent.height*(z>>1))];
        occupancy[i] = above>1 ? above : span;
      }
    }
  }

  function sampledSDF({ origin, spacing, shape, values } = {}) {
    const step = typeof spacing === 'number' ? [spacing, spacing, spacing] : spacing;
    if (!finiteXYZ(origin) || !finiteXYZ(step) || step.some(n=>n<1e-6) || !finiteXYZ(shape) ||
        shape.some(n=>!Number.isSafeInteger(n)||n<2||n>513) ||
        shape.reduce((a,b)=>a*b,1)>2000000 || values?.length !== shape.reduce((a,b)=>a*b,1))
      throw new TypeError('Sampled SDF needs bounded XYZ axes and one distance per lattice point');
    const data = Float64Array.from(values);
    if (!data.every(value=>Number.isFinite(Math.fround(value))))
      throw new RangeError('Sampled SDF distances must fit the finite float32 range');
    const lo = origin.slice(), [sx,sy,sz] = step, [nx,ny,nz] = shape.map(n=>n-1);
    const pitch = nx+1, plane = pitch*(ny+1);
    const hi = lo.map((n,i)=>n+(shape[i]-1)*step[i]);
    if (hi.some((n,i)=>!Number.isFinite(n)||n<=lo[i]))
      throw new RangeError('Sampled SDF extent is not representable');
    const bounds = Object.freeze({min:Object.freeze(lo), max:Object.freeze(hi)});
    const base = (x,y,z) => x+y*pitch+z*plane;
    const mix = (a,b,t) => a+(b-a)*t;
    function sample(x,y,z) {
      const px = clamp((x-lo[0])/sx,0,nx), py = clamp((y-lo[1])/sy,0,ny), pz = clamp((z-lo[2])/sz,0,nz);
      const i = Math.min(Math.floor(px),nx-1), j = Math.min(Math.floor(py),ny-1), k = Math.min(Math.floor(pz),nz-1);
      const u = px-i, v = py-j, w = pz-k, p = base(i,j,k);
      return mix(mix(mix(data[p],data[p+1],u),mix(data[p+pitch],data[p+pitch+1],u),v),
        mix(mix(data[p+plane],data[p+plane+1],u),mix(data[p+plane+pitch],data[p+plane+pitch+1],u),v),w);
    }
    function differences(x,y,z,epsilon) {
      const u=(x-lo[0])/sx,v=(y-lo[1])/sy,w=(z-lo[2])/sz;
      const i=Math.floor(u),j=Math.floor(v),k=Math.floor(w);
      const a=u-i,b=v-j,c=w-k;
      if (i<0 || i>=nx || j<0 || j>=ny || k<0 || k>=nz ||
          Math.min(a,1-a)*sx<=epsilon || Math.min(b,1-b)*sy<=epsilon || Math.min(c,1-c)*sz<=epsilon)
        return [sample(x+epsilon,y,z)-sample(x-epsilon,y,z),
          sample(x,y+epsilon,z)-sample(x,y-epsilon,z), sample(x,y,z+epsilon)-sample(x,y,z-epsilon)];
      const p=base(i,j,k), s=data[p], tx=data[p+1], ty=data[p+pitch], tz=data[p+plane];
      const xy=data[p+pitch+1], xz=data[p+plane+1], yz=data[p+plane+pitch], xyz=data[p+plane+pitch+1];
      // Within a single cell, trilinear interpolation is linear along
      // each axis, so its centered finite difference is exact.
      return [mix(mix(tx-s,xy-ty,b),mix(xz-tz,xyz-yz,b),c)*(2*epsilon/sx),
        mix(mix(ty-s,xy-tx,a),mix(yz-tz,xyz-xz,a),c)*(2*epsilon/sy),
        mix(mix(tz-s,xz-tx,a),mix(yz-ty,xyz-xy,a),b)*(2*epsilon/sz)];
    }

    const bx = Math.ceil(nx/4), by = Math.ceil(ny/4);
    let index;
    function prepare() {
      const locations = new Uint32Array(nx*ny*nz);
      const bricks = new Uint8Array(bx*by*Math.ceil(nz/4));
      let count = 0, magnitude = 0;
      for (let z=0,i=0;z<nz;z++) for (let y=0;y<ny;y++) for (let x=0;x<nx;x++,i++) {
        const p = base(x,y,z);
        const a = data[p], b = data[p+1], c = data[p+pitch], d = data[p+plane];
        const e = data[p+pitch+1], f = data[p+plane+1], g = data[p+plane+pitch], h = data[p+plane+pitch+1];
        const minimum = Math.min(a,b,c,d,e,f,g,h);
        if (minimum>0) continue;
        const maximum = Math.max(a,b,c,d,e,f,g,h);
        if (maximum<0) continue;
        magnitude = Math.max(magnitude,-minimum,maximum);
        bricks[(x>>2)+bx*((y>>2)+by*(z>>2))] = 1;
        locations[i] = ++count;
      }
      const coefficients = new Float64Array(count*8);
      for (let z=0,i=0;z<nz;z++) for (let y=0;y<ny;y++) for (let x=0;x<nx;x++,i++) {
        if (!locations[i]) continue;
        const p = base(x,y,z);
        const a = data[p], dx = data[p+1]-a, dy = data[p+pitch]-a, dz = data[p+plane]-a;
        const xy = data[p+pitch+1]-a-dx-dy, xz = data[p+plane+1]-a-dx-dz, yz = data[p+plane+pitch]-a-dy-dz;
        coefficients.set([a,dx,dy,dz,xy,xz,yz,data[p+plane+pitch+1]-a-dx-dy-dz-xy-xz-yz],(locations[i]-1)*8);
      }
      assignBrickSpans(bricks,bx,by,Math.ceil(nz/4));
      return { locations, bricks, coefficients, magnitude };
    }

    function locate(p,n,d) {
      return clamp(d<0 ? Math.ceil(p)-1 : Math.floor(p),0,n-1);
    }
    // A bilinear slice takes its extrema at lattice samples. Walk inward
    // to the first slice that can contain a zero, then check the crossings
    // along the lattice edges between those two slices.
    function surfaceEdge(start, stride, length, uStride, width, vStride, height, guard) {
      const negative = data[start]<0, limit = negative ? -guard : guard;
      for (let v=0;v<=height;v++) for (let u=0,p=start+v*vStride;u<=width;u++,p+=uStride) {
        const value = data[p];
        if (negative ? value>=limit : value<=limit) return 0;
      }
      for (let i=1;i<=length;i++) {
        let first = Infinity;
        for (let v=0;v<=height;v++) for (let u=0,p=start+i*stride+v*vStride;u<=width;u++,p+=uStride) {
          const value = data[p];
          if (negative ? value<limit : value>limit) continue;
          const from = data[p-stride];
          first = Math.min(first,(from-limit)/(from-value));
        }
        if (first<Infinity) return Math.max(0,Math.floor((i-1+first)*boxUnitsPerCell-1e-10));
      }
      return 0;
    }

    let surfaceBoxes;
    function prepareSurfaceBoxes(bricks, magnitude) {
      // Enclose values within the root solver's floating-point tolerance.
      const guard = magnitude * 2**-39;
      const boxes = new Uint8Array(bricks.length*6);
      for (let z=0;z<nz;z+=4) for (let y=0;y<ny;y+=4) for (let x=0;x<nx;x+=4) {
        const brick = (x>>2)+bx*((y>>2)+by*(z>>2));
        if (bricks[brick]!==1) continue;
        const w = Math.min(4,nx-x), h = Math.min(4,ny-y), d = Math.min(4,nz-z);
        const p = base(x,y,z), at = brick*6;
        boxes[at] = surfaceEdge(p,1,w,pitch,h,plane,d,guard);
        boxes[at+1] = surfaceEdge(p,pitch,h,1,w,plane,d,guard);
        boxes[at+2] = surfaceEdge(p,plane,d,1,w,pitch,h,guard);
        boxes[at+3] = w*boxUnitsPerCell-surfaceEdge(p+w,-1,w,pitch,h,plane,d,guard);
        boxes[at+4] = h*boxUnitsPerCell-surfaceEdge(p+h*pitch,-pitch,h,1,w,plane,d,guard);
        boxes[at+5] = d*boxUnitsPerCell-surfaceEdge(p+d*plane,-plane,d,1,w,pitch,h,guard);
      }
      return boxes;
    }

    function tileRanges(view,focal,width,height) {
      const { bricks, magnitude } = index ??= prepare();
      const boxes = surfaceBoxes ??= prepareSurfaceBoxes(bricks,magnitude);
      const { view: m, pose: { eye }, ortho } = view;
      const toRay = K.M.inv([m[0],m[1],m[2],m[4],m[5],m[6],m[8],m[9],m[10]]);
      const dx = -toRay[6], dy = -toRay[7], dz = -toRay[8];
      const cameraX = toRay.slice(0,3).map(Math.abs), cameraY = toRay.slice(3,6).map(Math.abs);
      const cols = Math.ceil(width/8), rows = Math.ceil(height/8);
      const near = new Float64Array(cols*rows).fill(Infinity), far = new Float64Array(cols*rows).fill(-Infinity);
      for (let z=0;z<nz;z+=4) for (let y=0;y<ny;y+=4) for (let x=0;x<nx;x+=4) {
        const brick = (x>>2)+bx*((y>>2)+by*(z>>2));
        if (bricks[brick]!==1) continue;
        const at = brick*6;
        const x0 = x+boxes[at]/boxUnitsPerCell, y0 = y+boxes[at+1]/boxUnitsPerCell, z0 = z+boxes[at+2]/boxUnitsPerCell;
        const x1 = x+boxes[at+3]/boxUnitsPerCell, y1 = y+boxes[at+4]/boxUnitsPerCell, z1 = z+boxes[at+5]/boxUnitsPerCell;
        // Include complete cells at both ends of each trace interval.
        const ax = lo[0]+Math.max(x,Math.ceil(x0)-1)*sx-eye[0];
        const ay = lo[1]+Math.max(y,Math.ceil(y0)-1)*sy-eye[1];
        const az = lo[2]+Math.max(z,Math.ceil(z0)-1)*sz-eye[2];
        const ex = lo[0]+Math.min(nx,x+4,Math.floor(x1)+1)*sx-eye[0];
        const ey = lo[1]+Math.min(ny,y+4,Math.floor(y1)+1)*sy-eye[1];
        const ez = lo[2]+Math.min(nz,z+4,Math.floor(z1)+1)*sz-eye[2];
        const low = dx*(dx<0?ex:ax)+dy*(dy<0?ey:ay)+dz*(dz<0?ez:az);
        const high = dx*(dx<0?ax:ex)+dy*(dy<0?ay:ey)+dz*(dz<0?az:ez);
        if (!ortho && low<=1e-6) return;
        let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
        if (ortho) {
          const [u,v] = K.M.app(toRay,[lo[0]+(x0+x1)*.5*sx-eye[0],
            lo[1]+(y0+y1)*.5*sy-eye[1],lo[2]+(z0+z1)*.5*sz-eye[2]]);
          const hx = (x1-x0)*.5*sx, hy = (y1-y0)*.5*sy, hz = (z1-z0)*.5*sz;
          const hw = cameraX[0]*hx+cameraX[1]*hy+cameraX[2]*hz;
          const hh = cameraY[0]*hx+cameraY[1]*hy+cameraY[2]*hz;
          left = width/2+(u-hw)*focal; right = width/2+(u+hw)*focal;
          top = height/2-(v+hh)*focal; bottom = height/2-(v-hh)*focal;
        } else {
          for (let corner=0;corner<8;corner++) {
            const [u,v,w] = K.M.app(toRay,[lo[0]+(corner&1?x1:x0)*sx-eye[0],
              lo[1]+(corner&2?y1:y0)*sy-eye[1],lo[2]+(corner&4?z1:z0)*sz-eye[2]]);
            const depth = -w;
            const scale = focal/depth, px = width/2+u*scale, py = height/2-v*scale;
            left = Math.min(left,px); right = Math.max(right,px); top = Math.min(top,py); bottom = Math.max(bottom,py);
          }
        }
        const firstCol = Math.max(0,Math.floor((left-1)/8)), lastCol = Math.min(cols-1,Math.floor((right+1)/8));
        const firstRow = Math.max(0,Math.floor((top-1)/8)), lastRow = Math.min(rows-1,Math.floor((bottom+1)/8));
        const margin = 1e-10*Math.max(1,Math.abs(low),Math.abs(high));
        for (let j=firstRow;j<=lastRow;j++) for (let i=firstCol;i<=lastCol;i++) {
          const at = i+j*cols;
          near[at] = Math.min(near[at],low-margin);
          far[at] = Math.max(far[at],high+margin);
        }
      }
      return { cols, near, far };
    }
    function trace(origin,direction,start,end,anyHit,hint) {
      for (let i=0;i<3;i++) {
        const axis = direction[i], from = origin[i];
        if (!axis) {
          if (from<lo[i] || from>hi[i]) return Infinity;
          continue;
        }
        const a = (lo[i]-from)/axis, b = (hi[i]-from)/axis;
        start = Math.max(start,Math.min(a,b));
        end = Math.min(end,Math.max(a,b));
        if (start>end) return Infinity;
      }
      const { locations, bricks, coefficients } = index ??= prepare();
      const ox = (origin[0]-lo[0])/sx, oy = (origin[1]-lo[1])/sy, oz = (origin[2]-lo[2])/sz;
      const dx = direction[0]/sx, dy = direction[1]/sy, dz = direction[2]/sz;
      const rx = 1/dx, ry = 1/dy, rz = 1/dz;
      const px = Number(dx>0), py = Number(dy>0), pz = Number(dz>0);
      // A verified occluder answers a visibility query regardless of its
      // depth. A nearest-hit query still has to visit all earlier cells.
      if (anyHit && hint?.cell >= 0) {
        const { cell } = hint;
        const x=cell%nx, y=Math.floor(cell/nx)%ny, z=Math.floor(cell/(nx*ny));
        const entry=Math.max(start, dx ? faceTime(x+1-px,ox,dx,rx) : -Infinity,
          dy ? faceTime(y+1-py,oy,dy,ry) : -Infinity, dz ? faceTime(z+1-pz,oz,dz,rz) : -Infinity);
        const exit=Math.min(end, dx ? faceTime(x+px,ox,dx,rx) : Infinity,
          dy ? faceTime(y+py,oy,dy,ry) : Infinity, dz ? faceTime(z+pz,oz,dz,rz) : Infinity);
        const length=exit-entry, at=locations[cell];
        if (at && length>0) {
          const guard=1e-12*(1+Math.abs(ox)+Math.abs(oy)+Math.abs(oz)+
            (Math.abs(dx)+Math.abs(dy)+Math.abs(dz))*Math.max(Math.abs(entry),Math.abs(exit)));
          if (crossingInCell(coefficients,(at-1)*8,ox+dx*entry-x,oy+dy*entry-y,oz+dz*entry-z,
            dx*length,dy*length,dz*length,guard)) return entry;
        }
      }
      let t = start;
      let x = locate(ox+dx*t,nx,dx), y = locate(oy+dy*t,ny,dy), z = locate(oz+dz*t,nz,dz);
      while (x>=0 && x<nx && y>=0 && y<ny && z>=0 && z<nz) {
        const span = bricks[(x>>2)+bx*((y>>2)+by*(z>>2))], skip = span!==1;
        const xx = Math.min(nx,skip ? (x & -span)+span*px : x+px);
        const yy = Math.min(ny,skip ? (y & -span)+span*py : y+py);
        const zz = Math.min(nz,skip ? (z & -span)+span*pz : z+pz);
        const tx = dx ? Number.isFinite(rx) ? (xx-ox)*rx : (xx-ox)/dx : Infinity;
        const ty = dy ? Number.isFinite(ry) ? (yy-oy)*ry : (yy-oy)/dy : Infinity;
        const tz = dz ? Number.isFinite(rz) ? (zz-oz)*rz : (zz-oz)/dz : Infinity;
        const next = Math.min(end, tx, ty, tz);
        const at = skip ? 0 : locations[x+nx*(y+ny*z)];
        if (at && next>=t) {
          const length = next-t;
          const root = cellRay(coefficients,(at-1)*8,ox+dx*t-x,oy+dy*t-y,oz+dz*t-z,dx*length,dy*length,dz*length,anyHit);
          if (Number.isFinite(root)) {
            if (anyHit && hint) hint.cell = x+nx*(y+ny*z);
            return t+length*root;
          }
        }
        if (next>=end) break;
        t = Math.max(t,next);
        // Cross the integer face explicitly. At a corner, advance all
        // coincident axes so a zero-width cell cannot stall traversal.
        if (skip || tx===next) x = tx===next ? xx+px-1 : locate(ox+dx*t,nx,dx);
        if (skip || ty===next) y = ty===next ? yy+py-1 : locate(oy+dy*t,ny,dy);
        if (skip || tz===next) z = tz===next ? zz+pz-1 : locate(oz+dz*t,nz,dz);
      }
      if (anyHit && hint) hint.cell = -1;
      return Infinity;
    }
    function raycast({ origin: from, direction, maxDistance = 100 } = {}) {
      const length = finiteXYZ(direction) ? Math.hypot(...direction) : NaN;
      if (!finiteXYZ(from) || !(length>0) || !Number.isFinite(length) || !(maxDistance>0) || !Number.isFinite(maxDistance))
        throw new TypeError('Sampled SDF ray needs finite XYZ, a nonzero direction and a positive distance');
      const axis = direction.map(n=>n/length), distance = trace(from,axis,0,maxDistance);
      return Number.isFinite(distance) ? { distance, point: from.map((n,i)=>n+axis[i]*distance) } : null;
    }
    const field = Object.freeze({ bounds, sample, raycast });
    traces.set(field,{trace,differences,tileRanges});
    return field;
  }
  G.sampledSDF = sampledSDF;
  Object.defineProperty(G,'sampledSDFTrace',{value:source=>traces.get(source)});
})(KIT);
