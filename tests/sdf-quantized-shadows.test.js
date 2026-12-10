const assert = require('node:assert/strict');
const test = require('node:test');
const { KIT } = require('..').load();
const A = KIT.procedural.sceneGraph;

const box = A.shape('box', { half: [.6, .6, .6] });
const camera = { yaw: 0, pitch: 0, dist: 3, projection: 'orthographic' };
const sun = (ambient, intensity) => A.light('sun', { direction: [0, 0, 1], ambient, intensity });
const bounds = { min: [-1.3, -1.3, -1.3], max: [1.3, 1.3, 1.3] };
const render = options => A.renderSDF(box, { width: 33, height: 25, camera, bounds, ...options });

test('sun shadow rays stop at the exact quantized shade boundary', () => {
  const low = { shades: 3, lights: [sun(.25, .5 - Number.EPSILON)] };
  const skipped = render(low), untested = render({ ...low, shadows: false });
  assert(skipped.report.hits > 0);
  assert.equal(skipped.report.queries, untested.report.queries);
  assert.deepEqual(skipped.value.data, untested.value.data);
  assert.deepEqual(skipped.frame.passes.depth, untested.frame.passes.depth);

  const edge = { ...low, lights: [sun(.25, .5)] };
  const traced = render(edge);
  assert(traced.report.queries > render({ ...edge, shadows: false }).report.queries);
});

test('saturated ambient lighting makes shadows irrelevant with coloured local lights', () => {
  const lights = [sun(.97, .94),
    A.light('point', { id: 'warm', at: [-.6, 0, 1.5], color: '#ffaa60' }),
    A.light('point', { id: 'cool', at: [.6, .3, 1.5], color: '#337bff' })];
  const saturated = render({ shades: 12, lights });
  const reference = render({ shades: 12, lights, shadows: false });
  assert.equal(saturated.report.queries, reference.report.queries);
  assert.deepEqual(saturated.value.data, reference.value.data);

  const continuous = render({ shades: 0, lights });
  assert(continuous.report.queries > reference.report.queries);
});

test('coarse ink shades bound the combined range of multiple lights', () => {
  const warm = A.light('point', { id: 'warm', at: [-.6, 0, 1.5], color: '#ffaa60', intensity: .04 });
  const cool = A.light('point', { id: 'cool', at: [.6, .3, 1.5], color: '#337bff', intensity: .03 });
  const options = { shades: 3, lights: [sun(.25, .20), warm, cool] };
  const skipped = render(options), reference = render({ ...options, shadows: false });
  assert.equal(skipped.report.queries, reference.report.queries);
  assert.deepEqual(skipped.value.data, reference.value.data);
  const edge = render({ ...options, lights: [sun(.25, .5), warm, cool] });
  assert(edge.report.queries > reference.report.queries);
});
