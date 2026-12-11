const test = require('node:test');
const assert = require('node:assert/strict');
const { KIT } = require('..').load();

test('growth queries match a direct scan across signed cells and large offsets', () => {
  for (const x of [-1, 0, 2 ** 30]) {
    const gap = .125, steps = 6;
    const patch = KIT.grow.spread({ready(){},sdf:(_x,y)=>y},
      {from:[[x,0,0],[x+.04,0,.03]],gap,steps,seed:19});
    assert.ok(patch.pts.length>8);
    for (let i=-12; i<13; i++) {
      const px=x+i*.071, pz=i*.032;
      const dist = q => (q[0]-px)**2 + q[1]**2 + (q[2]-pz)**2;
      for (const r of [.05,gap,.29]) {
        assert.equal(patch.has(px,0,pz,r),patch.pts.some(q=>dist(q)<r*r));
      }
      const nearby = patch.pts.filter(q=>Math.abs(Math.floor(q[0]/gap)-Math.floor(px/gap))<=2 &&
        Math.abs(Math.floor(q[2]/gap)-Math.floor(pz/gap))<=2);
      assert.equal(patch.when(px,0,pz), nearby.sort((a,b)=>dist(a)-dist(b))[0]?.step ?? steps);
    }
  }
});
