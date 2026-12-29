const {test}=require('node:test');
const assert=require('node:assert/strict');
test('spatial cull groups retain every row and conservatively bound their own members', async()=>{
  const {spatialGroupSize}=await import('../src/webgpu/gaussian-shaders.mjs');
  const {gaussianGroupBytes,gaussianGroupBounds,spatialRows}=await import('../src/webgpu/gaussian-opaque-cull.mjs');
  for(const count of [1,63,64,65,127,128,129,17013,131073]){
    const data=new Float32Array(16*count);
    for(let i=0; i<count; i++)
      data.set([Math.cos(i)*10,4,i%7,.9,.02,0,0,0,.015,0,.01],i*16);
    const input=data.slice();
    const order=spatialRows(data),bounds=gaussianGroupBounds(data,order);
    assert.equal(gaussianGroupBytes(count),Math.ceil(count/128)*32);
    assert.equal(bounds.byteLength,gaussianGroupBytes(count,true));
    assert.deepEqual(data,input);
    assert.deepEqual(order.slice().sort(),Uint32Array.from({length:count},(_,i)=>i));
    assert.deepEqual(order,spatialRows(data));
    for(let i=0;i<count;i++){
      const j=order[i]*16,k=Math.floor(i/spatialGroupSize)*8;
      assert.equal(bounds[k+7],1);
      assert.ok(bounds[k+3]>=data[j+4]);
      for(let d=0;d<3;d++)assert.ok(data[j+d]>=bounds[k+d]&&data[j+d]<=bounds[k+d+4]);
    }
  }
});
