package engine

// ErrLocked is returned by Lock when another process uses the home.
var ErrLocked = Advise("another freesia-cli process is using this home", "Wait until it ends, or stop listen.")
