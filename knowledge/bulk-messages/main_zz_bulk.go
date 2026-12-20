package main

import (
	"fmt"
	"os"
	"strconv"

	"github.com/iiw/freesia-messenger/clients/freesia-cli/internal/engine"
)

func cmdBulk(e *engine.Engine, a []string) error {
	n, _ := strconv.Atoi(a[1])
	texts := make([]string, n)
	for i := range texts {
		texts[i] = fmt.Sprintf("Сообщение %d из %d", i+1, n)
	}
	key, err := e.Resolve(a[0])
	if err != nil {
		return err
	}
	return e.SendBulk(key, texts, 100, func(k int) { fmt.Fprintf(os.Stderr, "%d\n", k) })
}
