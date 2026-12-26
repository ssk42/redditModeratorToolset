// Package ratelimit defines the request-budget boundary for the relay. Its
// in-memory implementation is useful for one worker process and local tests;
// a horizontally scaled deployment needs a durable shared implementation.
package ratelimit

import (
	"context"
	"errors"
	"fmt"
	"math"
	"sync"
	"time"
)

var (
	ErrLimited  = errors.New("request budget exhausted")
	ErrConfig   = errors.New("invalid request budget configuration")
	ErrCapacity = errors.New("request budget account capacity exhausted")
)

// LimitedError gives the scheduler a minimum wait without sleeping in an API
// client or exposing which account exhausted the shared limit.
type LimitedError struct {
	RetryAfter time.Duration
}

func (e *LimitedError) Error() string {
	return fmt.Sprintf("request budget exhausted (retry after %s)", e.RetryAfter)
}
func (e *LimitedError) Unwrap() error             { return ErrLimited }
func (e *LimitedError) RetryDelay() time.Duration { return e.RetryAfter }

// Feedback is sanitized response metadata only. Remaining is nil if the
// service did not advertise a usable remaining allowance.
type Feedback struct {
	StatusCode int
	Remaining  *float64
	ResetAfter time.Duration
	RetryAfter time.Duration
}

// Budget must reserve capacity before every outbound request and observe
// headers from every response, including errors and final pages. In a
// distributed implementation these operations must coordinate globally across
// workers that use the same OAuth client.
type Budget interface {
	Reserve(ctx context.Context, accountID string) error
	Observe(ctx context.Context, accountID string, feedback Feedback) error
}

// Policy describes a configured token bucket, not a hard-coded Reddit quota.
// After Burst requests, one token is replenished each Refill interval.
type Policy struct {
	Burst  int
	Refill time.Duration
}
type Config struct {
	Global          Policy
	PerAccount      Policy
	MaxAccounts     int
	UnknownCooldown time.Duration
}

type bucket struct {
	policy Policy
	tokens float64
	last   time.Time
}

func newBucket(policy Policy, now time.Time) bucket {
	return bucket{policy: policy, tokens: float64(policy.Burst), last: now}
}

func (b *bucket) refill(now time.Time) {
	if !now.After(b.last) {
		return
	}
	b.tokens = math.Min(float64(b.policy.Burst), b.tokens+float64(now.Sub(b.last))/float64(b.policy.Refill))
	b.last = now
}

func (b *bucket) wait(now time.Time) time.Duration {
	if b.tokens >= 1 {
		return 0
	}
	delta := time.Duration(math.Ceil((1 - b.tokens) * float64(b.policy.Refill)))
	if delta < 1 {
		delta = 1
	}
	if now.Before(b.last) {
		delta = saturatingAdd(delta, b.last.Sub(now))
	}
	return delta
}

func saturatingAdd(a, b time.Duration) time.Duration {
	if b > 0 && a > time.Duration(math.MaxInt64)-b {
		return time.Duration(math.MaxInt64)
	}
	return a + b
}

// Gate shares an app-wide bucket and an account-specific bucket in one process.
// It never permits one account to consume another account's allowance, and
// it never consumes any token if either reservation would fail.
type Gate struct {
	mu           sync.Mutex
	config       Config
	clock        func() time.Time
	global       bucket
	accounts     map[string]*bucket
	blockedUntil time.Time
}

func New(config Config) (*Gate, error) { return newGate(config, time.Now) }

// ValidateConfig checks finite, bounded policy inputs. Limits are supplied by
// the operator, not inferred from Reddit's current API policy.
func ValidateConfig(config Config) error {
	valid := func(p Policy) bool {
		return p.Burst > 0 && p.Burst <= 1_000_000 && p.Refill > 0 && p.Refill <= 24*time.Hour
	}
	if !valid(config.Global) || !valid(config.PerAccount) || config.MaxAccounts <= 0 ||
		config.MaxAccounts > 1_000_000 || config.UnknownCooldown <= 0 || config.UnknownCooldown > 24*time.Hour {
		return ErrConfig
	}
	return nil
}

// ValidKey accepts bounded, opaque application and internal account IDs.
func ValidKey(key string) bool {
	if key == "" || len(key) > 128 {
		return false
	}
	for _, c := range key {
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '_' || c == '-' {
			continue
		}
		return false
	}
	return true
}

// TokenState contains the minimum persisted bucket state. A durable budget
// supplies its own database clock and holds its group lock while advancing it.
type TokenState struct {
	Tokens      float64
	RefreshedAt time.Time
}

func NewTokenState(policy Policy, now time.Time) TokenState {
	return TokenState{Tokens: float64(policy.Burst), RefreshedAt: now}
}

func Advance(policy Policy, state TokenState, now time.Time) (TokenState, time.Duration, error) {
	if policy.Burst <= 0 || policy.Refill <= 0 || state.RefreshedAt.IsZero() ||
		math.IsNaN(state.Tokens) || math.IsInf(state.Tokens, 0) || state.Tokens < 0 || state.Tokens > float64(policy.Burst) {
		return TokenState{}, 0, ErrConfig
	}
	b := bucket{policy: policy, tokens: state.Tokens, last: state.RefreshedAt}
	b.refill(now)
	return TokenState{Tokens: b.tokens, RefreshedAt: b.last}, b.wait(now), nil
}

// ApplyFeedback never replenishes tokens or shortens an existing cooldown.
// The state must have been advanced to now by the same locked transaction.
func ApplyFeedback(state TokenState, blockedUntil time.Time, feedback Feedback, unknownCooldown time.Duration, now time.Time) (TokenState, time.Time) {
	exhausted := false
	if feedback.Remaining != nil && !math.IsNaN(*feedback.Remaining) && !math.IsInf(*feedback.Remaining, 0) && *feedback.Remaining >= 0 {
		state.Tokens = math.Min(state.Tokens, *feedback.Remaining)
		exhausted = *feedback.Remaining < 1
	}
	delay := time.Duration(0)
	if feedback.StatusCode == 429 || exhausted {
		delay = max(feedback.ResetAfter, feedback.RetryAfter)
		if delay <= 0 {
			delay = unknownCooldown
		}
	} else if feedback.StatusCode >= 500 && feedback.RetryAfter > 0 {
		delay = feedback.RetryAfter
	}
	if delay > 0 {
		until := now.Add(delay)
		if until.After(blockedUntil) {
			blockedUntil = until
		}
	}
	return state, blockedUntil
}

func newGate(config Config, clock func() time.Time) (*Gate, error) {
	if ValidateConfig(config) != nil || clock == nil {
		return nil, ErrConfig
	}
	return &Gate{config: config, clock: clock, global: newBucket(config.Global, clock()), accounts: make(map[string]*bucket)}, nil
}

var _ Budget = (*Gate)(nil)

func (g *Gate) Reserve(ctx context.Context, accountID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !ValidKey(accountID) {
		return ErrConfig
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	now := g.clock()
	if now.Before(g.blockedUntil) {
		return &LimitedError{RetryAfter: g.blockedUntil.Sub(now)}
	}
	g.global.refill(now)
	account := g.accounts[accountID]
	// Do not allocate account state when even the app-wide bucket is empty.
	if account == nil {
		if wait := g.global.wait(now); wait > 0 {
			return &LimitedError{RetryAfter: wait}
		}
		if len(g.accounts) >= g.config.MaxAccounts {
			return ErrCapacity
		}
		b := newBucket(g.config.PerAccount, now)
		account = &b
		g.accounts[accountID] = account
	}
	account.refill(now)
	delay := max(g.global.wait(now), account.wait(now))
	if delay > 0 {
		return &LimitedError{RetryAfter: delay}
	}
	g.global.tokens--
	account.tokens--
	return nil
}

func (g *Gate) Observe(ctx context.Context, accountID string, feedback Feedback) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !ValidKey(accountID) {
		return ErrConfig
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	now := g.clock()
	if _, ok := g.accounts[accountID]; !ok {
		return ErrConfig
	}
	g.global.refill(now)
	state, blocked := ApplyFeedback(TokenState{Tokens: g.global.tokens, RefreshedAt: g.global.last}, g.blockedUntil, feedback, g.config.UnknownCooldown, now)
	g.global.tokens = state.Tokens
	g.blockedUntil = blocked
	return nil
}
