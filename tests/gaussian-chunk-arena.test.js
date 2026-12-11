const assert = require('node:assert/strict');
const test = require('node:test');

test('shared Gaussian ranges respect binding alignment and coalesce on eviction', async () => {
  const {createGaussianChunkArena} = await import('../src/webgpu/gaussian-chunk-arena.mjs');
  const old = globalThis.GPUBufferUsage;
  globalThis.GPUBufferUsage={STORAGE:128,COPY_DST:8};
  let created=0,destroyed=0;
  const device={limits:{minStorageBufferOffsetAlignment:256},createBuffer(options) {
    assert.equal(options.size,1024);
    created++;
    return {destroy(){destroyed++;}};
  }};
  try {
    const arena=createGaussianChunkArena(device,1024);
    const a=arena.allocate(64), b=arena.allocate(260), c=arena.allocate(256);
    assert.equal(created,1);
    assert.deepEqual([a.points.offset,b.points.offset,c.points.offset],[0,256,768]);
    assert.equal(a.points.size,64);
    assert.equal(arena.allocate(4),null);
    b.release();
    a.release();
    const d=arena.allocate(768);
    assert.equal(d.points.offset,0);
    c.release();
    d.release();
    assert.deepEqual(arena.stats(),{bytes:1024,allocated:0,peak:1024,allocations:4,fallbacks:1});
    arena.dispose();
    assert.equal(destroyed,1);
  } finally {globalThis.GPUBufferUsage=old;}
});
