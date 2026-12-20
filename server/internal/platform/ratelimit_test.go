package platform

import (
	"net/netip"
	"testing"
	"time"
)

func TestWaitTakesNothing(t *testing.T) {
	l := NewLimiter[netip.Addr](10, time.Minute, 20)
	ip := netip.MustParseAddr("192.0.2.1")
	for i := 0; i < 1000; i++ {
		if d := l.Wait(ip); d != 0 {
			t.Fatalf("Wait reported %v after %d checks without events", d, i)
		}
	}
	for i := 0; i < 20; i++ {
		if d := l.Take(ip); d != 0 {
			t.Fatalf("Take %d of a burst of 20 refused: %v", i+1, d)
		}
	}
	if d := l.Wait(ip); d <= 0 || d > 6*time.Second {
		t.Fatalf("Wait on an empty bucket = %v, want (0, 6s]", d)
	}
	if d := l.Take(ip); d <= 0 {
		t.Fatal("Take on an empty bucket succeeded")
	}
}

func TestAllow(t *testing.T) {
	l := NewLimiter[netip.Addr](60, time.Minute, 2)
	ip := netip.MustParseAddr("192.0.2.2")
	got := []bool{l.Allow(ip), l.Allow(ip), l.Allow(ip)}
	if !got[0] || !got[1] || got[2] {
		t.Fatalf("a burst of 2 allowed %v, want exactly 2 events", got)
	}
}
