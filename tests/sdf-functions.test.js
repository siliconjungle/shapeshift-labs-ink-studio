const assert = require('node:assert/strict');
const test = require('node:test');
const Ink = require('..');
const P = Ink.load().KIT.procedural;
const A = P.sceneGraph;
const { graph } = require('../examples/sdf-functions/moonlock.cjs');

const ref = (node, port = 'value') => ({ node, port });
const node = (op, inputs) => ({ op, inputs });
const near = (a, b) => assert(Math.abs(a - b) < 1e-9, `${a} differs from ${b}`);
const labels = (values, table) => new Set(Array.from(values, value => table[value]));

test('primitive sockets, rotated bounds and scaled distance work within declared functions', () => {
  const fn = {
    result: 'field',
    inputs: { radius: 'number' },
    nodes: {
      cylinder: node('sdf.primitive', { kind: 'cylinder', radius: { input: 'radius' }, length: 2 }),
      rotate: node('sdf.transform', { source: ref('cylinder'), position: [4, 3, 0],
        rotation: [0, 0, Math.PI / 2], scale: [2, 2, 2] })
    },
    outputs: { result: ref('rotate') }
  };
  const group = P.graph.group(fn);
  assert.equal(group.outputs.result.type, 'field');
  const runner = P.graph.create({
    nodes: {
      shape: node('makeShape', { radius: .5 }),
      bounds: node('sdf.bounds', { source: ref('shape', 'result') }),
      point: node('sdf.sample', { source: ref('shape', 'result'), position: [6.3, 4.4, 0] })
    },
    outputs: { center: ref('bounds', 'center'), size: ref('bounds'), value: ref('point') }
  }, { groups: { makeShape: group } });
  const { center, size, value } = runner.evaluate().outputs;
  assert.deepEqual(center, [4, 3, 0]);
  near(size[0], 4.008);
  near(size[1], 2.004);
  near(value, .5);
  assert.throws(() => P.graph.create({
    nodes: { shape: node('sdf.primitive', { kind: 'sphere', length: 1 }) }, outputs: { value: ref('shape') }
  }), /Unknown socket shape.length/);
});

test('finite off-center repeats, mirrors, and subtraction preserve deterministic ownership', () => {
  const red = [1, .1, 0], blue = [0, .2, 1];
  const ball = A.tagSDF(A.shape('sphere', { radius: .4, center: [1.2, 0, 0] }),
    { objectId: 'body', materialId: 'red', color: red });
  const copies = A.repeatSDF(ball, { count: [3, 1, 1], spacing: [1, 1, 1], center: [0, 0, 0], idPrefix: 'ball' });
  near(copies(.2, 0, 0), -.4);
  near(copies(1.2, 0, 0), -.4);
  assert.equal(A.sdfTags(copies)(2.2, 0, 0).objectId, 'ball/2/0/0');
  const mirrored = A.symmetrySDF(copies, { axis: 'x', plane: -.3 });
  near(mirrored(-1.8, 0, 0), -.4);
  assert.deepEqual(A.sdfTags(mirrored)(-1.8, 0, 0), { objectId: 'ball/1/0/0', materialId: 'red', color: red });

  const tool = A.tagSDF(A.shape('sphere', { radius: .25, center: [1.4, 0, 0] }),
    { objectId: 'tool', materialId: 'blue', color: blue });
  const cut = A.combineSDF([ball, tool], { operation: 'subtract' });
  near(cut(1.15, 0, 0), 0);
  assert.deepEqual(A.sdfTags(cut)(1.15, 0, 0), { objectId: 'body', materialId: 'blue', color: blue });
  assert.deepEqual(A.sdfTags(cut)(.8, 0, 0), { objectId: 'body', materialId: 'red', color: red });
  assert.deepEqual(A.sdfTags(A.tagSDF(cut, { objectId: 'master' }))(1.15, 0, 0),
    { objectId: 'master', materialId: 'blue', color: blue });
  const empty = A.combineSDF([ball, A.shape('sphere', { radius: .2, center: [-4, 0, 0] })], { operation: 'intersection' });
  assert(empty(0, 0, 0) > 0);
  assert.throws(() => A.repeatSDF(ball, { count: [32, 32, 1], spacing: [1, 1, 1], center: [0, 0, 0] }), /256 copies/);
});

test('compiled CSG bricks preserve exact distances, tied cut materials and octree output', () => {
  const half = [2.5, 1.2, .65];
  const body = A.tagSDF(A.shape('box', { half, round: .1 }),
    { objectId: 'plate', materialId: 'iron' });
  const cutter = A.shape('sphere', { radius: .27 });
  const cut = materialId => A.repeatSDF(A.tagSDF(cutter, { materialId }),
    { count: [9, 1, 1], spacing: [.53, 1, 1] });
  const holes = A.combineSDF([body, cut('gold'), cut('red')], { operation: 'subtract' });
  const model = A.combineSDF([holes, A.shape('box', { half: [2.35, 1.15, .6] })], { operation: 'intersection' });
  const source = A.transformSDF(model, { scale: [-1.15, .85, 1.9], rotation: [0, .34, .11] });
  let foreignCalls = 0;
  const sentinel = A.boundSDF(() => { foreignCalls++; return 1e6; }, source.bounds);
  const control = A.combineSDF([source, sentinel]);
  const sample = A.sdfSampler(source), read = A.sdfTags(source), ordinaryRead = A.sdfTags(control);
  for (let i = 0; i < 16; i++) {
    assert.equal(sample(0, 0, 0), source(0, 0, 0));
    assert.deepEqual(read(0, 0, 0), { objectId: 'plate', materialId: 'gold', color: null });
  }
  // A field and its cached brackets own the dimensions they were built with.
  half[0] = .2;
  assert(body(1, 0, 0) < 0);
  for (let i = 0; i < 20; i++) {
    const center = source.bounds.min.map((min, axis) =>
      min + (source.bounds.max[axis] - min) * (.5 + .49 * Math.sin((i + 1) * (axis + 1) * 1.12)));
    for (let j = 0; j < 13; j++) {
      const point = center.map((k, axis) => k + .003 * Math.cos(j * (axis + 1)));
      assert.equal(sample(...point), source(...point));
      assert.deepEqual(read(...point), ordinaryRead(...point));
    }
  }
  assert.equal(foreignCalls, 20 * 13);

  const geometry = P.geometry;
  const options = { minDepth: 2, maxDepth: 4 };
  const accelerated = geometry.adaptiveSurface(source, source.bounds, options);
  const original = geometry.adaptiveSurface((x, y, z) => source(x, y, z), source.bounds, options);
  assert(accelerated.triangles.length > 0);
  for (const key of ['points', 'normals', 'triangles', 'work']) assert.deepEqual(accelerated[key], original[key]);
  assert.deepEqual(accelerated.tree.work, original.tree.work);
});

test('native CSG shares repeated geometry and keeps the first material in a tie', () => {
  const solid = A.transformSDF(A.shape('box', { half: [.7, .6, .5], round: .1 }),
    { position: [.2, 0, .1], scale: [-1, .9, 1.1], rotation: [0, .25, 0] });
  const painted = id => A.tagSDF(solid, { objectId: 'block', materialId: id });
  const first = painted('first'), second = painted('second');
  const detail = A.shape('sphere', { center: [3, 0, 0], radius: .4 });
  const nested = A.combineSDF([A.combineSDF([first, detail]), second]);
  const clip = A.combineSDF([A.combineSDF([first, second], { operation: 'intersection' }),
    second], { operation: 'intersection' });
  for (const model of [nested, clip]) {
    const read = A.sdfTags(model);
    for (const z of [-.5, 0, .5]) {
      assert.equal(read(.2, 0, z).materialId, 'first');
      assert.equal(model(.2, 0, z), solid(.2, 0, z));
    }
    assert(A.sdfTagCatalog([model]).materials.includes('second'));
  }

  const body = A.tagSDF(A.shape('box', { half: [2, 2, 2] }), { objectId: 'plate', materialId: 'body' });
  const cut = A.combineSDF([body, first, second], { operation: 'subtract' });
  assert.deepEqual(A.sdfTags(cut)(.2, 0, .1), { objectId: 'plate', materialId: 'first', color: null });
  assert.equal(cut(.2, 0, .1), -solid(.2, 0, .1));

  let calls = 0;
  const custom = A.boundSDF(() => -(++calls), solid.bounds);
  assert.equal(A.combineSDF([A.combineSDF([custom, custom]), custom])(.2, 0, 0), -3);
  assert.equal(calls, 3);
});

test('native CSG batches preserve signed distances, cut geometry and painted splats', () => {
  const stone = A.tagSDF(A.shape('box', { half: [.21, .31, .2], round: .05 }),
    { materialId: 'stone' });
  const cutter = A.tagSDF(A.shape('sphere', { radius: .17, center: [0, .21, 0] }), { materialId: 'cut' });
  const source = A.transformSDF(A.repeatSDF(A.combineSDF([stone, cutter], { operation: 'subtract' }),
    { count: [5, 1, 3], spacing: [.52, 1, .51] }), { rotation: [.1, .2, -.03], scale: [-1, .95, 1.2] });
  const scalar = (x, y, z) => source(x, y, z);
  const { geometry, sparseBricks, brickMeshes } = P;
  assert.equal(geometry.sdfSampling.grid(scalar), undefined);
  assert.equal(typeof geometry.sdfSampling.grid(source).fill, 'function');
  const grid = { cell: .084, iso: .015, captureField: true };
  const packed = geometry.dualContour(source, source.bounds, grid);
  const plain = geometry.dualContour(scalar, source.bounds, grid);
  assert(packed.triangles.length > 0);
  assert.deepEqual(packed.fieldSamples(), plain.fieldSamples());
  for (const key of ['points', 'normals', 'triangles', 'work']) assert.deepEqual(packed[key], plain[key]);

  const read = A.sdfTags(source);
  const bake = base => {
    const bricks = sparseBricks.create({ cell: .105, brickSize: 6, base });
    const surface = brickMeshes.create({ bricks, bounds: source.bounds, objectId: 'tile',
      materials: [{ id: 'stone', color: 0x665844 }, { id: 'cut', color: 0xad7160 }, { id: 'stamp', color: 0x374a67 }],
      materialAt: (x, y, z) => read(x, y, z).materialId || 'stone', derived: { splats: true } });
    return surface.edit({ operation: 'subtract', bounds: { min: [-.34, -.39, -.34], max: [.34, .39, .34] },
      sdf: (x, y, z) => Math.hypot(x - .04, y, z) - .18, material: 'stamp' });
  };
  const updated = bake(source), reference = bake(scalar);
  assert(updated.work.changed.length > 0);
  assert.deepEqual(updated.work, reference.work);
  for (const [i, chunk] of updated.chunks.entries()) {
    for (const key of ['positions', 'indices', 'faceMaterials']) assert.deepEqual(chunk[key], reference.chunks[i][key]);
  }
  const world = brickMeshes.splatWorld(updated);
  assert(world.count > 0);
  assert.deepEqual(world.data, brickMeshes.splatWorld(reference).data);
});

test('saved material sends one field to the renderer, pigment scatter and the ID slice stack', () => {
  const material = JSON.parse(JSON.stringify(Ink.openMaterialGraph(graph(), { id: 'sdf-functions-test' })));
  const runner = Ink.createGraphProject(material);
  const { outputs: first } = runner.run();
  const { passes } = first.frame;
  assert(labels(passes.objectId, passes.objects).has('waxingMoon'));
  assert(labels(passes.materialId, passes.materials).has('cut'));
  assert(labels(first.scatterMaterials.raster.data, first.scatterLayout.materials).has('gold'));
  assert(first.sliceMaterials.some(layer => labels(layer.data, first.sliceLayout.materials).has('gem')));
  assert(first.tile.data.some((n, i) => i % 4 === 3 && n === 255));
  assert.equal(runner.describeSubgraph({ node: 'lock' }).outputs.result.type, 'field');

  const { outputs: turned } = runner.run({ inputs: { yaw: 120 } });
  assert.notDeepEqual(turned.orbit.data, first.orbit.data);
  assert.deepEqual(turned.frame.passes.materials, passes.materials);
  assert.deepEqual(turned.tile.data, first.tile.data);
  assert.deepEqual(turned.slices, first.slices);
  const { outputs: edited } = runner.run({ inputs: { cut: .5, rivets: 1 } });
  assert.notDeepEqual(edited.orbit.data, first.orbit.data);
  assert.notDeepEqual(edited.tile.data, first.tile.data);
  assert.notDeepEqual(edited.slices, first.slices);
  assert(edited.frame.passes.objects.includes('fastener/0/0/0'));
  assert(!edited.frame.passes.objects.includes('fastener/1/0/0'));
});

test('typed field arguments and point queries in a reusable group read the current time', () => {
  const source = A.boundSDF({ sample(x, y, z, time) { return Math.hypot(x, y, z) - time; } },
    { min: [-4, -4, -4], max: [4, 4, 4] });
  const fn = P.graph.group({
    result: 'number', inputs: { source: 'field' },
    nodes: { at: node('sdf.sample', { source: { input: 'source' }, position: [1, 0, 0] }) },
    outputs: { result: ref('at') }
  });
  const graph = P.graph.create({
    inputs: { field: 'field' }, nodes: { test: node('sampleField', { source: { input: 'field' } }) },
    outputs: { value: ref('test', 'result') }
  }, { groups: { sampleField: fn } });
  assert.equal(graph.evaluate({ field: source }, { time: .25 }).outputs.value, .75);
  assert.equal(graph.evaluate({ field: source }, { time: 1.25 }).outputs.value, -.25);
  assert.throws(() => P.graph.group({
    result: 'field', inputs: { source: 'field' }, outputs: { result: { input: 'source' } },
    nodes: { render: node('sdf.render', { source: { input: 'source' } }) }
  }), /pure value operation/);
});
