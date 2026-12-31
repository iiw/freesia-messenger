# ZIP files of history exports: writing and checking them

**Situation.** Before changing how a client writes or reads the ZIP of a history export with files (`clients/freesia-pwa/js/zip.js`, the console client's `export --files` in `internal/engine/history.go` and `import` in `imports.go`), or when one client cannot read the other's ZIP. Does not apply to the plain JSON export.

**Essence.**

- The PWA has no build step and no third-party packages, so `js/zip.js` is its own ZIP writer and reader (about 250 lines). The writer stores entries (method 0) and builds a `Blob` from the files' own `Blob`s (`fileStore.blob(key)`; on OPFS a `File` from `getFile()`, which works outside workers). A large video is then read from disk while the download runs, never held in memory. The CRC-32 is computed first by reading each `Blob` in 4 MiB slices.
- ZIP64 is written only when a size, an offset or the entry count needs it. `writeZip(files, {zip64: true})` forces it, so the ZIP64 path can be tested without writing 4 GiB.
- The reader reads stored entries, and deflated ones through `DecompressionStream('deflate-raw')`. The console client writes `history.json` deflated (Go's `archive/zip` default when the method is Deflate), so a PWA without `DecompressionStream` could not read a console client's ZIP.
- **Go's `archive/zip` checks the CRC-32 only when an entry is read to EOF, and skips the check when the stored CRC is 0** (`src/archive/zip/reader.go`: `if r.f.CRC32 != 0 && r.hash.Sum32() != r.f.CRC32`). A reader that must refuse a damaged file has to read every entry to the end, and cannot rely on the check for an entry whose CRC field says 0. The PWA compares `crcOf(blob) === entry.crc` itself, so a CRC of 0 is checked there.
- `path` in `history.json` is only a lookup key among the ZIP's entries. Neither client ever uses it, or an entry name, as a name on disk. Archive files are stored under the client's own names: PWA `archive/<id>/<n>`, console client `imports/<n>.files/<i>`.

**How to verify.**

1. Python's standard library reads what `writeZip` writes, with and without ZIP64:
   ```sh
   python3 -I -c "import zipfile; z=zipfile.ZipFile('out.zip'); print(z.testzip(), [(i.filename, i.file_size) for i in z.infolist()])"
   unzip -t out.zip
   ```
   `testzip()` returns `None` when every CRC matches.
2. A deflated ZIP for the reader's test: `python3 -I -c "import zipfile; zipfile.ZipFile('py.zip','w',zipfile.ZIP_DEFLATED).writestr('history.json','{}')"`.
3. `clients/freesia-pwa/test/zip.test.js` covers the round trip and refusals. `tools/interop/run.sh` checks both clients' ZIPs both ways ("history with files PWA -> CLI", "CLI -> PWA").

**Pitfalls.**

- To test a spoiled CRC, write a correct ZIP and then change a byte of the entry's data in the output. `writeZip` computes the CRC from the data, so it cannot write a wrong one. `test/archives.test.js` finds the bytes by searching for a known content.
- The console client keeps no copy of files it sent (it sends them from their path), so its export or deleted-chat archive holds only the files it downloaded. The PWA keeps a sent file under `file/<id>` from the upload, so its export includes those.

**Source.** Files in history exports and deleted chats kept as archives, 2026-12-14. The author answered "add" to adding downloaded files to exports (plan 3.8, point 1).
