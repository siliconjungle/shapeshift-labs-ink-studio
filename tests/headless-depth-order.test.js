const {test} = require('node:test');
const assert = require('node:assert/strict');
const {orderByDepth} = require('../cli/depth-order.js');

function compare(depth, rows) {
  const original = Uint32Array.from(rows);
  const expected = original.slice().sort((a,b)=>depth[a]-depth[b]);
  const buffer = new Uint32Array(rows.length+2).fill(0xfefefefe);
  const actual = buffer.subarray(1,rows.length+1);
  actual.set(original);
  const before = depth.slice();
  assert.equal(orderByDepth(actual,depth),actual);
  assert.deepEqual(actual,expected);
  assert.deepEqual(depth,before);
  assert.equal(buffer[0],0xfefefefe);
  assert.equal(buffer.at(-1),0xfefefefe);
}

test('headless ordering keeps stable ties, signed zero and sparse source IDs', () => {
  for (const n of [0,1,511,512,513,65536,65537,132007]) {
    const depth = new Float32Array(n+2).subarray(2);
    const rows = new Uint32Array(n);
    for (let i=0;i<n;i++) {
      rows[i]=n-1-i;
      depth[i]=i%8===0 ? -0 : i%8===1 ? 0 : (i*1237%1537-768)/7;
    }
    if (n>100) { depth[10]=Infinity; depth[11]=-Infinity; }
    compare(depth,rows);
    compare(depth,rows.filter(i=>i%3));
    compare(depth,rows.slice(0,Math.min(n,512)));
  }
});
test('monotonic inputs, arbitrary f32 bits, NaNs and f64 camera distances match the comparator', () => {
  const depth=Float32Array.from({length:24576},(_,i)=>i-1000);
  const rows=Uint32Array.from(depth,(_,i)=>i);
  compare(depth,rows);
  let x=101;
  const words=new Uint32Array(depth.buffer);
  for (let i=0;i<words.length;i++) {
    x=(Math.imul(x,1664525)+1013904223)>>>0;
    words[i]=x;
    if (Number.isNaN(depth[i])) depth[i]=-1;
  }
  compare(depth,rows);
  depth[9999]=NaN;
  compare(depth,rows);
  compare(Float64Array.from(rows,i=>1-(i%371)*1e-12),rows);
});
