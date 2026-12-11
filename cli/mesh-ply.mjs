const types = new Map([
  ['char',[1,'getInt8']], ['uchar',[1,'getUint8']], ['short',[2,'getInt16']], ['ushort',[2,'getUint16']],
  ['int',[4,'getInt32']], ['uint',[4,'getUint32']], ['float',[4,'getFloat32']], ['double',[8,'getFloat64']]
]);
for (const [alias, type] of Object.entries({int8:'char',uint8:'uchar',int16:'short',uint16:'ushort',
  int32:'int',uint32:'uint',float32:'float',float64:'double'})) types.set(alias, types.get(type));

export function readMeshPly(bytes) {
  const header = /^ply\r?\n([\s\S]*?)(?:\r?\n)end_header\r?\n/.exec(bytes.toString('ascii',0,65536));
  if (!header) throw new TypeError('Missing PLY header');
  const elements = [];
  let format;
  for (const line of header[1].split(/\r?\n/)) {
    const [kind, a, b, c, d] = line.trim().split(/\s+/);
    if (!kind || kind === 'comment' || kind === 'obj_info') continue;
    if (kind === 'format' && !format && b === '1.0') format = a;
    else if (kind === 'element') {
      const count = Number(b);
      if (!Number.isSafeInteger(count) || count < 1 || count > 4_000_000)
        throw new RangeError('PLY element count exceeds the mesh import limit');
      elements.push({ name:a,count,properties:[] });
    } else if (kind === 'property' && elements.length) {
      const list = a === 'list', name = list ? d : b;
      if (!name || !types.has(list ? c : a) || list && !types.has(b)) throw new TypeError('Invalid PLY property');
      const {properties} = elements.at(-1);
      if (properties.some(property=>property.name===name) || properties.length >= 64)
        throw new TypeError('Duplicate or excessive PLY properties');
      properties.push({name,type:list?c:a,list:list?b:undefined});
    } else throw new TypeError('Unexpected PLY header line');
  }
  const [vertex, face] = elements;
  if (!['ascii','binary_little_endian','binary_big_endian'].includes(format) || elements.length !== 2 ||
      vertex.name !== 'vertex' || face.name !== 'face')
    throw new TypeError('Expected vertex and face elements in a PLY 1.0 mesh');
  const fields = vertex.properties.map(property=>property.name);
  const xyz = ['x','y','z'].map(field=>fields.indexOf(field));
  const rgb = ['red','green','blue'].map(field=>fields.indexOf(field));
  const normal = ['nx','ny','nz'].map(field=>fields.indexOf(field));
  const faceLists = face.properties.filter(property=>property.list);
  if (xyz.includes(-1) || vertex.properties.some(property=>property.list) ||
      faceLists.length!==1 || !['vertex_indices','vertex_index'].includes(faceLists[0].name))
    throw new TypeError('PLY mesh needs scalar XYZ and a triangle index list');
  const positions = new Float32Array(vertex.count*3), indices = new Uint32Array(face.count*3);
  const colors = !rgb.includes(-1) ? new Uint8Array(vertex.count*3) : undefined;
  const normals = !normal.includes(-1) ? new Float32Array(vertex.count*3) : undefined;
  const view = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  const ascii = format === 'ascii' ? bytes.toString('ascii',header[0].length) : null;
  const token = /\s*([^\s]+)/y;
  const littleEndian = format === 'binary_little_endian';
  let offset = header[0].length;
  function scalar(type) {
    if (ascii !== null) {
      const match = token.exec(ascii), value = match && match[1].length <= 64 ? Number(match[1]) : NaN;
      if (!Number.isFinite(value)) throw new RangeError('Invalid or truncated ASCII PLY value');
      return value;
    }
    const [size,method] = types.get(type), value = view[method](offset,littleEndian);
    offset += size;
    return value;
  }
  const record = new Float64Array(fields.length);
  for (let row=0; row<vertex.count; row++) {
    vertex.properties.forEach(({type},index)=>{record[index]=scalar(type);});
    for (let axis=0; axis<3; axis++) {
      positions[row*3+axis] = record[xyz[axis]];
      if (colors) {
        const value=record[rgb[axis]];
        if (!Number.isInteger(value) || value<0 || value>255) throw new RangeError('PLY RGB values need bytes');
        colors[row*3+axis]=value;
      }
      if (normals) normals[row*3+axis]=record[normal[axis]];
    }
  }
  for (let row=0; row<face.count; row++) for (const {type,name,list} of face.properties) {
    if (!list) { scalar(type); continue; }
    if (name!=='vertex_index' && name!=='vertex_indices' || scalar(list)!==3)
      throw new TypeError('Triangulate the PLY faces before packing them');
    for (let corner=0; corner<3; corner++) {
      const index=scalar(type);
      if (!Number.isSafeInteger(index) || index<0 || index>=vertex.count) throw new RangeError('Invalid PLY face index');
      indices[row*3+corner]=index;
    }
  }
  return {positions,indices,colors,normals};
}
