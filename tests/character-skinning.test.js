const assert = require('node:assert/strict');
const test = require('node:test');
const { KIT, makeBuilder } = require('..').load();

function buildActor() {
  const builder = makeBuilder(10);
  const actor = KIT.character(builder, {
    pts: { hip: [0, 0.8, 0] }, height: 1.5,
    sculpt(sculpt, tag) {
      sculpt.ball([0, 1, 0], [.4, .45, .3], [2, 3, 4], tag('root', 'chest', .35));
      sculpt.ball([0, 1.4, .3], [.09, .11, .05], [4], tag.eye('head'));
    }
  }, 0);
  const world = builder.finish({});
  actor.bind(world, 0);
  return { actor, data: world.data };
}

test('deferred character covariance can be restored for CPU readers and special poses', () => {
  const cpu = buildActor(), gpu = buildActor();
  const fields = [4, 5, 6, 8, 9, 10], first = 1, end = gpu.actor.rig - 1;
  assert.throws(() => gpu.actor.skinning(-1, end), RangeError);
  const palette = gpu.actor.skinning(first, end), initial = gpu.data.slice();
  assert(palette.rig.some(splat => splat.eye));
  assert(palette.rig.some(splat => splat.w > 0));

  function step(time, state) {
    for (const { actor } of [cpu, gpu]) {
      Object.assign(actor.st, state);
      actor.update(1 / 60, { move: 0, mz: 0, face: 1.2 }, time);
    }
  }
  function assertCpuPose() {
    for (let i = 0; i < cpu.data.length; i++) {
      assert(Number.isFinite(cpu.data[i]), `Invalid CPU pose at word ${i}`);
      assert.equal(gpu.data[i], cpu.data[i], `Pose mismatch at word ${i}`);
    }
  }

  step(1, { born: 1, size: 1.4, blink: -.05 });
  assert.equal(palette.ready, true);
  assert.equal(palette.eye, .15);
  let changed = 0;
  for (let i = first; i < end; i++) {
    for (const field of fields) {
      const index = i * 16 + field;
      assert.equal(gpu.data[index], initial[index]);
      if (gpu.data[index] !== cpu.data[index]) changed++;
    }
  }
  assert(changed > 0);
  palette.materializeCovariance();
  assertCpuPose();

  step(1.1, { born: .5 });
  assert.equal(palette.ready, false);
  assertCpuPose();

  step(1.2, { born: 1 });
  palette.release();
  assertCpuPose();
  step(1.3, { size: .9 });
  assertCpuPose();
});
