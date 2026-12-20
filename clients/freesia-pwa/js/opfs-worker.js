// The worker behind OPFSFileStore (opfs.js). Synchronous access handles
// exist only in dedicated workers, and they are the one OPFS write API that
// every supported browser has (Safari included).
//
// Requests: {id, op, key, offset, length, bytes, source}; answers:
// {id, ok: true, result} or {id, ok: false, error, name}.

const DIR = 'files';
const IMPORT_CHUNK = 4 * 1024 * 1024;

let dirPromise = null;
function dir() {
  if (!dirPromise) dirPromise = navigator.storage.getDirectory().then((root) => root.getDirectoryHandle(DIR, { create: true }));
  return dirPromise;
}

// Keys come from the client and may hold any character; file names may not.
const fileName = (key) => encodeURIComponent(key).replace(/\./g, '%2E');
const keyOf = (name) => decodeURIComponent(name);

async function withHandle(key, create, fn) {
  const d = await dir();
  let fh;
  try {
    fh = await d.getFileHandle(fileName(key), { create });
  } catch (e) {
    if (!create && e.name === 'NotFoundError') return fn(null);
    throw e;
  }
  const h = await fh.createSyncAccessHandle();
  try {
    return await fn(h);
  } finally {
    h.close();
  }
}

const ops = {
  async write({ key, offset, bytes }) {
    await withHandle(key, true, (h) => {
      h.write(bytes, { at: offset });
      h.flush();
    });
  },
  async read({ key, offset, length }) {
    return withHandle(key, false, (h) => {
      if (!h) throw new Error('no such file');
      const size = h.getSize();
      const n = Math.max(0, Math.min(length, size - offset));
      const out = new Uint8Array(n);
      if (n > 0) h.read(out, { at: offset });
      return out;
    });
  },
  async size({ key }) {
    return withHandle(key, false, (h) => (h ? h.getSize() : -1));
  },
  async delete({ key }) {
    const d = await dir();
    try {
      await d.removeEntry(fileName(key));
    } catch (e) {
      if (e.name !== 'NotFoundError') throw e;
    }
  },
  async import({ key, source }) {
    await withHandle(key, true, async (h) => {
      h.truncate(0);
      if (source instanceof Uint8Array) {
        h.write(source, { at: 0 });
      } else {
        for (let at = 0; at < source.size; at += IMPORT_CHUNK) {
          const part = new Uint8Array(await source.slice(at, at + IMPORT_CHUNK).arrayBuffer());
          h.write(part, { at });
        }
      }
      h.flush();
    });
  },
  async keys() {
    const d = await dir();
    const out = [];
    for await (const name of d.keys()) out.push(keyOf(name));
    return out;
  },
  async usage() {
    const d = await dir();
    let total = 0;
    for await (const [, handle] of d.entries()) {
      if (handle.kind === 'file') total += (await handle.getFile()).size;
    }
    return total;
  },
};

// One request at a time: a file has only one access handle at a time.
let queue = Promise.resolve();
self.onmessage = (e) => {
  const req = e.data;
  queue = queue.then(async () => {
    try {
      const result = await ops[req.op](req);
      const transfer = result instanceof Uint8Array ? [result.buffer] : [];
      self.postMessage({ id: req.id, ok: true, result }, transfer);
    } catch (err) {
      // the name tells a full device (QuotaExceededError) from other failures
      self.postMessage({ id: req.id, ok: false, error: String(err && err.message || err), name: err && err.name });
    }
  });
};
