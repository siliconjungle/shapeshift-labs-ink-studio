const assert = require('node:assert/strict');
const { test } = require('node:test');
const ink = require('..');

const { KIT: K, makeBuilder } = ink.load();
const bake = K.procedural.sampling.bakeSurfacePaint;

function foldedSurface() {
  const positions = [], indices = [];
  const rows = 7, columns = 9;
  for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) {
    const u = x * .13, v = y * .13;
    positions.push(Math.min(u, .52), v, Math.max(u - .52, 0));
  }
  for (let y = 0; y < rows - 1; y++) for (let x = 0; x < columns - 1; x++) {
    const a = y * columns + x, b = a + columns;
    indices.push(a, a + 1, b, a + 1, b + 1, b);
  }
  // A second sheet sits near the fold but shares no edge with it.
  const sheet = positions.length / 3;
  positions.push(.535,.26,.06, .535,.4,.06, .535,.26,.3);
  indices.push(sheet, sheet + 1, sheet + 2);
  const anchor = 3 * columns + 3;
  const offset = indices.indexOf(anchor);
  const weights = [0, 0, 0];
  weights[offset % 3] = 1;
  return {
    geometry: { positions, indices }, columns, sheet,
    mark: { triangle: Math.floor(offset / 3), weights, direction: [1,0,0], sigma: [.27,.073], color: 0x437850 },
  };
}

function value(result, geometry, vertex) {
  const i = geometry.indices.indexOf(vertex);
  assert(i >= 0);
  return Array.from(result.cornerTints.subarray(i*4, i*4+4));
}

test('anisotropic pigment wraps a connected fold and leaves a nearby separate sheet clear', () => {
  const { geometry, columns, sheet, mark } = foldedSurface();
  const baked = bake(geometry, [mark]);
  assert.equal(baked.tintBlend, 'alpha-blend');
  assert.equal(baked.cornerTints.length, geometry.indices.length * 4);
  assert.equal(value(baked, geometry, 3*columns+3)[3], 1);
  assert(value(baked, geometry, 3*columns+6)[3] > .25, 'the long axis follows the folded edge');
  assert(value(baked, geometry, 5*columns+3)[3] < .04, 'the short axis falls off across the mark');
  for (let i = sheet; i < sheet + 3; i++) assert.deepEqual(value(baked, geometry, i), [0,0,0,0]);
  geometry.indices.forEach((vertex, i) => {
    assert.deepEqual(Array.from(baked.cornerTints.subarray(i*4,i*4+4)), value(baked,geometry,vertex));
  });
  assert.deepEqual(bake(geometry, [mark]), baked);
});

test('paint composites in stroke order and validates the source and work budget', () => {
  const { geometry, columns, mark } = foldedSurface();
  const back = { ...mark, color: 0xff0000, opacity: .5 };
  const front = { ...mark, color: 0x0000ff, opacity: .5 };
  const anchor = 3*columns+3;
  assert.deepEqual(value(bake(geometry,[back,front]),geometry,anchor),[.25,0,.5,.75]);
  assert.deepEqual(value(bake(geometry,[front,back]),geometry,anchor),[.5,0,.25,.75]);
  assert(bake(geometry,[]).cornerTints.every(n=>n===0));
  assert.throws(()=>bake(geometry,[{...mark,weights:[1,1,0]}]),/barycentric/);
  assert.throws(()=>bake(geometry,[{...mark,sigma:[.1,0]}]),/sigma/);
  assert.throws(()=>bake({...geometry,indices:[0,1,999999]},[mark]),/indices/);
  assert.throws(()=>bake(geometry,[mark],{maxTraversals:1}),/traversal budget/);
});

test('baked pigment uses existing mesh rendering and preserves native surface passes', () => {
  const { geometry, mark } = foldedSurface();
  const mesh = {
    id:'limestone',...geometry,uvs:new Float32Array(geometry.positions.length/3*2),
    materials:[{id:'stone',color:0xc3b090}],
  };
  function render(description) {
    const world=makeBuilder(1).finish({ meshes:[K.sceneMeshes.create(description)],dither:0,
      cam:{ target:[.26,.39,0],dist:2.6,yaw:.2,pitch:.1,ortho:true } });
    return ink.render(world,{w:96,h:72,px:1,raw:true,passes:['opaque-surface']});
  }
  const before=render(mesh), painted=render({...mesh,...bake(geometry,[mark])});
  for (const pass of ['depth','coverage','surfaceCoverage','geometricNormal','objectId','materialId'])
    assert.deepEqual(painted.passes[pass],before.passes[pass],pass);
  assert(painted.rgb.some((n,i)=>n!==before.rgb[i]));
});
