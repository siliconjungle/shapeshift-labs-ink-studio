const test = require('node:test');
const assert = require('node:assert/strict');
const ink = require('..');
const { prepare, opacity, areaSettings, areaCoverage } = require('../src/gaussian-filter.js');

const w = 95, h = 71, fov = 38 * Math.PI / 180, focal = h / (2 * Math.tan(fov / 2));
function world(center, covariance, dist) {
  const data = new Float32Array(16), [xx,xy,xz,yy,yz,zz] = covariance;
  data.set([...center,.55,xx,xy,xz,0xffffff,yy,yz,zz]);
  return { count:1,data,gaussianCloud:true,seed:1,detail:14,radius:6,
    moving:new Int32Array(),back:new Int32Array(),bg:[0,0,0],pal:[0,0xffffff],dither:0,
    fog:{c:0,start:1,max:0},outline:{c:0,edge:0},cam:{target:[0,0,0],yaw:0,pitch:0,dist,fov,sway:0} };
}
const draw = (scene, frame) => ink.render(scene, { w, h, px:1, raw:true, ...frame });
function energy({ rgb }) {
  let sum = 0;
  for (let i=0;i<rgb.length;i+=3) sum += rgb[i];
  return sum;
}

test('the native pixel-grid filter preserves the mass of subpixel Gaussians across camera phases', () => {
  assert.throws(() => prepare({ footprint:'bad' }), /Gaussian filter/);
  assert.throws(() => prepare({ variance:Infinity }), /variance/);
  assert(Math.abs(opacity(.04,0,.04,.3)-.04/.34) < 1e-12);
  const dist = 11.5, sigma = .03, cov = sigma**2;
  const scene = world([.19,-.14,0], [cov,0,0,cov,0,cov], dist);
  const expected = Math.PI*2*.55*(focal*sigma/dist)**2*255;
  const samples = [];
  for (const phase of [0,.22,.49,.73]) {
    const target = [phase*dist/focal,phase*dist/focal,0];
    const compensated = energy(draw(scene,{target,gaussianFilter:{footprint:'compensated'}}));
    const legacy = energy(draw(scene,{target}));
    assert(Math.abs(compensated-expected) < 5, String(compensated));
    assert(legacy > expected*2.8, String(legacy));
    samples.push(compensated);
  }
  assert(Math.max(...samples)-Math.min(...samples) <= 5);
  const scaled = ink.render(scene,{w:w*2,h:h*2,px:2,raw:true,gaussianFilter:{footprint:'compensated'}});
  assert.deepEqual(scaled.rgb,draw(scene,{gaussianFilter:{footprint:'compensated'}}).rgb);
});

test('pixel-area integration preserves rotated thin edges across subpixel phases', () => {
  assert.throws(() => prepare({ footprint:'pixel-area',projection:'ray' }), /affine/);
  assert.throws(() => prepare({ footprint:'pixel-area',projection:'auto' }), /affine/);
  const major=1.7, minor=.084, angle=Math.PI/5, c=Math.cos(angle), s=Math.sin(angle);
  const xx=(major*c)**2+(minor*s)**2, yy=(major*s)**2+(minor*c)**2, xy=(major*major-minor*minor)*s*c;
  const settings=areaSettings(xx,xy,yy);
  assert(settings);
  let error=0, total=0;
  for (const phase of [.06,.29,.49,.73]) for (let y=-5;y<=5;y++) for (let x=-5;x<=5;x++) {
    const px=x+.5-phase, py=y+.5-phase*.83;
    let reference=0;
    for (let i=0;i<32;i++) for (let j=0;j<32;j++) {
      const dx=px+(i+.5)/32-.5, dy=py+(j+.5)/32-.5;
      reference+=Math.exp(-.5*(((c*dx+s*dy)/major)**2+((-s*dx+c*dy)/minor)**2));
    }
    reference/=1024;
    total+=reference;
    error+=Math.abs(reference-areaCoverage(px,py,settings));
  }
  assert(error/total < .02, String(error/total));

  const center=world([0,0,0], [.000144,0,0,.000144,0,.000144], 11.5);
  const frame={gaussianFilter:{footprint:'pixel-area'}};
  const image=draw(center,frame);
  const at=((h>>1)*w+(w>>1))*3;
  assert(image.rgb[at]>5, String(image.rgb[at]));
  assert(image.rgb[at+3]===0, String(image.rgb[at+3]));
  const scaled=ink.render(center,{w:w*2,h:h*2,px:2,raw:true,...frame});
  assert.deepEqual(scaled.rgb,image.rgb);
});

test('the close oblique footprint matches independent principal-axis ray evaluation on the art grid', () => {
  const dist = 3.25, sx = .58, sz = Math.sqrt(1-sx*sx), major = 1.1, minor = .095, vertical = .235;
  const center = [.80,.20,0], cov = [
    (major*sx)**2+(minor*sz)**2,0, -(major**2-minor**2)*sx*sz, vertical**2,0,
    (major*sz)**2+(minor*sx)**2
  ];
  const scene = world(center,cov,dist), affine = draw(scene);
  const exact = draw(scene,{gaussianFilter:{projection:'ray',variance:0}});
  const automatic = draw(scene,{gaussianFilter:{projection:'auto',variance:0}});
  assert.deepEqual(automatic.rgb,exact.rgb);
  const whiten = ([x,y,z]) => [(sx*x+sz*z)/major,y/vertical,(-sz*x+sx*z)/minor];
  const P = whiten([center[0],center[1],dist]);
  const dot = (a,b) => a.reduce((sum,n,i)=>sum+n*b[i],0);
  let approximate = 0, accurate = 0, covered = 0;
  for (let y=0;y<h;y++) for (let x=0;x<w;x++) {
    const D = whiten([(x+.5-w/2)/focal,(h/2-y-.5)/focal,1]);
    const t = Math.max(.15*dist,dot(P,D)/dot(D,D));
    const q = P.reduce((sum,n,i)=>sum+(n-t*D[i])**2,0);
    const reference = q <= 9 ? Math.round(.55*255*Math.exp(-.5*q)) : 0;
    const at = (y*w+x)*3;
    approximate += Math.abs(affine.rgb[at]-reference);
    accurate += Math.abs(exact.rgb[at]-reference);
    covered += reference > 0;
  }
  assert(covered > 700);
  assert(accurate < 200, String({ accurate }));
  assert(approximate > 10_000, String({ approximate }));
});

test('WebGL renders the compensated ray footprint on its native grid', {
  skip: !process.env.INK_TEST_CHROME
}, () => {
  const run = require('../cli/look-webgl.js');
  const result = run({ asyncFixture:true }, ({ makeBuilder }) => {
    const B=makeBuilder(11,[0,0xffffff]);
    B.iso(.8,.2,0,.25,B.P[1],.55);
    const w=B.finish({cam:{target:[0,0,0],yaw:0,pitch:0,dist:3.25},radius:6});
    w.data.set([.251,.021,-.387,0xffffff,.104,-.044,.699],4);
    return {...w,gaussianCloud:true};
  }, (kit, build, render) => {
    const w=build(kit), surface=render(95,71,{raw:true,dither:0,reflection:false});
    try {
      const pixel={left:[21,35],center:[71,40]};
      surface.draw(w);
      const affine=surface.sample(pixel);
      surface.draw(w,{gaussianFilter:{footprint:'compensated',projection:'ray',variance:.3}});
      const ray=surface.sample(pixel);
      surface.draw(w,{gaussianFilter:{footprint:'compensated',projection:'auto',variance:.3}});
      const automatic=surface.sample(pixel);
      w.data.set([.19,0,0,.55,.000144,0,0,0xffffff,.000144,0,.000144]);
      const dots=render(95,71,{raw:true,dither:0,reflection:false,dist:11.5});
      try {
        dots.draw(w,{gaussianFilter:{footprint:'pixel-area'}});
        return {affine,ray,automatic, area:dots.sample({center:[49,35],next:[50,35]})};
      } finally { dots.close(); }
    } finally { surface.close(); }
  });
  assert(result.ray.left[0]>result.affine.left[0]+6, JSON.stringify(result));
  assert(result.ray.center[0]>70, JSON.stringify(result));
  assert.deepEqual(result.automatic,result.ray);
  assert(result.area.center[0]>5 && result.area.next[0]===0, JSON.stringify(result.area));
});
