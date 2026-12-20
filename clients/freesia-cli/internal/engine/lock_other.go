//go:build !unix && !windows

package engine

// Lock takes no lock on systems that are neither Unix nor Windows
// (js/wasm, wasip1, plan9): there, nothing stops two commands from
// using one home at the same time.
func Lock(home string) (func(), error) {
	if err := EnsureHome(home); err != nil {
		return nil, err
	}
	return func() {}, nil
}
