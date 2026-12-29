const {test}=require('node:test');
const assert=require('node:assert/strict');
const kit=require('..').load();
const stone={r:[1,2,3,4]};
const hole={r:[1,4,3]};

function fixture(extra=()=>{}) {
  const B=kit.makeBuilder(666,[0x000000,0x110803,0x163b44,0x90a8ac,0xeeeeee]);
  const S=kit.KIT.sculpt(kit.makeSculpt(B));
  const main=S.box([0,0,0],[3,1,.35],stone,{res:.2,tag:'body'});
  for(let i=0;i<12;i++){
    const x=-2.75+.5*i;
    S.ball([x,0,0],.21,hole,{neg:true,res:.14,tag:'cut'+i});
  }
  S.ball([.25,0,0],.21,stone,{neg:true,res:.14,tag:'same distance'});
  S.ball([31,32,33],.1,hole,{neg:true,res:.14,tag:'outside'});
  extra(S);
  return {S,B,main};
}

test('baking uses the same cutter order and field inside and beyond the grid',()=>{
  const {S,main}=fixture();
  const points=[[31,32,33],[0,0,0],[.25,0,0],[-2.75,0,0]];
  for(let ix=-52;ix<53;ix++)for(const y of [0,.2,.7,-.5])
    for(const z of [-.32,.1,.43])points.push([ix*.1,y,z]);
  const queries=()=>{
    const proxy=S.proxySdf();
    return points.map(p=>{
      const view=S.surfaceAt(...p);
      return [view.distance,view.tag,view.material?.r,S.shadowSdf(...p),proxy(...p)];
    });
  };
  S.ready();
  const expected=queries();
  assert.equal(expected[2][1],'cut6');
  const sample=main.sample;
  let called=false;
  main.sample=function(...args){
    assert.deepEqual(queries(),expected);
    called=true;
    return sample.apply(this,args);
  };
  S.bake();
  assert.ok(called);
  assert.deepEqual(queries(),expected);
  S.ball([0,.72,0],.125,hole,{neg:true,res:.15});
  assert.ok(S.sdf(0,.72,0)>0);
});

test('an interrupted bake releases its cutter index and can be retried',()=>{
  const {S,main}=fixture();
  const previous=main.sample;
  main.sample=()=>{throw Error('stop sampling')};
  assert.throws(()=>S.bake(),/stop sampling/);
  S.ball([-1,.7,0],.23,hole,{neg:true,res:.2});
  assert.equal(S.sdf(-1,.7,0),.23);
  main.sample=previous;
  S.bake();
  assert.equal(S.sdf(-1,.7,0),.23);
});

test('a large bounded cutter fallback and a small local index retain identical splat output',()=>{
  function get(large){
    const {S,B}=fixture();
    // Changing only the bound to force the fallback cannot change the cut.
    const cutter=S.ball([-1,.5,0],.2,hole,{neg:true,res:.2});
    if(large)cutter.br=1e9;
    S.bake();
    return B.finish({cam:{target:[0,0,0],dist:9,pitch:.2,yaw:.25},radius:4});
  }
  const a=get(true),b=get(false);
  assert.equal(a.count,b.count);
  assert.deepEqual(a.data,b.data);
});
