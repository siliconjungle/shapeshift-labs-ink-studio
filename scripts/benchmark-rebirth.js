#!/usr/bin/env node
// Provide a trusted Rebirth source checkout. Assemble in memory so we never replace its game files.
const path = require('node:path');
const { createHash } = require('node:crypto');
const { cpus } = require('node:os');
const assert = require('node:assert/strict');
const studio = require('..');
const root = path.resolve(process.argv[2] || '../inkwell-rebirth');
const runs = Number(process.argv[3] || 5);
const ids = process.argv.slice(4);
assert(Number.isInteger(runs) && runs > 0);
const digest = buffer => createHash('sha256').update(buffer).digest('hex');
const { assemble } = require(path.join(root, 'build.js'));
const start = performance.now();
const { node } = assemble({ studio });
const assembled = performance.now();
const { SCENES } = new Function('module', node + '\nreturn module.exports;')({});
const view = { w:320, h:180, px:1, t:1 };
console.log(JSON.stringify({ node:process.version, cpu:cpus()[0].model, runs, view,
  assembleMs:assembled-start, compileMs:performance.now()-assembled, bytes:Buffer.byteLength(node) }));
studio.load();
function stats(values) {
  const sorted = values.slice().sort((a,b) => a-b);
  const at = q => sorted[Math.ceil(q*runs)-1];
  return { median:at(.5), mean:values.reduce((a,b)=>a+b)/runs, p95:at(.95), p99:at(.99),
    max:at(1), over50:values.filter(t=>t>50).length, samples:values };
}
for (const id of ids.length ? ids : ['windward','hermit','garden']) {
  const scene = SCENES.find(s=>s.id===id);
  assert(scene, 'Unknown Rebirth scene ' + id);
  const build = [], render = [];
  let expected;
  for (let i=-1; i<runs; i++) {
    const t0 = performance.now();
    const world = scene.build(scene.seed);
    const t1 = performance.now();
    const frame = studio.render(world,view);
    const t2 = performance.now();
    const result = { count:world.count, rows:digest(world.data), rgb:digest(frame.rgb) };
    expected ??= result;
    assert.deepEqual(result, expected, id + ' must be deterministic');
    if (i>=0) {
      build.push(t1-t0);
      render.push(t2-t1);
    }
  }
  console.log(JSON.stringify({id, seed:scene.seed, ...expected, buildMs:stats(build), renderMs:stats(render)}));
}
