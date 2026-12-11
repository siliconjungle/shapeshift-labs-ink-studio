const maximumSpanBytes = 512 * 1024;

async function readPayload(response, size, signal, label) {
  signal.throwIfAborted();
  const reader = response.body?.getReader();
  if (!reader) throw new Error(label + ' response has no binary body');
  const cancel = () => reader.cancel().catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  let offset = 0;
  try {
    const data = new Uint8Array(size);
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > data.length) throw new RangeError(label + ' exceeds its byte reservation');
      data.set(value, offset);
      offset += value.byteLength;
    }
    signal.throwIfAborted();
    if (offset !== data.length) throw new RangeError(label + ' response ended before the reserved byte count');
    return data;
  } finally {
    signal.removeEventListener('abort', cancel);
    await cancel();
    reader.releaseLock();
  }
}

export function createChunkPayloadReader(fetchFile, kind = 'Gaussian') {
  const label = kind + ' chunk';
  let queued = [];

  async function requestRange(jobs) {
    const { range } = jobs[0].input;
    const start = range.offset, end = jobs.at(-1).end - 1;
    const url = new URL(range.url);
    // Distinct ranges can be cached independently by browsers and CDNs.
    url.searchParams.set('r', start + '-' + end);
    const controller = new AbortController();
    const { signal } = controller;
    let active = jobs.length;
    for (const job of jobs) {
      job.abort = () => {
        job.reject(job.signal.reason);
        if (--active === 0) controller.abort(job.signal.reason);
      };
      job.signal.addEventListener('abort', job.abort, { once: true });
    }
    try {
      const response = await fetchFile(url, { signal, headers: { Range: 'bytes=' + start + '-' + end } });
      if (response.status !== 206 || response.headers.get('Content-Range') !== 'bytes ' + start + '-' + end + '/' + range.bytes) {
        await response.body?.cancel();
        throw new Error(kind + ' archive response has an invalid HTTP range (' + response.status + ')');
      }
      const bytes = await readPayload(response, end - start + 1, signal, label);
      for (const job of jobs) {
        if (!job.signal.aborted) job.resolve(bytes.subarray(job.input.range.offset - start, job.end - start));
      }
    } catch (error) {
      for (const job of jobs) job.reject(error);
    } finally {
      for (const job of jobs) job.signal.removeEventListener('abort', job.abort);
    }
  }

  function flush() {
    const ready = queued.filter(job => {
      if (!job.signal.aborted) return true;
      job.reject(job.signal.reason);
      return false;
    });
    queued = [];
    ready.sort((a, b) => a.input.range.url.href.localeCompare(b.input.range.url.href) ||
      a.input.range.offset - b.input.range.offset);
    let batch = [];
    for (const job of ready) {
      const first = batch[0], last = batch.at(-1);
      if (first && (last.end !== job.input.range.offset ||
          first.input.range.url.href !== job.input.range.url.href || first.input.range.bytes !== job.input.range.bytes ||
          job.end - first.input.range.offset > maximumSpanBytes)) {
        void requestRange(batch);
        batch = [];
      }
      batch.push(job);
    }
    if (batch.length) void requestRange(batch);
  }

  return async (input, signal) => {
    signal.throwIfAborted();
    if (input.range) return new Promise((resolve, reject) => {
      if (!queued.length) queueMicrotask(flush);
      queued.push({ input, signal, resolve, reject, end: input.range.offset + input.size });
    });
    const response = await fetchFile(input.url, { signal });
    if (!response.ok) throw new Error(label + ' request failed with HTTP ' + response.status);
    return readPayload(response, input.size, signal, label);
  };
}
