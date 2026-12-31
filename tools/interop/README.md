# Interoperability check

| File | Purpose |
|---|---|
| `run.sh` | Builds the console client and runs `interop.mjs` in a temporary directory |
| `interop.mjs` | Drives the console client (`clients/freesia-cli`) and the PWA's protocol core (`clients/freesia-pwa/js/client.js`, in Node) against one server |

The two clients share no code; they agree only through the protocol draft and the test vectors. This check proves they also work with each other: the PWA makes a direct chat that the console client joins, a file goes each way and arrives byte for byte, in a group made by the console client each side confirms the other's authorship through their direct chat, history files go both ways, a message written while the PWA's connection is down arrives once it reconnects, a record stored twice shows once on both, the PWA shows the console client's reply and quote as messages of a newer version while the console client reads such answers written with the PWA's code, and each client signs in as a second device of the other's account and reads its chat.

```sh
server/scripts/dev.sh --env /tmp/freesia.env     # leave it running
set -a; . /tmp/freesia.env; set +a
tools/interop/run.sh
```

Every line of the output starts with `ok` or `FAIL`; the exit status is non-zero on any failure.
