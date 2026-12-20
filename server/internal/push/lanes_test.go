package push

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func created(r *http.Request) (*http.Response, error) {
	return &http.Response{StatusCode: http.StatusCreated, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("")), Request: r}, nil
}

const fcm, apple = "https://fcm.googleapis.com", "https://web.push.apple.com"

// testService makes a service without a database whose requests go to rt.
func testService(t *testing.T, log io.Writer, rt roundTrip) *Service {
	priv, _, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	s, err := New(nil, Options{Enabled: true, PrivateKey: priv, Hosts: []string{"fcm.googleapis.com", "*.push.apple.com"}},
		slog.New(slog.NewTextHandler(log, nil)))
	if err != nil {
		t.Fatal(err)
	}
	s.client = &http.Client{Transport: rt, Timeout: 30 * time.Second}
	return s
}

// A push service that cannot be reached delays the pushes of no other, and
// those that wait for it are given up soon.
func TestUnreachableServiceDelaysNoOther(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		arrived := make(chan time.Time, 1)
		var tries atomic.Int32
		s := testService(t, io.Discard, func(r *http.Request) (*http.Response, error) {
			if r.URL.Host == "web.push.apple.com" {
				arrived <- time.Now()
				return created(r)
			}
			tries.Add(1)
			time.Sleep(10 * time.Second) // packets dropped: the dial runs into its timeout
			return nil, errors.New("i/o timeout")
		})
		began := time.Now()
		for i := range 500 {
			s.send(fmt.Sprintf("%s/%d", fcm, i), false, nil)
		}
		s.send(apple+"/a", false, nil)
		if d := (<-arrived).Sub(began); d > 0 {
			t.Errorf("the other service's push left after %v", d)
		}
		synctest.Wait()
		if n := tries.Load(); n != senders {
			t.Errorf("%d requests at a time to one service, want %d", n, senders)
		}
		// Before the third failure is counted, two senders may take one more each.
		time.Sleep(21 * time.Second)
		synctest.Wait()
		s.mu.Lock()
		l := s.lanes["fcm.googleapis.com"]
		waiting, running := len(l.queue), l.running
		s.mu.Unlock()
		if waiting != 0 || running != 0 || tries.Load() > senders+maxFailures-1 {
			t.Errorf("after 21 s: %d waiting, %d senders, %d requests", waiting, running, tries.Load())
		}
	})
}

// A service is left alone for a while only after several failures in a
// row, gets pushes again after it, and is named in the log once, without
// the endpoint.
func TestUnreachableServiceRests(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var log bytes.Buffer
		var tries int
		up := false
		s := testService(t, &log, func(r *http.Request) (*http.Response, error) {
			tries++
			if up {
				return created(r)
			}
			return nil, errors.New("connection refused")
		})
		s.gap = 0
		push := func(want int, what string) {
			t.Helper()
			s.send(fcm+"/secret-device", false, nil)
			synctest.Wait()
			if tries != want {
				t.Fatalf("%s: %d requests, want %d", what, tries, want)
			}
		}
		push(1, "first failure")
		up = true
		push(2, "one failure is nothing")
		up = false
		push(3, "down again")
		push(4, "down again")
		push(5, "the third in a row")
		push(5, "resting")
		time.Sleep(pauseFor)
		push(6, "after the rest")
		push(6, "resting again")
		time.Sleep(pauseFor)
		up = true
		push(7, "back")
		push(8, "back")
		got := log.String()
		if strings.Count(got, "cannot be reached") != 1 || !strings.Contains(got, "connection refused") || strings.Contains(got, "secret-device") {
			t.Errorf("log: %s", got)
		}
	})
}

// A push that waits for a sender is not queued twice, and its lane is
// bounded.
func TestLaneIsBounded(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		release := make(chan bool)
		var sent, sentA atomic.Int32
		s := testService(t, io.Discard, nil)
		s.gap = 0
		s.deliver = func(endpoint, _ string) {
			<-release
			sent.Add(1)
			if endpoint == fcm+"/a" {
				sentA.Add(1)
			}
		}
		for i := range senders {
			s.send(fmt.Sprintf("%s/busy%d", fcm, i), false, nil)
		}
		synctest.Wait()
		for range 5 {
			s.send(fcm+"/a", true, nil)
		}
		for i := range maxQueue + 10 {
			s.send(fmt.Sprintf("%s/%d", fcm, i), false, nil)
		}
		close(release)
		synctest.Wait()
		if n := sent.Load(); n != senders+maxQueue {
			t.Errorf("%d pushes sent, want %d", n, senders+maxQueue)
		}
		if n := sentA.Load(); n != 1 {
			t.Errorf("%d pushes to the endpoint that waited", n)
		}
	})
}
