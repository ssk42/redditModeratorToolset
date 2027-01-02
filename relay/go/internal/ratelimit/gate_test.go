package ratelimit

import (
	"context"
	"errors"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var defaultConfig = Config{Global: Policy{Burst: 3, Refill: time.Second}, PerAccount: Policy{Burst: 1, Refill: 2 * time.Second}, MaxAccounts: 4, UnknownCooldown: time.Minute}

func newFixture(t *testing.T, c Config) (*Gate, *time.Time) {
	t.Helper()
	now := time.Date(2026, time.December, 26, 15, 0, 0, 0, time.UTC)
	g, err := newGate(c, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	return g, &now
}
func mustTake(t *testing.T, g *Gate, account string) {
	t.Helper()
	if err := g.Reserve(context.Background(), account); err != nil {
		t.Fatal(err)
	}
}
func waitFor(t *testing.T, g *Gate, account string, want time.Duration) {
	t.Helper()
	err := g.Reserve(context.Background(), account)
	var limited *LimitedError
	if !errors.Is(err, ErrLimited) || !errors.As(err, &limited) || limited.RetryDelay() != want {
		t.Fatalf("wait for %s: got %v want %s", account, err, want)
	}
}
func number(n float64) *float64 { return &n }

func TestGlobalAndAccountLimitsAreAtomic(t *testing.T) {
	g, now := newFixture(t, defaultConfig)
	mustTake(t, g, "a")
	waitFor(t, g, "a", 2*time.Second)
	mustTake(t, g, "b")
	mustTake(t, g, "c")
	// The failed account-specific attempt must not have consumed a global token.
	waitFor(t, g, "d", time.Second)
	if len(g.accounts) != 3 {
		t.Fatal("globally denied request allocated account state")
	}
	*now = now.Add(time.Second)
	mustTake(t, g, "d")
	waitFor(t, g, "a", time.Second)
	*now = now.Add(time.Second)
	mustTake(t, g, "a")
	waitFor(t, g, "b", time.Second)
	*now = now.Add(4 * time.Second)
	if err := g.Reserve(context.Background(), "e"); !errors.Is(err, ErrCapacity) {
		t.Fatalf("unbounded account state: %v", err)
	}
	mustTake(t, g, "b")
}

func TestGlobalCooldownHonorsHeadersAndNeverReplenishes(t *testing.T) {
	ctx := context.Background()
	g, now := newFixture(t, defaultConfig)
	mustTake(t, g, "a")
	if err := g.Observe(ctx, "a", Feedback{StatusCode: 200, Remaining: number(1000)}); err != nil {
		t.Fatal(err)
	}
	if g.global.tokens != 2 {
		t.Fatal("remote header expanded configured budget")
	}
	if err := g.Observe(ctx, "a", Feedback{StatusCode: 200, Remaining: number(.5), ResetAfter: 45 * time.Second}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, g, "b", 45*time.Second)
	*now = now.Add(5 * time.Second)
	if err := g.Observe(ctx, "a", Feedback{StatusCode: 429, RetryAfter: time.Second}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, g, "b", 40*time.Second) // shorter late response cannot shorten cooldown
	if err := g.Observe(ctx, "a", Feedback{StatusCode: 429, ResetAfter: 2 * time.Minute, RetryAfter: time.Minute}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, g, "b", 2*time.Minute)
	*now = now.Add(2 * time.Minute)
	mustTake(t, g, "b")
	if err := g.Observe(ctx, "b", Feedback{StatusCode: 503, RetryAfter: 10 * time.Second}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, g, "a", 10*time.Second)
	*now = now.Add(10 * time.Second)
	mustTake(t, g, "a")
	if err := g.Observe(ctx, "a", Feedback{StatusCode: 429}); err != nil {
		t.Fatal(err)
	}
	waitFor(t, g, "c", defaultConfig.UnknownCooldown)
}

func TestMalformedFeedbackAndCancellation(t *testing.T) {
	ctx := context.Background()
	g, _ := newFixture(t, defaultConfig)
	mustTake(t, g, "a")
	for _, value := range []float64{-1, math.NaN(), math.Inf(1)} {
		if err := g.Observe(ctx, "a", Feedback{StatusCode: 200, Remaining: number(value)}); err != nil {
			t.Fatal(err)
		}
	}
	if g.global.tokens != 2 || !g.blockedUntil.IsZero() {
		t.Fatal("invalid headers changed quota")
	}
	if err := g.Observe(ctx, "unknown", Feedback{}); !errors.Is(err, ErrConfig) {
		t.Fatalf("unknown account feedback: %v", err)
	}
	if err := g.Reserve(ctx, ""); !errors.Is(err, ErrConfig) {
		t.Fatal("empty account admitted")
	}
	if err := g.Observe(ctx, "", Feedback{}); !errors.Is(err, ErrConfig) {
		t.Fatal("empty account feedback admitted")
	}
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if err := g.Reserve(canceled, "b"); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled reservation admitted")
	}
	if err := g.Observe(canceled, "a", Feedback{StatusCode: 429}); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled feedback accepted")
	}
}

func TestClockRollbackAndFractionalRefill(t *testing.T) {
	g, now := newFixture(t, Config{Global: Policy{Burst: 1, Refill: time.Second}, PerAccount: Policy{Burst: 1, Refill: time.Second}, MaxAccounts: 2, UnknownCooldown: time.Minute})
	mustTake(t, g, "a")
	*now = now.Add(-time.Second)
	waitFor(t, g, "a", 2*time.Second)
	*now = now.Add(1500 * time.Millisecond)
	waitFor(t, g, "a", 500*time.Millisecond)
	*now = now.Add(500 * time.Millisecond)
	mustTake(t, g, "a")
	if saturatingAdd(time.Duration(math.MaxInt64)-1, 2) != time.Duration(math.MaxInt64) {
		t.Fatal("duration overflow")
	}
}

func TestConcurrentReservationsNeverExceedGlobalOrAccountBurst(t *testing.T) {
	g, _ := newFixture(t, Config{Global: Policy{Burst: 16, Refill: time.Hour}, PerAccount: Policy{Burst: 3, Refill: time.Hour}, MaxAccounts: 32, UnknownCooldown: time.Minute})
	const workers = 128
	var total atomic.Int32
	var per [8]atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			index := i % len(per)
			account := string(rune('a' + index))
			err := g.Reserve(context.Background(), account)
			if err == nil {
				total.Add(1)
				per[index].Add(1)
			} else if !errors.Is(err, ErrLimited) {
				t.Errorf("unexpected error: %v", err)
			}
		}(i)
	}
	wg.Wait()
	if total.Load() != 16 {
		t.Fatalf("global burst mismatch: %d", total.Load())
	}
	for i := range per {
		if per[i].Load() > 3 {
			t.Fatalf("account %d exceeded burst: %d", i, per[i].Load())
		}
	}
}

func TestInvalidConfigurations(t *testing.T) {
	if _, err := New(defaultConfig); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []Config{
		{}, {Global: Policy{Burst: 1, Refill: time.Second}, PerAccount: Policy{Burst: 1, Refill: time.Second}, MaxAccounts: 1},
		{Global: Policy{Burst: 1, Refill: time.Second}, PerAccount: Policy{Burst: 1, Refill: time.Second}, MaxAccounts: -1, UnknownCooldown: time.Minute},
	} {
		if _, err := New(bad); !errors.Is(err, ErrConfig) {
			t.Fatalf("invalid configuration admitted: %+v", bad)
		}
	}
	if _, err := newGate(defaultConfig, nil); !errors.Is(err, ErrConfig) {
		t.Fatal("nil clock accepted")
	}
}

func TestPersistableTokenStateValidation(t *testing.T) {
	now := time.Now()
	policy := Policy{Burst: 2, Refill: time.Second}
	initial := NewTokenState(policy, now)
	if initial.Tokens != 2 || !initial.RefreshedAt.Equal(now) {
		t.Fatal("incorrect persisted baseline")
	}
	for _, state := range []TokenState{{}, {Tokens: math.NaN(), RefreshedAt: now}, {Tokens: math.Inf(1), RefreshedAt: now}, {Tokens: -1, RefreshedAt: now}, {Tokens: 3, RefreshedAt: now}} {
		if _, _, err := Advance(policy, state, now); !errors.Is(err, ErrConfig) {
			t.Fatalf("invalid state accepted: %+v", state)
		}
	}
	if _, _, err := Advance(Policy{}, initial, now); !errors.Is(err, ErrConfig) {
		t.Fatal("invalid policy accepted")
	}
	advanced, delay, err := Advance(policy, TokenState{Tokens: 0, RefreshedAt: now}, now.Add(250*time.Millisecond))
	if err != nil || advanced.Tokens != .25 || delay != 750*time.Millisecond {
		t.Fatalf("incorrect persisted refill: %+v %v %v", advanced, delay, err)
	}
	for _, key := range []string{"", "bad/path", strings.Repeat("x", 129), "K"} {
		if ValidKey(key) {
			t.Fatalf("bad key admitted: %q", key)
		}
	}
}
