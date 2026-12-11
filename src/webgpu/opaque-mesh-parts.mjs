// Child levels in the same manifest share the same payload descriptors.
export function createOpaqueMeshParts(read, upload, destroy) {
  const entries = new Map();

  function acquire(input) {
    let entry = entries.get(input);
    if (!entry) {
      const controller = new AbortController();
      entry = { input, controller, refs:0, pending:Promise.resolve().then(() => read(input,controller.signal)) };
      entries.set(input,entry);
    }
    entry.refs++;
    return entry;
  }

  function release(entry) {
    if (--entry.refs) return;
    entries.delete(entry.input);
    if (entry.mesh) destroy(entry.mesh);
    else {
      entry.controller.abort();
      return entry.pending;
    }
  }

  async function load(parts, signal) {
    signal.throwIfAborted();
    const leases = parts.map(acquire);
    let abort;
    const cancelled = new Promise((_,reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort',abort,{once:true});
    });
    try {
      const bytes = await Promise.race([Promise.all(leases.map(entry=>entry.pending)),cancelled]);
      signal.throwIfAborted();
      const meshes = leases.map((entry,i) => {
        if (!entry.mesh) {
          entry.mesh=upload(entry.input,bytes[i]);
          entry.pending=undefined;
        }
        return entry.mesh;
      });
      return {meshes,leases,bytes:meshes.reduce((sum,mesh)=>sum+mesh.bytes,0),count:meshes.reduce((sum,mesh)=>sum+mesh.count,0)};
    } catch (error) {
      // A superseded cut releases its claims without cancelling other readers.
      await Promise.allSettled(leases.map(release));
      throw error;
    } finally {
      signal.removeEventListener('abort',abort);
    }
  }

  return { load, release:group => group.leases.forEach(release) };
}
