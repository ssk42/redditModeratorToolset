package reddit

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ssk42/redditModeratorToolset/relay/go/internal/polling"
	"github.com/ssk42/redditModeratorToolset/relay/go/internal/pollstore"
	"github.com/ssk42/redditModeratorToolset/relay/go/internal/ratelimit"
	"github.com/ssk42/redditModeratorToolset/relay/go/internal/testsupport"
)

// Exercises the actual HTTPS page decoder, budget reservation/feedback,
// snapshot planner and transactional PostgreSQL cursor/outbox together.
// The HTTP server and database are both local disposable fixtures.
func TestPostgresQueuePollingEndToEnd(t *testing.T) {
	db := testsupport.OpenPostgres(t, pollstore.Schema, pollstore.BudgetSchema, pollstore.ScheduleSchema)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	store := pollstore.New(db)
	config := ratelimit.Config{
		Global:      ratelimit.Policy{Burst: 20, Refill: 100 * time.Millisecond},
		PerAccount:  ratelimit.Policy{Burst: 20, Refill: 100 * time.Millisecond},
		MaxAccounts: 4, UnknownCooldown: time.Minute,
	}
	budget, err := pollstore.NewBudget(db, "fixture_app", config)
	if err != nil {
		t.Fatal(err)
	}
	if err := budget.Provision(ctx); err != nil {
		t.Fatal(err)
	}
	if err := store.Enroll(ctx, scope, polling.Preferences{Enabled: true, ReportReasons: []string{"spam"}}); err != nil {
		t.Fatal(err)
	}
	var phase, calls atomic.Int32
	fetcher, _ := newTestFetcher(t, func(w http.ResponseWriter, r *http.Request) {
		checkRequest(t, r)
		calls.Add(1)
		switch phase.Load() {
		case 0:
			if r.URL.Query().Get("after") == "" {
				writePage(w, "t3_old", child("t3_old", "spam"))
				return
			}
			writePage(w, nil, child("t3_existing", "other"))
		case 1:
			if r.URL.Query().Get("after") == "" {
				writePage(w, "t3_old", child("t3_old", "spam"), child("t3_new", " SPAM "))
				return
			}
			writePage(w, nil, child("t3_existing", "other"), child("t3_filtered", "other"))
		case 2:
			if r.URL.Query().Get("after") == "" {
				writePage(w, "t3_new", child("t3_new", "spam"), child("t3_pending", "spam"))
				return
			}
			w.Header().Set("Retry-After", "60")
			http.Error(w, "PRIVATE_RATE_DETAIL", 429)
		case 3:
			writePage(w, nil, child("t3_new", "spam"), child("t3_pending", "spam"), child("t3_filtered", "other"))
		default:
			t.Error("unexpected fixture phase")
			http.Error(w, "invalid fixture", 500)
		}
	})
	fetcher.budget = budget
	poll := func() polling.Transition {
		t.Helper()
		result, err := polling.RunOnce(ctx, scope, fetcher, store)
		if err != nil {
			t.Fatal(err)
		}
		return result
	}
	readOutbox := func() int {
		t.Helper()
		var count int
		if err := db.QueryRowContext(ctx, "SELECT count(*) FROM relay_notification_outbox").Scan(&count); err != nil {
			t.Fatal(err)
		}
		return count
	}
	if result := poll(); len(result.Notifications) != 0 || readOutbox() != 0 {
		t.Fatal("first poll replayed baseline")
	}
	phase.Store(1)
	result := poll()
	if len(result.Notifications) != 1 || result.Notifications[0].ItemID != "t3_new" || readOutbox() != 1 {
		t.Fatalf("filtered queue transition: %+v", result)
	}
	phase.Store(2)
	if _, err := polling.RunOnce(ctx, scope, fetcher, store); !errors.Is(err, ErrRateLimit) || readOutbox() != 1 {
		t.Fatalf("partial listing advanced outbox: %v", err)
	}
	var seq int64
	var cursor string
	if err := db.QueryRowContext(ctx, "SELECT committed_sequence,cursor::text FROM relay_poll_state").Scan(&seq, &cursor); err != nil || seq != 2 || strings.Contains(cursor, "t3_pending") || strings.Contains(cursor, "Spam") || strings.Contains(cursor, "NEVER_PERSIST") {
		t.Fatalf("partial/private cursor state: %d %v", seq, err)
	}
	// A separately constructed worker sees the persisted group cooldown.
	reopened, err := pollstore.NewBudget(db, "fixture_app", config)
	if err != nil {
		t.Fatal(err)
	}
	if err := reopened.Provision(ctx); err != nil {
		t.Fatal(err)
	}
	fetcher.budget = reopened
	before := calls.Load()
	if _, err := polling.RunOnce(ctx, scope, fetcher, store); !errors.Is(err, ratelimit.ErrLimited) || calls.Load() != before {
		t.Fatalf("reopened worker ignored cooldown: %v", err)
	}
	// Advance only the throwaway fixture's cooldown instead of waiting a
	// minute in a test; the production code never rewrites the DB clock.
	if _, err := db.ExecContext(ctx, "UPDATE relay_budget_group SET blocked_until=clock_timestamp()-interval '1 second',tokens=global_burst"); err != nil {
		t.Fatal(err)
	}
	phase.Store(3)
	recovered := poll()
	if len(recovered.Notifications) != 1 || recovered.Notifications[0].ItemID != "t3_pending" || readOutbox() != 2 {
		t.Fatalf("recovery lost or duplicated pending item: %+v", recovered)
	}
	if repeated := poll(); len(repeated.Notifications) != 0 || readOutbox() != 2 {
		t.Fatal("repeat delivery duplicated event")
	}
	if err := store.SetPreferences(ctx, scope, polling.Preferences{}); err != nil {
		t.Fatal(err)
	}
	var pending int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM relay_notification_outbox WHERE delivered_at IS NULL AND canceled_at IS NULL").Scan(&pending); err != nil || pending != 0 {
		t.Fatalf("opt-out left pending notifications: %d %v", pending, err)
	}
}

func TestPostgresScheduledQueueCoordinator(t *testing.T) {
	db := testsupport.OpenPostgres(t, pollstore.Schema, pollstore.BudgetSchema, pollstore.ScheduleSchema)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	store := pollstore.New(db)
	budget, err := pollstore.NewBudget(db, "scheduled_fixture", ratelimit.Config{Global: ratelimit.Policy{Burst: 10, Refill: time.Second}, PerAccount: ratelimit.Policy{Burst: 10, Refill: time.Second}, MaxAccounts: 4, UnknownCooldown: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	if err := budget.Provision(ctx); err != nil {
		t.Fatal(err)
	}
	if err := store.Enroll(ctx, scope, polling.Preferences{Enabled: true}); err != nil {
		t.Fatal(err)
	}
	var calls, phase atomic.Int32
	source, _ := newTestFetcher(t, func(w http.ResponseWriter, r *http.Request) {
		checkRequest(t, r)
		calls.Add(1)
		if phase.Load() == 1 {
			http.Error(w, "fixture authorization expired", 401)
			return
		}
		if phase.Load() == 2 {
			writePage(w, nil, child("t3_new"))
			return
		}
		writePage(w, nil)
	})
	source.budget = budget
	policy := polling.DefaultSchedulePolicy()
	run := func() polling.ScheduledOutcome {
		t.Helper()
		out, err := polling.RunNext(ctx, polling.Queue, time.Minute, policy, store, source)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	out := run()
	if !out.Claimed || out.PollError != nil || out.Decision.Delay != 3*time.Minute {
		t.Fatalf("baseline schedule: %+v", out)
	}
	if out := run(); out.Claimed || calls.Load() != 1 {
		t.Fatal("quiet interval not enforced")
	}
	// Set the fixture due time only, to avoid sleeping between test phases.
	if _, err := db.ExecContext(ctx, "UPDATE relay_poll_state SET next_due_at=clock_timestamp()-interval '1 second'"); err != nil {
		t.Fatal(err)
	}
	phase.Store(1)
	out = run()
	if out.PollError == nil || !out.Decision.Suspended || calls.Load() != 2 {
		t.Fatalf("authorization failure did not suspend: %+v", out)
	}
	if _, err := db.ExecContext(ctx, "UPDATE relay_poll_state SET next_due_at=clock_timestamp()-interval '1 second'"); err != nil {
		t.Fatal(err)
	}
	if out := run(); out.Claimed || calls.Load() != 2 {
		t.Fatal("suspended job kept polling")
	}
	if err := store.Resume(ctx, scope); err != nil {
		t.Fatal(err)
	}
	phase.Store(2)
	out = run()
	if out.PollError != nil || out.Decision.Delay != time.Minute || len(out.Transition.Notifications) != 1 {
		t.Fatalf("resumed active poll: %+v", out)
	}
}
