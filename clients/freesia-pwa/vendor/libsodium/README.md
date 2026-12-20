# Vendored libsodium-wrappers 0.8.4

| File | Purpose |
|---|---|
| `libsodium.mjs` | `libsodium` 0.8.4, `dist/modules-esm/libsodium.mjs`, unchanged: libsodium 1.0.22 compiled to WebAssembly, the module embedded as base64 |
| `libsodium-wrappers.mjs` | `libsodium-wrappers` 0.8.4, `dist/modules-esm/libsodium-wrappers.mjs`, with one change (below) |
| `LICENSE` | The ISC license of both packages (the two files are identical) |

Source: the npm tarballs `libsodium-wrappers-0.8.4.tgz` and `libsodium-0.8.4.tgz`
(`npm pack libsodium-wrappers@0.8.4 libsodium@0.8.4`).

The only change: the first statement of `libsodium-wrappers.mjs`,
`import e from"libsodium";`, is replaced with `import e from"./libsodium.mjs";`.
A bare specifier needs an import map or a bundler; the client has neither,
and an inline import map would break the Content Security Policy.

SHA-256 of the files as vendored:

```
29087d1719326c68006fe88cd110110e6c198ea078bd9c417ba3975875c89819  libsodium.mjs
8f16ccb6411bea6fb4e15f46e01e64dd65ef80efeaf079e21f7996f0252ad77e  libsodium-wrappers.mjs
```

The original `libsodium-wrappers.mjs` has SHA-256
`1fd8ab3f39ed0bd1c12252190b557a367981c89e565be6e032895ad30283dcbf`.

The module instantiates WebAssembly from bytes, which the Content Security
Policy allows through `'wasm-unsafe-eval'`. It uses no `eval` and fetches
nothing. It loads in Node 24 and as a browser ES module without a bundler.

To update: fetch the new tarballs in a scratch folder outside the repository,
copy the two `dist/modules-esm/*.mjs` files and `LICENSE`, repeat the change,
update the hashes above and run `node --test clients/freesia-pwa/test/`.
