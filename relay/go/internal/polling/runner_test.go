package polling

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"sync"
	"testing"
)

type fetchFunc func(context.Context, Scope) (Listing, error)

func (f fetchFunc) Fetch(ctx context.Context, s Scope) (Listing, error) {
	return f(ctx, s)
}

// Test-only transactional store models the Store contract. It is not designed
// for deployment and has no durability across process restarts.
type memoryStore struct {
	mu                      sync.Mutex
	scope                   Scope
	sequence                uint64
	revision                uint64
	cursor                  *Cursor
	prefs                   Preferences
	outbox                  []Notification
	beginErr, commitErr     error
	beginCount, commitCount int
}

func (m *memoryStore) Begin(_ context.Context, s Scope) (Lease, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.beginCount++
	if m.beginErr != nil {
		return Lease{}, m.beginErr
	}
	if s != m.scope {
		return Lease{}, ErrScope
	}
	m.sequence++
	return Lease{Sequence: m.sequence, Revision: fmt.Sprint(m.revision), Cursor: m.cursor, Preferences: m.prefs}, nil
}

func (m *memoryStore) Commit(_ context.Context, s Scope, revision string, change Transition) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.commitCount++
	if m.commitErr != nil {
		return m.commitErr
	}
	if s != m.scope || change.Next.Scope != s {
		return ErrScope
	}
	if revision != fmt.Sprint(m.revision) {
		return ErrConflict
	}
	for _, notification := range change.Notifications {
		for _, existing := range m.outbox {
			if notification.Key == existing.Key {
				return ErrConflict
			}
		}
	}
	m.revision++
	m.cursor = &change.Next
	m.outbox = append(m.outbox, change.Notifications...)
	return nil
}

func newMemoryStore(t *testing.T) *memoryStore {
	t.Helper()
	s, err := NormalizeScope(testScope)
	if err != nil {
		t.Fatal(err)
	}
	return &memoryStore{scope: s, prefs: enabled}
}

func listed(ids ...string) fetchFunc {
	return func(_ context.Context, s Scope) (Listing, error) {
		return Listing{Scope: s, Complete: true, Items: snapshot(s, 1, ids...).Items}, nil
	}
}

func TestRunnerCommitsCursorAndOutbox(t *testing.T) {
	ctx := context.Background()
	store := newMemoryStore(t)
	first, err := RunOnce(ctx, testScope, listed("existing"), store)
	if err != nil || store.cursor.Sequence != 1 || len(first.Notifications) != 0 {
		t.Fatalf("baseline: %+v %v", first, err)
	}
	next, err := RunOnce(ctx, testScope, listed("new", "existing"), store)
	if err != nil {
		t.Fatal(err)
	}
	assertIDs(t, notificationIDs(next), []string{"new"})
	if !reflect.DeepEqual(store.outbox, next.Notifications) || !reflect.DeepEqual(*store.cursor, next.Next) {
		t.Fatal("cursor and outbox did not advance together")
	}
	repeat, err := RunOnce(ctx, testScope, listed("new", "existing"), store)
	if err != nil || len(repeat.Notifications) != 0 || len(store.outbox) != 1 {
		t.Fatalf("repeat: %+v %v", repeat, err)
	}
}

func TestRunnerFailureNeverLosesPendingItem(t *testing.T) {
	ctx := context.Background()
	store := newMemoryStore(t)
	if _, err := RunOnce(ctx, testScope, listed("existing"), store); err != nil {
		t.Fatal(err)
	}
	transient := errors.New("synthetic transient")
	cases := []struct {
		name  string
		fetch fetchFunc
		set   func()
		want  error
	}{
		{"read failed", func(context.Context, Scope) (Listing, error) { return Listing{}, transient }, func() {}, transient},
		{"partial", func(_ context.Context, s Scope) (Listing, error) {
			return Listing{Scope: s, Items: []Item{{ID: "new"}}}, nil
		}, func() {}, ErrIncomplete},
		{"wrong account", func(_ context.Context, s Scope) (Listing, error) {
			s.AccountID = "another"
			return Listing{Scope: s, Complete: true}, nil
		}, func() {}, ErrScope},
		{"invalid scope", func(context.Context, Scope) (Listing, error) { return Listing{Complete: true}, nil }, func() {}, ErrInvalid},
		{"invalid item", listed("not an id"), func() {}, ErrInvalid},
		{"store failure", listed("existing", "new"), func() { store.commitErr = transient }, transient},
		{"begin failure", listed("existing", "new"), func() { store.beginErr = transient }, transient},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tc.set()
			result, err := RunOnce(ctx, testScope, tc.fetch, store)
			store.beginErr, store.commitErr = nil, nil
			if !errors.Is(err, tc.want) || !reflect.DeepEqual(result, Transition{}) {
				t.Fatalf("got %+v %v", result, err)
			}
			assertIDs(t, store.cursor.IDs, []string{"existing"})
			if len(store.outbox) != 0 {
				t.Fatal("partial commit")
			}
		})
	}
	result, err := RunOnce(ctx, testScope, listed("existing", "new"), store)
	if err != nil {
		t.Fatal(err)
	}
	assertIDs(t, notificationIDs(result), []string{"new"})
}

func TestRunnerConcurrentSnapshotsCommitAtMostOne(t *testing.T) {
	ctx := context.Background()
	store := newMemoryStore(t)
	if _, err := RunOnce(ctx, testScope, listed("existing"), store); err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	release := make(chan struct{})
	done := make(chan error, 1)
	go func() {
		_, err := RunOnce(ctx, testScope, fetchFunc(func(ctx context.Context, s Scope) (Listing, error) {
			close(started)
			<-release
			return listed("existing", "older")(ctx, s)
		}), store)
		done <- err
	}()
	<-started
	newer, err := RunOnce(ctx, testScope, listed("existing", "newer"), store)
	if err != nil {
		t.Fatal(err)
	}
	close(release)
	if err := <-done; !errors.Is(err, ErrConflict) {
		t.Fatalf("out-of-order poll committed: %v", err)
	}
	assertIDs(t, store.cursor.IDs, []string{"existing", "newer"})
	if len(store.outbox) != 1 || store.outbox[0].Key != newer.Notifications[0].Key {
		t.Fatal("stale snapshot corrupted outbox")
	}
}

func TestRunnerPreferenceChangeInvalidatesPendingPoll(t *testing.T) {
	ctx := context.Background()
	store := newMemoryStore(t)
	if _, err := RunOnce(ctx, testScope, listed(), store); err != nil {
		t.Fatal(err)
	}
	_, err := RunOnce(ctx, testScope, fetchFunc(func(ctx context.Context, s Scope) (Listing, error) {
		store.mu.Lock()
		store.prefs = Preferences{}
		store.revision++
		store.mu.Unlock()
		return listed("new")(ctx, s)
	}), store)
	if !errors.Is(err, ErrConflict) || len(store.outbox) != 0 {
		t.Fatalf("preference change not respected: %v", err)
	}
	result, err := RunOnce(ctx, testScope, listed("new"), store)
	if err != nil || len(result.Notifications) != 0 || len(store.outbox) != 0 {
		t.Fatalf("opt-out leaked: %+v %v", result, err)
	}
}

type storeFunc struct {
	begin  func(context.Context, Scope) (Lease, error)
	commit func(context.Context, Scope, string, Transition) error
}

func (s storeFunc) Begin(c context.Context, b Scope) (Lease, error) { return s.begin(c, b) }
func (s storeFunc) Commit(c context.Context, b Scope, r string, n Transition) error {
	return s.commit(c, b, r, n)
}

func TestRunnerRejectsBadLeaseBeforeFetch(t *testing.T) {
	ctx := context.Background()
	base := newMemoryStore(t)
	badLeases := []Lease{
		{},
		{Sequence: 1},
		{Sequence: 1, Revision: "r", Cursor: &Cursor{Version: CursorVersion, Scope: base.scope, Sequence: 1}},
	}
	for _, lease := range badLeases {
		store := storeFunc{begin: func(context.Context, Scope) (Lease, error) { return lease, nil }, commit: func(context.Context, Scope, string, Transition) error { t.Fatal("unexpected commit"); return nil }}
		_, err := RunOnce(ctx, testScope, fetchFunc(func(context.Context, Scope) (Listing, error) { t.Fatal("unexpected fetch"); return Listing{}, nil }), store)
		if err == nil {
			t.Fatal("invalid lease accepted")
		}
	}
	bad := testScope
	bad.AccountID = ""
	if _, err := RunOnce(ctx, bad, listed(), base); !errors.Is(err, ErrInvalid) || base.beginCount != 0 {
		t.Fatalf("invalid scope reached store: %v", err)
	}
}

func TestRunnerCancellationBeforeAndAfterFetch(t *testing.T) {
	base := newMemoryStore(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := RunOnce(ctx, testScope, listed(), base); !errors.Is(err, context.Canceled) || base.beginCount != 0 {
		t.Fatalf("canceled poll began: %v", err)
	}
	ctx, cancel = context.WithCancel(context.Background())
	store := storeFunc{begin: func(c context.Context, s Scope) (Lease, error) {
		lease, err := base.Begin(c, s)
		cancel()
		return lease, err
	}, commit: func(context.Context, Scope, string, Transition) error { t.Fatal("unexpected commit"); return nil }}
	if _, err := RunOnce(ctx, testScope, fetchFunc(func(context.Context, Scope) (Listing, error) { t.Fatal("unexpected fetch"); return Listing{}, nil }), store); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled lease fetched: %v", err)
	}
	ctx, cancel = context.WithCancel(context.Background())
	if _, err := RunOnce(ctx, testScope, fetchFunc(func(c context.Context, s Scope) (Listing, error) { cancel(); return listed("new")(c, s) }), base); !errors.Is(err, context.Canceled) || base.commitCount != 0 {
		t.Fatalf("canceled fetch committed: %v", err)
	}
}
