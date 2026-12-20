package engine

import (
	"errors"
	"testing"
)

// One command at a time per home.
func TestLock(t *testing.T) {
	home := t.TempDir()
	unlock, err := Lock(home)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Lock(home); !errors.Is(err, ErrLocked) {
		t.Errorf("a second lock: %v", err)
	}
	unlock()
	unlock, err = Lock(home)
	if err != nil {
		t.Fatalf("after unlocking: %v", err)
	}
	unlock()
}

// An error keeps its advice through wrapping, apart from its text.
func TestAdvice(t *testing.T) {
	err := withAdvice(ErrAccountStopped, "Sign in again.")
	if err.Error() != ErrAccountStopped.Error() || !errors.Is(err, ErrAccountStopped) {
		t.Errorf("error %q", err)
	}
	joined := errors.Join(err, errors.New("the state could not be saved"))
	if Advice(joined) != "Sign in again." {
		t.Errorf("advice %q", Advice(joined))
	}
	if got := Explain(Advise("a", "B.")); got != "a\nB." {
		t.Errorf("explain %q", got)
	}
	if got := Explain(errors.New("a")); got != "a" {
		t.Errorf("explain %q", got)
	}
}
