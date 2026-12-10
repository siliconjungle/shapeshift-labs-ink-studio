const assert = require('node:assert/strict');
const test = require('node:test');
const { KIT } = require('..').load();
const { geometry, sceneGraph } = KIT.procedural;

function grid(sample, { shape = [2,2,2], spacing = 1 } = {}) {
  const values = [];
  for (let z=0;z<shape[2];z++) for (let y=0;y<shape[1];y++) for (let x=0;x<shape[0];x++) values.push(sample(x,y,z));
  return geometry.sampledSDF({ origin:[0,0,0], spacing, shape, values });
}

test('sampled SDF returns the first of multiple crossings in one cell', () => {
  const source = grid((x,y,z)=>(x-.2)*(y-.5)*(z-.8));
  const hit = source.raycast({ origin:[0,0,0],direction:[1,1,1] });
  assert(Math.abs(hit.distance-.2*Math.sqrt(3))<1e-9);
  assert(Math.abs(source.sample(...hit.point))<1e-9);
  const back = source.raycast({ origin:[1,1,1],direction:[-1,-1,-1] });
  assert(Math.abs(back.point[2]-.8)<1e-9);
  assert.equal(source.raycast({ origin:[0,0,0],direction:[1,1,1],maxDistance:.2 }),null);
});

test('sampled SDF includes tangent roots and grid boundary rays', () => {
  const source = grid((x,y)=>(x-.5)*(y-.5));
  const ray = {origin:[0,0,0],direction:[1,1,0]};
  assert(Math.abs(source.raycast(ray).distance-Math.SQRT1_2)<1e-9);
  assert.equal(source.raycast({origin:[0,1.001,0],direction:[1,0,0]}),null);
  const plane = grid(x=>x-4.5,{shape:[9,3,3],spacing:[.5,.25,2]});
  const hit = plane.raycast({ origin:[0,0,0],direction:[1,0,0] });
  assert(Math.abs(hit.distance-2.25)<1e-9);
  assert(Math.abs(plane.sample(...hit.point))<1e-9);
  assert(Math.abs(plane.raycast({ origin:[4,0,0],direction:[-1,0,0] }).point[0]-2.25)<1e-9);
});

test('signed-field rendering actually uses sampled intersections', () => {
  const source = grid((x,y,z)=>Math.hypot(x-4,y-4,z-4)-2.5,{shape:[9,9,9],spacing:.25});
  const options={width:48,height:40,camera:{target:[1,1,1],yaw:.3,dist:3}};
  const result = sceneGraph.renderSDF(source,options);
  assert(result.report.hits>0);
  assert(result.report.sampledRays>=result.report.hits);
  assert.equal(result.report.queries,0);
  const original = sceneGraph.renderSDF({bounds:source.bounds,sample:source.sample},options);
  assert(original.report.queries>0);
  const unfiltered = sceneGraph.renderSDF(source,{...options,bounds:source.bounds});
  assert.deepEqual(result.value.data,unfiltered.value.data);
  assert.deepEqual(result.frame.passes.depth,unfiltered.frame.passes.depth);
  for (let i=0;i<result.frame.passes.coverage.length;i++) {
    if (!result.frame.passes.coverage[i]) continue;
    const point=result.frame.passes.position.subarray(i*3,i*3+3);
    assert(Math.abs(source.sample(...point))<1e-6);
  }
});
