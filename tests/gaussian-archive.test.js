const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const Ink = require('..');

function fixture() {
  const data = new Float32Array(3 * 16);
  for (let row = 0; row < 3; row++)
    data.set([row * .75, .125, 0, .8, .02, 0, 0, 0xa03020 + row, .02, 0, .02], row * 16);
  return { count: 3, data, bg: [0, 0, 0], radius: 2,
    cam: { target: [.75, .125, 0], dist: 12, yaw: 0, pitch: 0 } };
}

test('a delivery archive coalesces adjacent visible levels and supports loose edits', async t => {
  const { writeGaussianPack } = await import('../scripts/pack-gaussian-chunks.mjs');
  const { writeGaussianArchive } = await import('../scripts/pack-gaussian-archive.mjs');
  const { inspectGaussianChunkManifest, createGaussianChunkStream } = await import('../webgpu.mjs');
  const cli = require('../cli/stream-splat-edit.js');
  const api = await import('../src/gaussian-chunks.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ink-gaussian-archive-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const world = fixture();
  await writeGaussianPack(world, directory, { cellSize: .5, voxelSizes: [0] });
  const input = path.join(directory, 'manifest.json');
  const { file, manifest } = await writeGaussianArchive(input);
  assert.equal((await writeGaussianArchive(input)).manifest.archive.file, manifest.archive.file);
  const { manifest: copy } = await writeGaussianArchive(file);
  assert.deepEqual(copy, manifest);
  assert.equal(path.basename(file), 'manifest.archive.json');
  const archive = fs.readFileSync(path.join(directory, manifest.archive.file));
  const bad = structuredClone(manifest);
  bad.chunks[1].levels[0].offset = bad.chunks[0].levels[0].offset;
  assert.throws(() => inspectGaussianChunkManifest(bad), /disjoint ranges/);
  bad.chunks[1].levels[0].offset = archive.length;
  assert.throws(() => inspectGaussianChunkManifest(bad), /outside its archive/);
  for (const chunk of manifest.chunks) {
    const level = chunk.levels[0], payload = fs.readFileSync(path.join(directory, level.file));
    assert.deepEqual(archive.subarray(level.offset, level.offset + level.payloadBytes), payload);
    fs.unlinkSync(path.join(directory, level.file));
  }
  const requests = [], chunks = [];
  const renderer = {
    maxSplats: 16,
    uploadChunk(data, { order }) {
      chunks[order] = data;
      return { order, count: data.length / 16, bytes: data.byteLength + 16, cpuMs: 0, dispose() {} };
    },
    renderChunks(_target, _world, handles) { return { total: handles.length }; }
  };
  const stream = createGaussianChunkStream(renderer, Ink.load().KIT, manifest, {
    url: 'https://example.invalid/manifest.archive.json', budgetBytes: 1024, maxSplats: 16,
    startsPerFrame: 3, concurrency: 3,
    fetch(url, { headers }) {
      requests.push([url.href, headers.Range]);
      return new Response(archive, { status: 206, headers: { 'Content-Range': 'bytes 0-191/192' } });
    }
  });
  t.after(() => stream.dispose());
  const target = { width: 160, height: 100 };
  stream.render(target);
  await stream.ready();
  assert.equal(stream.render(target).total, 3);
  for (let row = 0; row < 3; row++) assert.deepEqual(chunks[row], world.data.slice(row * 16, (row + 1) * 16));
  assert.deepEqual(requests, [['https://example.invalid/' + manifest.archive.file + '?r=0-191', 'bytes=0-191']]);

  const indexed = cli.index(manifest);
  const patch = { format: 'ink-studio/stream-splat-patch', version: 1, asset: indexed.edit.asset, epoch: indexed.epoch,
    edits: [{ id: indexed.chunks[0].id + '/0', pigment: 0x0011ff }] };
  const { next, content } = cli.edit(api, Ink.load().KIT, indexed, directory, patch);
  for (const entry of content) cli.publish(directory, entry.file, entry.bytes);
  const [edited, untouched] = next.chunks;
  assert.equal(edited.levels[0].offset, undefined);
  assert.equal(untouched.levels[0].offset, indexed.chunks[1].levels[0].offset);
  assert.deepEqual(cli.loadLevel(directory, api, untouched.levels[0], next.archive).data, chunks[1]);
});

test('merged byte range requests keep their remaining readers when one chunk is canceled', async () => {
  const { createGaussianPayloadReader } = await import('../src/webgpu/gaussian-payload-reader.mjs');
  const url = new URL('https://example.invalid/archive.bin');
  const page = offset => ({ size: 2, range: { url, offset, bytes: 4 } });
  let issued, finish, requests = 0;
  const request = createGaussianPayloadReader((address, { signal, headers }) => {
    requests++;
    assert.equal(address.search, '?r=0-3');
    assert.equal(headers.Range, 'bytes=0-3');
    issued = signal;
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      finish = () => resolve(new Response(new Uint8Array([1, 2, 3, 4]),
        { status: 206, headers: { 'Content-Range': 'bytes 0-3/4' } }));
    });
  });
  const first = new AbortController(), second = new AbortController();
  const canceled = assert.rejects(request(page(0), first.signal), { name: 'AbortError' });
  const kept = request(page(2), second.signal);
  await Promise.resolve();
  assert.equal(requests, 1);
  first.abort();
  await canceled;
  assert.equal(issued.aborted, false);
  finish();
  assert.deepEqual(await kept, Uint8Array.of(3, 4));

  const a = new AbortController(), b = new AbortController();
  const gone = Promise.all([assert.rejects(request(page(0), a.signal)), assert.rejects(request(page(2), b.signal))]);
  await Promise.resolve();
  a.abort();
  b.abort();
  await gone;
  assert.equal(issued.aborted, true);

  const ignoredRange = createGaussianPayloadReader(() => new Response(new Uint8Array(4)));
  await assert.rejects(ignoredRange(page(0), second.signal), /invalid HTTP range/);
});

test('inline archive previews can publish the first visible chunks without a range fetch', async t => {
  const { writeGaussianPack } = await import('../scripts/pack-gaussian-chunks.mjs');
  const { writeGaussianArchive } = await import('../scripts/pack-gaussian-archive.mjs');
  const { inspectGaussianChunkManifest, createGaussianChunkStream } = await import('../webgpu.mjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ink-gaussian-preview-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const world = fixture();
  await writeGaussianPack(world, directory, { cellSize:.5, voxelSizes:[0] });
  const { manifest } = await writeGaussianArchive(path.join(directory,'manifest.json'), {bootstrapBytes:192});
  assert.equal(manifest.chunks.filter(chunk=>chunk.levels[0].inline!==undefined).length,3);
  const invalid = structuredClone(manifest);
  invalid.chunks[0].levels[0].inline = 'bad';
  assert.throws(()=>inspectGaussianChunkManifest(invalid),/Invalid inline/);
  let requested=0;
  const seen=[];
  const renderer={
    maxSplats:16,
    uploadChunk(data,{order}) {
      seen[order]=data;
      return { order,count:data.length/16,bytes:data.byteLength+16,cpuMs:0,dispose(){} };
    },
    renderChunks(_target,_world,handles) { return {total:handles.length}; }
  };
  const stream=createGaussianChunkStream(renderer,Ink.load().KIT,manifest,{
    url:'https://example.invalid/manifest.archive.json',budgetBytes:1024,maxSplats:16,startsPerFrame:3,concurrency:3,
    fetch(){requested++;throw new Error('An inline chunk reached fetch');}
  });
  t.after(()=>stream.dispose());
  const frame={width:160,height:100};
  stream.render(frame);
  await stream.ready();
  const report=stream.render(frame);
  assert.equal(report.total,3);
  assert.equal(report.stream.payloadBytes,0);
  assert.equal(requested,0);
  assert.deepEqual(seen.flatMap(rows=>[...rows]),[...world.data]);
});
