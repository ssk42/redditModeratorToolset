package pollstore

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ssk42/redditModeratorToolset/relay/go/internal/polling"
	"github.com/ssk42/redditModeratorToolset/relay/go/internal/ratelimit"
	"github.com/ssk42/redditModeratorToolset/relay/go/internal/testsupport"
)

type sourceFunc func(context.Context, polling.Scope) (polling.Listing, error)

func (f sourceFunc) Fetch(ctx context.Context, s polling.Scope) (polling.Listing, error) {
	return f(ctx, s)
}

func fullListing(ids ...string) sourceFunc {
	return func(_ context.Context, s polling.Scope) (polling.Listing, error) {
		items := make([]polling.Item, 0, len(ids))
		for _, id := range ids {
			items = append(items, polling.Item{ID: id})
		}
		return polling.Listing{Scope: s, Complete: true, Items: items}, nil
	}
}

func localTestDB(t *testing.T) *sql.DB {
	return testsupport.OpenPostgres(t, Schema, BudgetSchema, ScheduleSchema)
}

var dbScope = polling.Scope{AccountID: "fixture-user", Subreddit: "Example", Kind: polling.Queue}
var dbEnabled = polling.Preferences{Enabled: true}

func poll(t *testing.T, store *Store, scope polling.Scope, source polling.Fetcher) polling.Transition {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	result, err := polling.RunOnce(ctx, scope, source, store)
	if err != nil {
		t.Fatal(err)
	}
	return result
}

func countOutbox(t *testing.T, db *sql.DB, scope polling.Scope, condition string) int {
	t.Helper()
	scope, err := polling.NormalizeScope(scope)
	if err != nil {
		t.Fatal(err)
	}
	n := -1
	if err := db.QueryRow(`SELECT count(*) FROM relay_notification_outbox
		WHERE account_id=$1 AND subreddit=$2 AND source_kind=$3 `+condition,
		scope.AccountID, scope.Subreddit, scope.Kind).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestPostgresPollLifecycle(t *testing.T) {
	db := localTestDB(t)
	ctx := context.Background()
	store := New(db)
	if _, err := store.Begin(ctx, dbScope); !errors.Is(err, ErrNotEnrolled) {
		t.Fatalf("unknown scope: %v", err)
	}
	if err := store.SetPreferences(ctx, dbScope, dbEnabled); !errors.Is(err, ErrNotEnrolled) {
		t.Fatalf("unknown preference scope: %v", err)
	}
	if err := store.Enroll(ctx, dbScope, dbEnabled); err != nil {
		t.Fatal(err)
	}
	if err := store.Enroll(ctx, dbScope, polling.Preferences{}); !errors.Is(err, ErrAlreadyEnrolled) {
		t.Fatalf("duplicate enrollment reset state: %v", err)
	}
	other := dbScope
	other.AccountID = "other-fixture"
	mail := dbScope
	mail.Kind = polling.Modmail
	for _, scope := range []polling.Scope{other, mail} {
		if err := store.Enroll(ctx, scope, dbEnabled); err != nil {
			t.Fatal(err)
		}
		poll(t, store, scope, fullListing())
	}
	initial := poll(t, store, dbScope, fullListing("existing"))
	if initial.Next.Sequence != 1 || len(initial.Notifications) != 0 {
		t.Fatalf("incorrect baseline: %+v", initial)
	}
	for _, scope := range []polling.Scope{dbScope, other, mail} {
		result := poll(t, store, scope, fullListing("existing", "new"))
		want := 2
		if scope == dbScope {
			want = 1
		}
		if len(result.Notifications) != want || countOutbox(t, db, scope, "") != want {
			t.Fatalf("bad outbox for scope: %+v", result)
		}
	}
	// Reopen against the same database: no in-memory cursor dependency.
	reopened := New(db)
	repeated := poll(t, reopened, dbScope, fullListing("new", "existing"))
	if len(repeated.Notifications) != 0 || countOutbox(t, db, dbScope, "") != 1 {
		t.Fatal("reopened store duplicated notification")
	}
	// Re-saving equivalent preferences must not cancel existing notifications.
	if err := reopened.SetPreferences(ctx, dbScope, dbEnabled); err != nil {
		t.Fatal(err)
	}
	if countOutbox(t, db, dbScope, "AND canceled_at IS NULL") != 1 {
		t.Fatal("equivalent preferences canceled an event")
	}
	// A preference edit invalidates a lease and cancels only this scope's
	// undelivered outbox entries. Delivered and unrelated entries stay intact.
	lease, err := reopened.Begin(ctx, dbScope)
	if err != nil {
		t.Fatal(err)
	}
	s, _ := polling.NormalizeScope(dbScope)
	stale, err := polling.Plan(lease.Cursor, polling.Snapshot{
		Scope: s, Sequence: lease.Sequence, Complete: true, Items: []polling.Item{{ID: "later"}},
	}, lease.Preferences)
	if err != nil {
		t.Fatal(err)
	}
	if err := reopened.SetPreferences(ctx, dbScope, polling.Preferences{}); err != nil {
		t.Fatal(err)
	}
	if err := reopened.Commit(ctx, s, lease.Revision, stale); !errors.Is(err, polling.ErrConflict) {
		t.Fatalf("stale enabled preferences committed: %v", err)
	}
	if countOutbox(t, db, dbScope, "AND canceled_at IS NOT NULL") != 1 ||
		countOutbox(t, db, other, "AND canceled_at IS NULL") != 2 ||
		countOutbox(t, db, mail, "AND canceled_at IS NULL") != 2 {
		t.Fatal("preference edit affected unrelated outbox entries")
	}
	disabled := poll(t, reopened, dbScope, fullListing("existing", "later"))
	if len(disabled.Notifications) != 0 {
		t.Fatal("disabled scope produced notifications")
	}
	if err := reopened.SetPreferences(ctx, dbScope, dbEnabled); err != nil {
		t.Fatal(err)
	}
	reenabled := poll(t, reopened, dbScope, fullListing("later", "existing", "fresh"))
	if len(reenabled.Notifications) != 1 || reenabled.Notifications[0].ItemID != "fresh" {
		t.Fatal("re-enabling replayed backlog or missed fresh item")
	}
}

func TestPostgresOutOfOrderPollAndScopeLease(t *testing.T) {
	db := localTestDB(t)
	ctx := context.Background()
	store := New(db)
	s, _ := polling.NormalizeScope(dbScope)
	other := s
	other.AccountID = "second"
	for _, scope := range []polling.Scope{s, other} {
		if err := store.Enroll(ctx, scope, dbEnabled); err != nil {
			t.Fatal(err)
		}
		poll(t, store, scope, fullListing("old"))
	}
	makeChange := func(scope polling.Scope, lease polling.Lease, id string) polling.Transition {
		t.Helper()
		c, err := polling.Plan(lease.Cursor, polling.Snapshot{
			Scope: scope, Sequence: lease.Sequence, Complete: true, Items: []polling.Item{{ID: id}},
		}, lease.Preferences)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	old, err := store.Begin(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	newer, err := store.Begin(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	otherLease, err := store.Begin(ctx, other)
	if err != nil {
		t.Fatal(err)
	}
	if newer.Sequence != old.Sequence+1 || old.Sequence != otherLease.Sequence {
		t.Fatal("wrong durable sequence allocation")
	}
	if err := store.Commit(ctx, other, old.Revision, makeChange(other, otherLease, "wrong")); !errors.Is(err, polling.ErrInvalid) {
		t.Fatalf("scope lease was reusable across accounts: %v", err)
	}
	change := makeChange(s, newer, "newer")
	if err := store.Commit(ctx, s, newer.Revision, change); err != nil {
		t.Fatal(err)
	}
	if err := store.Commit(ctx, s, old.Revision, makeChange(s, old, "stale")); !errors.Is(err, polling.ErrConflict) {
		t.Fatalf("out-of-order poll committed: %v", err)
	}
	if err := store.Commit(ctx, s, newer.Revision, change); !errors.Is(err, polling.ErrConflict) {
		t.Fatalf("duplicate commit accepted: %v", err)
	}
	if countOutbox(t, db, s, "") != 1 || countOutbox(t, db, other, "") != 0 {
		t.Fatal("stale or wrong-account outbox entry persisted")
	}
}

func TestPostgresAtomicRollbackAndCorruptState(t *testing.T) {
	db := localTestDB(t)
	ctx := context.Background()
	store := New(db)
	s, _ := polling.NormalizeScope(dbScope)
	if err := store.Enroll(ctx, s, dbEnabled); err != nil {
		t.Fatal(err)
	}
	poll(t, store, s, fullListing("old"))
	lease, err := store.Begin(ctx, s)
	if err != nil {
		t.Fatal(err)
	}
	change, err := polling.Plan(lease.Cursor, polling.Snapshot{
		Scope: s, Sequence: lease.Sequence, Complete: true,
		Items: []polling.Item{{ID: "a"}, {ID: "z"}},
	}, lease.Preferences)
	if err != nil || len(change.Notifications) != 2 {
		t.Fatalf("bad fixture: %+v %v", change, err)
	}
	// Pre-insert the second key to force a duplicate in the actual batch.
	// No member of the batch or successor cursor may survive.
	z := change.Notifications[1]
	if _, err := db.Exec(`INSERT INTO relay_notification_outbox
		(account_id,subreddit,source_kind,notification_key,item_id,poll_sequence)
		VALUES ($1,$2,$3,$4,$5,$6)`, s.AccountID, s.Subreddit, s.Kind, z.Key, z.ItemID, int64(change.Next.Sequence)); err != nil {
		t.Fatal(err)
	}
	if err := store.Commit(ctx, s, lease.Revision, change); !errors.Is(err, ErrStorage) {
		t.Fatalf("duplicate outbox insert did not fail safely: %v", err)
	}
	if countOutbox(t, db, s, "") != 1 {
		t.Fatal("a nonduplicate batch entry survived rollback")
	}
	retry, err := store.Begin(ctx, s)
	if err != nil || retry.Cursor == nil || retry.Cursor.Sequence != 1 || len(retry.Cursor.IDs) != 1 || retry.Cursor.IDs[0] != "old" {
		t.Fatalf("cursor advanced despite failed transaction: %+v %v", retry, err)
	}
	if _, err := db.Exec(`DELETE FROM relay_notification_outbox WHERE notification_key=$1`, z.Key); err != nil {
		t.Fatal(err)
	}
	recovered := poll(t, store, s, fullListing("a", "z"))
	if len(recovered.Notifications) != 2 || countOutbox(t, db, s, "") != 2 {
		t.Fatal("retry lost a notification")
	}
	// Deliberately corrupt only the test cursor. A new poll must refuse the
	// malformed state without fetching or replacing the last cursor.
	if _, err := db.Exec(`UPDATE relay_poll_state SET cursor=cursor-'ids'
		WHERE account_id=$1 AND subreddit=$2 AND source_kind=$3`, s.AccountID, s.Subreddit, s.Kind); err != nil {
		t.Fatal(err)
	}
	_, err = polling.RunOnce(ctx, s, sourceFunc(func(context.Context, polling.Scope) (polling.Listing, error) {
		t.Fatal("corrupt saved cursor was silently reset")
		return polling.Listing{}, nil
	}), store)
	if !errors.Is(err, polling.ErrInvalid) || countOutbox(t, db, s, "") != 2 {
		t.Fatalf("corrupt cursor accepted: %v", err)
	}
}

func TestPostgresConcurrentAllocations(t *testing.T) {
	db := localTestDB(t)
	ctx := context.Background()
	store := New(db)
	s, _ := polling.NormalizeScope(dbScope)
	if err := store.Enroll(ctx, s, dbEnabled); err != nil {
		t.Fatal(err)
	}
	const n = 16
	type result struct {
		lease polling.Lease
		err   error
	}
	results := make(chan result, n)
	for i := 0; i < n; i++ {
		go func() { lease, err := store.Begin(ctx, s); results <- result{lease, err} }()
	}
	seen := map[uint64]bool{}
	for i := 0; i < n; i++ {
		r := <-results
		if r.err != nil || r.lease.Sequence == 0 || seen[r.lease.Sequence] {
			t.Fatalf("invalid concurrent allocation: %+v", r)
		}
		seen[r.lease.Sequence] = true
	}
	for i := uint64(1); i <= n; i++ {
		if !seen[i] {
			t.Fatal(fmt.Sprintf("missing allocation %d", i))
		}
	}
}

func fixtureBudgetConfig() ratelimit.Config {
	return ratelimit.Config{Global: ratelimit.Policy{Burst: 3, Refill: time.Hour}, PerAccount: ratelimit.Policy{Burst: 1, Refill: time.Hour}, MaxAccounts: 4, UnknownCooldown: time.Minute}
}

func makeBudget(t *testing.T, db *sql.DB, group string, config ratelimit.Config) *BudgetStore {
	t.Helper()
	b, err := NewBudget(db, group, config)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestPostgresSharedBudgetAndCooldown(t *testing.T) {
	db := localTestDB(t)
	ctx := context.Background()
	config := fixtureBudgetConfig()
	a := makeBudget(t, db, "app", config)
	b := makeBudget(t, db, "app", config)
	if err := a.Reserve(ctx, "a"); !errors.Is(err, ErrBudgetNotProvisioned) {
		t.Fatalf("unprovisioned budget admitted: %v", err)
	}
	if err := a.Provision(ctx); err != nil {
		t.Fatal(err)
	}
	if err := a.Reserve(ctx, "a"); err != nil {
		t.Fatal(err)
	}
	if err := b.Provision(ctx); err != nil {
		t.Fatal(err)
	}
	if err := b.Reserve(ctx, "a"); !errors.Is(err, ratelimit.ErrLimited) {
		t.Fatalf("second worker got a fresh account bucket: %v", err)
	}
	if err := b.Reserve(ctx, "b"); err != nil {
		t.Fatal(err)
	}
	if err := a.Reserve(ctx, "c"); err != nil {
		t.Fatal(err)
	}
	if err := b.Reserve(ctx, "d"); !errors.Is(err, ratelimit.ErrLimited) {
		t.Fatalf("second worker got a fresh global bucket: %v", err)
	}
	var count int
	if err := db.QueryRow("SELECT count(*) FROM relay_budget_account WHERE group_id='app'").Scan(&count); err != nil || count != 3 {
		t.Fatalf("denied reservation allocated account: %d %v", count, err)
	}
	if err := b.Observe(ctx, "b", ratelimit.Feedback{StatusCode: 429, RetryAfter: 5 * time.Minute}); err != nil {
		t.Fatal(err)
	}
	var before, after time.Time
	if err := db.QueryRow("SELECT blocked_until FROM relay_budget_group WHERE group_id='app'").Scan(&before); err != nil {
		t.Fatal(err)
	}
	if err := a.Observe(ctx, "a", ratelimit.Feedback{StatusCode: 429, RetryAfter: time.Second}); err != nil {
		t.Fatal(err)
	}
	if err := db.QueryRow("SELECT blocked_until FROM relay_budget_group WHERE group_id='app'").Scan(&after); err != nil || !before.Equal(after) {
		t.Fatalf("late response shortened cooldown: %v %v %v", before, after, err)
	}
	var limited *ratelimit.LimitedError
	if err := a.Reserve(ctx, "a"); !errors.As(err, &limited) || limited.RetryDelay() < 4*time.Minute || limited.RetryDelay() > 5*time.Minute {
		t.Fatalf("shared cooldown not persisted: %v", err)
	}
	// A different actual OAuth-client quota has independent state.
	other := makeBudget(t, db, "different_app", config)
	if err := other.Provision(ctx); err != nil {
		t.Fatal(err)
	}
	if err := other.Reserve(ctx, "a"); err != nil {
		t.Fatal(err)
	}
}

func TestPostgresBudgetConfigAndTransactionRollback(t *testing.T) {
	db := localTestDB(t)
	ctx := context.Background()
	config := fixtureBudgetConfig()
	b := makeBudget(t, db, "app", config)
	if err := b.Provision(ctx); err != nil {
		t.Fatal(err)
	}
	different := config
	different.Global.Burst++
	wrong := makeBudget(t, db, "app", different)
	if err := wrong.Provision(ctx); !errors.Is(err, ratelimit.ErrConfig) {
		t.Fatalf("inconsistent configuration accepted: %v", err)
	}
	if err := wrong.Reserve(ctx, "a"); !errors.Is(err, ratelimit.ErrConfig) {
		t.Fatalf("incorrect policy admitted: %v", err)
	}
	// Force the actual account INSERT to fail after the shared row UPDATE.
	if _, err := db.Exec("ALTER TABLE relay_budget_account ADD CONSTRAINT fixture_failure CHECK(account_id <> 'fail')"); err != nil {
		t.Fatal(err)
	}
	var before, after float64
	if err := db.QueryRow("SELECT tokens FROM relay_budget_group WHERE group_id='app'").Scan(&before); err != nil {
		t.Fatal(err)
	}
	if err := b.Reserve(ctx, "fail"); !errors.Is(err, ErrStorage) {
		t.Fatalf("fault injection not rejected: %v", err)
	}
	if err := db.QueryRow("SELECT tokens FROM relay_budget_group WHERE group_id='app'").Scan(&after); err != nil || after != before {
		t.Fatalf("failed account insert spent app token: %v %v %v", before, after, err)
	}
	if err := b.Reserve(ctx, "a"); err != nil {
		t.Fatal(err)
	}
	if err := b.Observe(ctx, "missing", ratelimit.Feedback{StatusCode: 429}); !errors.Is(err, ratelimit.ErrConfig) {
		t.Fatalf("unreserved account changed group limit: %v", err)
	}
}

func TestPostgresBudgetConcurrentIndependentWorkers(t *testing.T) {
	db := localTestDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	config := ratelimit.Config{Global: ratelimit.Policy{Burst: 16, Refill: time.Hour}, PerAccount: ratelimit.Policy{Burst: 3, Refill: time.Hour}, MaxAccounts: 32, UnknownCooldown: time.Minute}
	a := makeBudget(t, db, "app", config)
	b := makeBudget(t, db, "app", config)
	if err := a.Provision(ctx); err != nil {
		t.Fatal(err)
	}
	if err := b.Provision(ctx); err != nil {
		t.Fatal(err)
	}
	const n = 64
	var wg sync.WaitGroup
	var total atomic.Int32
	var per [8]atomic.Int32
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ix := i % len(per)
			worker := a
			if i%2 != 0 {
				worker = b
			}
			err := worker.Reserve(ctx, fmt.Sprintf("acct_%d", ix))
			if err == nil {
				total.Add(1)
				per[ix].Add(1)
			} else if !errors.Is(err, ratelimit.ErrLimited) {
				t.Errorf("unexpected reservation error: %v", err)
			}
		}(i)
	}
	wg.Wait()
	if total.Load() != 16 {
		t.Fatalf("global budget over/under admitted: %d", total.Load())
	}
	for i := range per {
		if per[i].Load() > 3 {
			t.Fatalf("account %d over admitted: %d", i, per[i].Load())
		}
	}
}

// A database acknowledgement may be lost after commit. A fresh poll must see
// its committed cursor and avoid adding a second notification.
type lostAckStore struct{ *Store }

func (s lostAckStore) Commit(ctx context.Context, scope polling.Scope, revision string, change polling.Transition) error {
	if err := s.Store.Commit(ctx, scope, revision, change); err != nil {
		return err
	}
	return errors.New("synthetic lost commit acknowledgement")
}
func TestPostgresLostCommitAcknowledgementDoesNotDuplicate(t *testing.T) {
	db := localTestDB(t)
	ctx := context.Background()
	store := New(db)
	if err := store.Enroll(ctx, dbScope, dbEnabled); err != nil {
		t.Fatal(err)
	}
	poll(t, store, dbScope, fullListing())
	if _, err := polling.RunOnce(ctx, dbScope, fullListing("new"), lostAckStore{store}); err == nil {
		t.Fatal("fixture did not simulate lost acknowledgement")
	}
	if countOutbox(t, db, dbScope, "") != 1 {
		t.Fatal("real commit was not persisted")
	}
	retry := poll(t, New(db), dbScope, fullListing("new"))
	if len(retry.Notifications) != 0 || countOutbox(t, db, dbScope, "") != 1 {
		t.Fatal("uncertain commit caused duplicate notification")
	}
}

func TestPostgresDueClaimsBackoffAndResume(t *testing.T) {
	db := localTestDB(t)
	ctx := context.Background()
	store := New(db)
	a := dbScope
	b := dbScope
	b.AccountID = "second"
	mail := dbScope
	mail.Kind = polling.Modmail
	for _, s := range []polling.Scope{a, b, mail} {
		if err := store.Enroll(ctx, s, dbEnabled); err != nil {
			t.Fatal(err)
		}
	}
	first, err := store.ClaimNext(ctx, polling.Queue, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	second, err := New(db).ClaimNext(ctx, polling.Queue, time.Minute)
	if err != nil || second.Scope == first.Scope {
		t.Fatalf("duplicate claim: %+v %v", second, err)
	}
	if _, err := store.ClaimNext(ctx, polling.Queue, time.Minute); !errors.Is(err, polling.ErrNoDue) {
		t.Fatalf("claimed running job: %v", err)
	}
	// A different source remains separately claimable only when requested.
	m, err := store.ClaimNext(ctx, polling.Modmail, time.Minute)
	if err != nil || m.Scope.Kind != polling.Modmail {
		t.Fatalf("wrong source: %+v %v", m, err)
	}
	if err := store.Finish(ctx, first, polling.Decision{Delay: time.Minute, Failures: 1, Suspended: true}); err != nil {
		t.Fatal(err)
	}
	if err := store.Finish(ctx, first, polling.Decision{Delay: time.Minute}); !errors.Is(err, polling.ErrConflict) {
		t.Fatalf("duplicate finish accepted: %v", err)
	}
	if err := store.Finish(ctx, second, polling.Decision{Delay: 3 * time.Minute}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.ClaimNext(ctx, polling.Queue, time.Minute); !errors.Is(err, polling.ErrNoDue) {
		t.Fatalf("backoff ignored: %v", err)
	}
	// Suspended scope stays suppressed even if its due time passes.
	if _, err := db.Exec("UPDATE relay_poll_state SET next_due_at=clock_timestamp()-interval '1 second' WHERE suspended"); err != nil {
		t.Fatal(err)
	}
	if _, err := store.ClaimNext(ctx, polling.Queue, time.Minute); !errors.Is(err, polling.ErrNoDue) {
		t.Fatalf("suspended source reclaimed: %v", err)
	}
	if err := store.Resume(ctx, first.Scope); err != nil {
		t.Fatal(err)
	}
	resumed, err := store.ClaimNext(ctx, polling.Queue, time.Minute)
	if err != nil || resumed.Scope != first.Scope || resumed.Failures != 0 {
		t.Fatalf("resume failed: %+v %v", resumed, err)
	}
	// Advance only the disposable lease to simulate a crashed worker.
	if _, err := db.Exec("UPDATE relay_poll_state SET claim_until=clock_timestamp()-interval '1 second' WHERE claim_id=$1", resumed.ClaimID); err != nil {
		t.Fatal(err)
	}
	reclaimed, err := New(db).ClaimNext(ctx, polling.Queue, time.Minute)
	if err != nil || reclaimed.Scope != resumed.Scope || reclaimed.ClaimID == resumed.ClaimID {
		t.Fatalf("expired claim did not recover: %+v %v", reclaimed, err)
	}
	if err := store.Finish(ctx, resumed, polling.Decision{Delay: time.Minute}); !errors.Is(err, polling.ErrConflict) {
		t.Fatalf("expired worker overwrote new claim: %v", err)
	}
	if err := store.Finish(ctx, reclaimed, polling.Decision{Delay: time.Minute}); err != nil {
		t.Fatal(err)
	}
	if err := store.Finish(ctx, m, polling.Decision{Delay: time.Minute}); err != nil {
		t.Fatal(err)
	}
}

func TestPostgresConcurrentClaimsExactlyOnce(t *testing.T) {
	db := localTestDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	store := New(db)
	const n = 12
	for i := 0; i < n; i++ {
		s := dbScope
		s.AccountID = fmt.Sprintf("acct_%d", i)
		if err := store.Enroll(ctx, s, dbEnabled); err != nil {
			t.Fatal(err)
		}
	}
	type claimed struct {
		job polling.Job
		err error
	}
	output := make(chan claimed, n*2)
	for i := 0; i < n*2; i++ {
		go func() { job, err := New(db).ClaimNext(ctx, polling.Queue, time.Minute); output <- claimed{job, err} }()
	}
	seen := make(map[polling.Scope]bool)
	for i := 0; i < n*2; i++ {
		c := <-output
		if errors.Is(c.err, polling.ErrNoDue) {
			continue
		}
		if c.err != nil || seen[c.job.Scope] {
			t.Fatalf("duplicate or failed claim: %+v", c)
		}
		seen[c.job.Scope] = true
	}
	if len(seen) != n {
		t.Fatalf("claimed %d scopes, want %d", len(seen), n)
	}
}

func TestPostgresExpiredClaimCannotAllocateOrCommitCursor(t *testing.T) {
	db := localTestDB(t)
	ctx := context.Background()
	store := New(db)
	if err := store.Enroll(ctx, dbScope, dbEnabled); err != nil {
		t.Fatal(err)
	}
	first, err := store.ClaimNext(ctx, polling.Queue, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	lease, err := store.BeginClaimed(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	initial, err := polling.Plan(lease.Cursor, polling.Snapshot{Scope: first.Scope, Sequence: lease.Sequence, Complete: true}, lease.Preferences)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.CommitClaimed(ctx, first, lease.Revision, initial); err != nil {
		t.Fatal(err)
	}
	// A second lease within the same claim represents work that started
	// before a worker crash. Its cursor update must fail after expiration.
	lease, err = store.BeginClaimed(ctx, first)
	if err != nil {
		t.Fatal(err)
	}
	pending, err := polling.Plan(lease.Cursor, polling.Snapshot{Scope: first.Scope, Sequence: lease.Sequence, Complete: true, Items: []polling.Item{{ID: "pending"}}}, lease.Preferences)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec("UPDATE relay_poll_state SET claim_until=clock_timestamp()-interval '1 second' WHERE claim_id=$1", first.ClaimID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.BeginClaimed(ctx, first); !errors.Is(err, polling.ErrConflict) {
		t.Fatalf("expired claim allocated more work: %v", err)
	}
	if err := store.CommitClaimed(ctx, first, lease.Revision, pending); !errors.Is(err, polling.ErrConflict) {
		t.Fatalf("expired claim committed: %v", err)
	}
	if countOutbox(t, db, dbScope, "") != 0 {
		t.Fatal("expired job leaked outbox entry")
	}
	c, err := New(db).ClaimNext(ctx, polling.Queue, time.Minute)
	if err != nil || c.ClaimID == first.ClaimID {
		t.Fatalf("reclaim: %+v %v", c, err)
	}
	if err := store.CommitClaimed(ctx, first, lease.Revision, pending); !errors.Is(err, polling.ErrConflict) {
		t.Fatalf("old claim wrote after replacement: %v", err)
	}
	live, err := store.BeginClaimed(ctx, c)
	if err != nil || live.Cursor == nil || len(live.Cursor.IDs) != 0 {
		t.Fatalf("unexpected committed cursor: %+v %v", live, err)
	}
	change, err := polling.Plan(live.Cursor, polling.Snapshot{Scope: c.Scope, Sequence: live.Sequence, Complete: true, Items: []polling.Item{{ID: "pending"}}}, live.Preferences)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.CommitClaimed(ctx, c, live.Revision, change); err != nil {
		t.Fatal(err)
	}
	if countOutbox(t, db, dbScope, "") != 1 {
		t.Fatal("fresh owner lost pending notification")
	}
}

// A full permitted queue can arrive after an empty baseline. The durable
// outbox must commit every item, not only the first small page.
func TestPostgresLargeQueueTransition(t *testing.T) {
	db := localTestDB(t)
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()
	store := New(db)
	if err := store.Enroll(ctx, dbScope, dbEnabled); err != nil {
		t.Fatal(err)
	}
	if _, err := polling.RunOnce(ctx, dbScope, fullListing(), store); err != nil {
		t.Fatal(err)
	}
	ids := make([]string, polling.MaxItems)
	for i := range ids {
		ids[i] = fmt.Sprintf("t3_%05d", i)
	}
	start := time.Now()
	result, err := polling.RunOnce(ctx, dbScope, fullListing(ids...), store)
	elapsed := time.Since(start)
	if err != nil || len(result.Notifications) != polling.MaxItems || countOutbox(t, db, dbScope, "") != polling.MaxItems {
		t.Fatalf("large transition incomplete: count=%d err=%v", len(result.Notifications), err)
	}
	t.Logf("committed %d synthetic outbox entries in %s", polling.MaxItems, elapsed)
	repeat, err := polling.RunOnce(ctx, dbScope, fullListing(ids...), store)
	if err != nil || len(repeat.Notifications) != 0 || countOutbox(t, db, dbScope, "") != polling.MaxItems {
		t.Fatalf("large retry duplicated events: count=%d err=%v", len(repeat.Notifications), err)
	}
}

func TestPostgresOptOutRepairsCorruptPreferencesAndCancelsOnlyPending(t *testing.T) {
	db := localTestDB(t)
	ctx := context.Background()
	store := New(db)
	if err := store.Enroll(ctx, dbScope, dbEnabled); err != nil {
		t.Fatal(err)
	}
	poll(t, store, dbScope, fullListing())
	poll(t, store, dbScope, fullListing("delivered", "pending"))
	if _, err := db.Exec("UPDATE relay_notification_outbox SET delivered_at=clock_timestamp() WHERE item_id='delivered'"); err != nil {
		t.Fatal(err)
	}
	// Simulate a corrupt saved preference in the disposable fixture.
	if _, err := db.Exec(`UPDATE relay_poll_state SET preferences='{"enabled":true,"report_reasons":[" "]}'::jsonb`); err != nil {
		t.Fatal(err)
	}
	if err := store.SetPreferences(ctx, dbScope, dbEnabled); !errors.Is(err, polling.ErrInvalid) {
		t.Fatalf("corrupt preference enabled without review: %v", err)
	}
	if err := store.SetPreferences(ctx, dbScope, polling.Preferences{}); err != nil {
		t.Fatalf("could not opt out of corrupted preferences: %v", err)
	}
	if countOutbox(t, db, dbScope, "AND delivered_at IS NOT NULL AND canceled_at IS NULL") != 1 ||
		countOutbox(t, db, dbScope, "AND delivered_at IS NULL AND canceled_at IS NOT NULL") != 1 ||
		countOutbox(t, db, dbScope, "AND delivered_at IS NULL AND canceled_at IS NULL") != 0 {
		t.Fatal("opt-out failed to cancel only pending entries")
	}
	lease, err := store.Begin(ctx, dbScope)
	if err != nil || lease.Preferences.Enabled || lease.Cursor == nil || len(lease.Cursor.IDs) != 2 {
		t.Fatalf("opt-out corrupted cursor or preferences: %+v %v", lease, err)
	}
}

func TestPostgresClaimSkipsLockedScope(t *testing.T) {
	db := localTestDB(t)
	ctx := context.Background()
	store := New(db)
	a := dbScope
	a.AccountID = "first"
	b := dbScope
	b.AccountID = "second"
	for _, scope := range []polling.Scope{a, b} {
		if err := store.Enroll(ctx, scope, dbEnabled); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := db.Exec("UPDATE relay_poll_state SET next_due_at=clock_timestamp()-interval '1 minute' WHERE account_id='first'"); err != nil {
		t.Fatal(err)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	var account string
	if err := tx.QueryRow("SELECT account_id FROM relay_poll_state WHERE account_id='first' FOR UPDATE").Scan(&account); err != nil {
		t.Fatal(err)
	}
	claimCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	job, err := store.ClaimNext(claimCtx, polling.Queue, time.Minute)
	if err != nil || job.Scope.AccountID != "second" {
		t.Fatalf("locked scope blocked other due work: %+v %v", job, err)
	}
	if err := tx.Rollback(); err != nil {
		t.Fatal(err)
	}
	other, err := store.ClaimNext(ctx, polling.Queue, time.Minute)
	if err != nil || other.Scope.AccountID != "first" {
		t.Fatalf("unlocked scope was lost: %+v %v", other, err)
	}
}
