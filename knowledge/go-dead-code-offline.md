# Finding dead Go code without network access

## Situation

Looking for unused functions, fields or parameters in `server/` or `clients/freesia-cli/` when downloading modules is not possible or not wanted.

## Essence

`go run golang.org/x/tools/cmd/deadcode@latest` needs x/tools plus newer go-cmp, x/mod and x/sync than the module cache held on 2026-12-12 (x/tools v0.44–v0.47 failed offline). `gopls` is installed in `~/go/bin` and works offline.

## Solution

```sh
cd clients/freesia-cli
~/go/bin/gopls check -severity=hint $(find . -name '*.go')
```

It reports unused parameters and modernize hints. For unused identifiers, count each name's occurrences over all `.go` files (tests included) with grep; a name that appears only at its declaration is dead. Persisted struct fields can be removed safely: `encoding/json` ignores unknown members when old state files are loaded.

## Source

Refactoring review of the console client, 2026-12-12.
