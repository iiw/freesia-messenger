package main

import (
	"fmt"
	"os"
)

// stdout is the standard output of the commands. It remembers the first
// write that failed, such as one to a file on a full disk: what was
// meant to be printed must not count as shown to the user, above all a
// key or a message that would be marked read.
var stdout = &output{}

type output struct {
	err  error
	done bool // see workDone
}

// workDone says that the command has done its work: a line about it that
// cannot be written is no failure any more, or a script would do the work
// again.
func (o *output) workDone() { o.done = true }

func (o *output) Write(p []byte) (int, error) {
	n, err := os.Stdout.Write(p)
	if err != nil && o.err == nil && !o.done {
		o.err = fmt.Errorf("the output could not be written: %w", err)
	}
	return n, err
}

// printKey prints a key on a line of its own and returns an error when
// it could not be written.
func printKey(key []byte) error {
	fmt.Fprintln(stdout, string(key))
	return stdout.err
}
