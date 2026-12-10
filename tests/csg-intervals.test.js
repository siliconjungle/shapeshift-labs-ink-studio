const assert = require('node:assert/strict');
const test = require('node:test');
const { KIT } = require('..').load();
const { sceneGraph: A, geometry } = KIT.procedural;
const combine = (operation, ...fields) => A.combineSDF(fields, { operation });
const first = (source, origin, direction, start = 0, end = 32) =>
  geometry.csgIntervalTrace(source).firstHit(origin, direction, start, end);
const close = (actual, expected) => assert(Math.abs(actual - expected) < 1e-10, String(actual));

test('hard CSG intervals preserve tangents, coincident faces and clipped first hits', () => {
  const sphere = A.shape('sphere', { radius: 1 });
  assert.equal(first(sphere, [-3, 1.01, 0], [1, 0, 0]), Infinity);
  close(first(sphere, [-3, 1, 0], [1, 0, 0]), 3);
  close(first(sphere, [0, 0, 0], [1, 0, 0]), 1);
  assert.equal(first(sphere, [-3, 0, 0], [1, 0, 0], 2.1, 3.9), Infinity);
  close(first(sphere, [-3, 0, 0], [1, 0, 0], 2.1, 4), 4);

  const box = A.shape('box', { half: [1, 1, 1] });
  close(first(box, [1, 0, -3], [0, 0, 1]), 2);
  close(first(box, [1, 0, -3], [0, 0, 1], 2.25), 2.25);
  const touching = A.shape('box', { half: [1, 1, 1], center: [2, 0, 0] });
  close(first(combine('intersection', box, touching), [-2, 0, 0], [1, 0, 0]), 3);
  close(first(combine('union', box, touching), [0, 0, 0], [1, 0, 0]), 1);
  close(first(combine('subtract', box, box), [-2, 0, 0], [1, 0, 0]), 1);
});

test('rounded boxes and capsules keep the original surface under native transforms', () => {
  const rounded = A.shape('box', { half: [1, 1, 1], round: .25 });
  const edge = first(rounded, [.9, .9, -2], [0, 0, 1]);
  close(edge, 1.25 - Math.sqrt(.25 ** 2 - 2 * .15 ** 2));
  close(first(rounded, [1, 0, -3], [0, 0, 1], 2.5), 2.5);
  const capsule = A.shape('capsule', { radius: .5, length: 2 });
  close(first(capsule, [.5, -3, 0], [0, 1, 0]), 2);
  close(first(capsule, [0, -3, 0], [0, 1, 0]), 1.5);
  const cylinder = A.shape('cylinder', { radius: .5, length: 2 });
  close(first(cylinder, [0, -3, 0], [0, 1, 0]), 2);
  const placed = A.transformSDF(capsule, { position: [4, 0, 0], rotation: [0, 0, Math.PI / 2], scale: [-1, 2, 1] });
  close(first(placed, [-2, 0, 0], [1, 0, 0]), 3);
  close(first(A.boundSDF(placed, placed.bounds), [-2, 0, 0], [1, 0, 0]), 3);
});

test('the interval renderer shades and tags a real cut and falls back for unsupported fields', () => {
  const box = A.tagSDF(A.shape('box', { half: [1, 1, 1] }), { objectId: 'body', materialId: 'stone' });
  const tool = A.tagSDF(A.shape('sphere', { radius: .42, center: [0, 0, .94] }), { objectId: 'tool', materialId: 'cut' });
  const cut = combine('subtract', box, tool);
  const options = { width: 49, height: 39, shadows: false,
    camera: { target: [0, 0, 0], dist: 3, yaw: 0, pitch: 0, projection: 'orthographic' } };
  const rendered = A.renderSDF(cut, { ...options, raySolver: 'intervals' });
  const passes = rendered.frame.passes, p = 19 * 49 + 24;
  assert(rendered.report.intervalRays > 0);
  assert.equal(rendered.report.queries, 0);
  assert.equal(passes.objects[passes.objectId[p]], 'body');
  assert.equal(passes.materials[passes.materialId[p]], 'cut');
  assert(Math.abs(passes.position[p * 3 + 2] - .52) < 1e-6);
  assert(passes.normal[p * 3 + 2] > .9999);

  const unsupported = combine('union', cut, A.shape('torus'));
  const fallback = A.renderSDF(unsupported, { ...options, raySolver: 'intervals' });
  const ordinary = A.renderSDF(unsupported, options);
  assert.equal(fallback.report.intervalRays, undefined);
  assert.deepEqual(fallback.value.data, ordinary.value.data);
  assert.deepEqual(fallback.frame.passes.depth, ordinary.frame.passes.depth);
});
