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

test('sampled SDF skips empty regions up to a zero on a shared brick corner', () => {
  const source = grid((x,y,z)=>(x-64)**2+(y-8)**2+(z-8)**2,
    {shape:[71,18,17],spacing:[.125,.25,.5]});
  const { trace } = geometry.sampledSDFTrace(source);
  const from = [0,2,4], right = [1,0,0], hint = { cell:-1 };
  assert.equal(trace(from,right,0,9),8);
  assert.equal(trace([9,2,4],[-1,0,0],0,9),1);
  assert.equal(trace(from,right,0,7.875),Infinity);
  assert.equal(trace([0,2.25,4],right,0,9),Infinity);
  assert(Number.isFinite(trace(from,right,0,9,true,hint)));
  assert.equal(trace(from,right,0,7.875,true,hint),Infinity);
});

test('sampled SDF projects the surface bounds and retains complete cell depth intervals', () => {
  const source = grid((x,y,z)=>Math.hypot(x-3,y-3,z-3)-.8,{shape:[10,13,9]});
  const { tileRanges } = geometry.sampledSDFTrace(source);
  const view = {ortho:true,pose:{eye:[0,0,12]},view:[1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1]};
  const tiles = tileRanges(view,16,128,128);
  assert.equal(tiles.near[8+8*tiles.cols],Infinity);
  const at = 14+2*tiles.cols;
  assert(tiles.near[at]<=8);
  assert(tiles.far[at]>=10);
  const settings = {width:64,height:48,camera:{target:[3,3,3],yaw:.5,pitch:.2,dist:8}};
  const clipped = sceneGraph.renderSDF(source,settings);
  const full = sceneGraph.renderSDF(source,{...settings,bounds:source.bounds});
  assert.deepEqual(clipped.value.data,full.value.data);
  assert.deepEqual(clipped.frame.passes.depth,full.frame.passes.depth);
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

test('a cached sampled occluder can answer visibility without changing the first hit', () => {
  const source = grid(x => (x-.35)*(x-4.6), {shape:[9,3,3]});
  const { trace } = geometry.sampledSDFTrace(source);
  const hint = { cell:-1 }, right = [1,0,0];
  assert(Number.isFinite(trace([2,.6,.5],right,0,6,true,hint)));
  const late = hint.cell;
  assert(late>=0);

  // The later crossing still blocks a shadow ray. A primary ray must
  // report the closer crossing even when supplied the same hint.
  const near = [.2,.62,.52];
  assert(Number.isFinite(trace(near,right,0,6,true,hint)));
  assert.equal(hint.cell,late);
  const closest = trace(near,right,0,6);
  assert(closest>0 && closest<.3);
  assert.equal(trace(near,right,0,6,false,hint),closest);
  assert.equal(hint.cell,late);

  // A clipped shadow ends before the cached crossing. Test the closer
  // surface if it is in range, and clear the hint on a complete miss.
  assert(Number.isFinite(trace(near,right,0,.3,true,hint)));
  assert.notEqual(hint.cell,late);
  hint.cell=late;
  assert.equal(trace([1,.62,.52],right,0,3,true,hint),Infinity);
  assert.equal(hint.cell,-1);
});

test('sampled shadow hints preserve tangent, lattice-face, and edited-field visibility', () => {
  const source = grid((x,y)=>(x-.5)*(y-.5), {shape:[5,5,4]});
  const edited = grid((x,y)=>(x-2.4)*(y-2.1), {shape:[5,5,4]});
  const hint = { cell:-1 };
  for (const field of [source,edited,source]) {
    const { trace } = geometry.sampledSDFTrace(field);
    for (let row=0; row<12; row++) for (let col=0; col<16; col++) {
      for (const [origin,direction] of [
        [[0,.025*row,.0625*col],[Math.SQRT1_2,Math.SQRT1_2,0]],
        [[4,2+(row-6)*1e-12,1],[-1,0,0]],
      ]) {
        const end=.1+col*.27;
        const expected = Number.isFinite(trace(origin,direction,0,end));
        assert.equal(Number.isFinite(trace(origin,direction,0,end,true,hint)),expected);
      }
    }
  }
});
