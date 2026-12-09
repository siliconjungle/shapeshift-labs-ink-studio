// Conditional screen-space integration. GaussianFilter.areaCoverage has the
// same rule for headless rendering.
export const pixelAreaShader = /* wgsl */ `
fn pixelCDF(x: f32) -> f32 {
  return 1.0/(1.0+exp(-x*(1.6+.07*x*x)));
}
fn pixelInterval(lo: f32, hi: f32) -> f32 {
  if (lo > 0.0) { return pixelCDF(-lo)-pixelCDF(-hi); }
  return pixelCDF(hi)-pixelCDF(lo);
}
fn pixelSlice(x: f32, bounds: vec2f, slope: f32, sigma: f32) -> f32 {
  let y = (bounds - slope*x)/sigma;
  return pixelInterval(y.x,y.y);
}
fn pixelSection(lo: f32, hi: f32, bounds: vec2f, slope: f32, sigma: f32) -> f32 {
  if (hi <= lo) { return 0.0; }
  let mid = (lo+hi)*.5;
  let off = (hi-lo)*.3872983346207417;
  let x = vec3f(mid-off,mid,mid+off);
  let w = vec3f(5,8,5)*exp(-.5*x*x);
  let y = vec3f(pixelSlice(x.x,bounds,slope,sigma),
    pixelSlice(x.y,bounds,slope,sigma),pixelSlice(x.z,bounds,slope,sigma));
  return pixelInterval(lo,hi)*dot(w,y)/(w.x+w.y+w.z);
}
fn pixelCoverage(offset: vec2f, shape: vec4f) -> f32 {
  let d = select(offset,offset.yx,shape.x < 0.0);
  let x = clamp((d.x+vec2f(-.5,.5))/abs(shape.x),vec2f(-5),vec2f(5));
  if (x.y <= x.x) { return 0.0; }
  let y = d.y+vec2f(-.5,.5);
  let slope = shape.y;
  let sigma = shape.z;
  if (abs(slope) < 1e-6) {
    return shape.w*pixelInterval(x.x,x.y)*pixelInterval(y.x/sigma,y.y/sigma);
  }
  let cross = y/slope;
  let a = clamp(min(cross.x,cross.y),x.x,x.y);
  let b = clamp(max(cross.x,cross.y),x.x,x.y);
  return min(1.0,shape.w*(pixelSection(x.x,a,y,slope,sigma) +
    pixelSection(a,b,y,slope,sigma) + pixelSection(b,x.y,y,slope,sigma)));
}
`;
