// A file store on the origin private file system: the same interface as
// MemoryFileStore in files.js, run by opfs-worker.js.

export class OPFSFileStore {
  /**
   * Whether the browser has OPFS. Synchronous access handles exist only
   * inside workers, so they cannot be checked from the page; every
   * browser with OPFS in workers has them.
   */
  static supported() {
    return typeof Worker === 'function' && !!navigator.storage?.getDirectory;
  }

  constructor() {
    this.worker = new Worker(new URL('./opfs-worker.js', import.meta.url));
    this.next = 1;
    this.pending = new Map();
    this.worker.onmessage = (e) => {
      const { id, ok, result, error, name } = e.data;
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (ok) p.resolve(result);
      else {
        const err = new Error(error);
        if (typeof name === 'string' && name) err.name = name; // QuotaExceededError: the device is full
        p.reject(err);
      }
    };
  }

  _call(op, args = {}, transfer = []) {
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, op, ...args }, transfer);
    });
  }

  write(key, offset, bytes) { return this._call('write', { key, offset, bytes: bytes.slice() }); }
  read(key, offset, length) { return this._call('read', { key, offset, length }); }
  size(key) { return this._call('size', { key }); }
  delete(key) { return this._call('delete', { key }); }
  /** Copies a Uint8Array, Blob or File into the store, in parts. */
  import(key, source) { return this._call('import', { key, source }); }
  keys() { return this._call('keys'); }

  /**
   * The file as a Blob read from disk as it is read, not held in memory
   * (a ZIP of an export); null if there is none. File handles' getFile()
   * works outside workers too; the name is the worker's (opfs-worker.js).
   */
  async blob(key) {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle('files', { create: true });
    try {
      return await (await dir.getFileHandle(encodeURIComponent(key).replace(/\./g, '%2E'))).getFile();
    } catch (e) {
      if (e.name === 'NotFoundError') return null;
      throw e;
    }
  }
  /** Bytes taken by all stored files. */
  usage() { return this._call('usage'); }
}
