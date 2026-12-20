package platform

import (
	"reflect"
	"sync"
)

// Bus delivers events synchronously to the handlers subscribed to their
// type, in the order of subscription. Publishers call Publish after their
// transaction has committed.
type Bus struct {
	mu       sync.RWMutex
	handlers map[reflect.Type][]func(any)
}

// NewBus creates an event bus.
func NewBus() *Bus { return &Bus{handlers: map[reflect.Type][]func(any){}} }

// Subscribe registers a handler for events of type T.
func Subscribe[T any](b *Bus, h func(T)) {
	t := reflect.TypeFor[T]()
	b.mu.Lock()
	b.handlers[t] = append(b.handlers[t], func(e any) { h(e.(T)) })
	b.mu.Unlock()
}

// Publish delivers an event to every handler of its type.
func Publish[T any](b *Bus, e T) {
	b.mu.RLock()
	hs := b.handlers[reflect.TypeFor[T]()]
	b.mu.RUnlock()
	for _, h := range hs {
		h(e)
	}
}
