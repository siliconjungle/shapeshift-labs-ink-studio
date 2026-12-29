const assert=require('node:assert/strict');
const {test}=require('node:test');

test('small WebGL sorts preserve quantized ties, masks and hidden extrema across path changes',async()=>{
  const {createDepthSorter}=await import('../src/webgl/view.mjs');
  const sort=createDepthSorter(),view=Float32Array.of(1,0,0,0,0,1,0,0,0,0,1,0,0,0,0,1);
  for (const count of [0,1,32,8192,8193,16384,16385,16384,8192,100,77833,136,512,8191]){
    const data=new Float32Array(count*16);
    for(let i=0;i<count;i++){
      data[i*16+2]=i===0?10000:i===5?-1000:i%2?.000002*i:Math.sin(i*.14);
      data[i*16+3]=i%3&&i!==5?1:0;
    }
    const rows=Array.from({length:count},(_,i)=>i);
    let lo=Infinity,hi=-Infinity;
    for(const i of rows){lo=Math.min(lo,data[16*i+2]);hi=Math.max(hi,data[16*i+2]);}
    const scale=65535/(hi-lo||1);
    const back=count>1?[1]:[];
    const z=i=>i===1?lo:data[i*16+2];
    const key=i=>(z(i)-lo)*scale|0;
    const world={count,data,back};
    for(const mask of [undefined,data]){
      const actual=sort(world,view,0,undefined,undefined,undefined,undefined,undefined,undefined,mask);
      const expected=rows.filter(i=>!mask||data[i*16+3]>0).sort((a,b)=>key(a)-key(b));
      assert.deepEqual(actual,Int32Array.from(expected));
    }
    const stabilized=sort(world,view,0,undefined,undefined,x=>x);
    assert.deepEqual(stabilized,Int32Array.from(rows.slice().sort((a,b)=>z(a)-z(b))));
  }
});

test('WebGL sort uses animated extrema even when moving rows arrive out of order',async()=>{
  const {createDepthSorter}=await import('../src/webgl/view.mjs');
  const sort=createDepthSorter(),view=new Float32Array(16);
  view[6]=1;
  const data=new Float32Array(8*16),indices=[0,3,6];
  const y=[10000,.003,.002,-10000,.001,0,1000,-.001];
  for(let i=0;i<y.length;i++)data[16*i+1]=y[i];
  for(const i of indices)data.set([1,Math.PI/2,0,-y[i]],16*i+11);
  const depths=y.map((_,i)=>Math.fround(data[16*i+1]+Math.sin(data[16*i+12])*data[16*i+14]));
  const lo=Math.min(...depths),scale=65535/(Math.max(...depths)-lo);
  const keys=depths.map(z=>(z-lo)*scale|0);
  const expected=Int32Array.from(y.keys()).sort((a,b)=>keys[a]-keys[b]);
  for(const moving of [indices,Uint32Array.from(indices),[6,3,0,3],new Set([3,6,0])])
    assert.deepEqual(sort({count:y.length,data,moving},view,0),expected);
});
