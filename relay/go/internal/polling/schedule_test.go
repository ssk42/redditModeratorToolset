package polling

import (
	"context"
	"errors"
	"fmt"
	"reflect"
	"testing"
	"time"
)

type hintedFailure struct {
	delay time.Duration
	halt  bool
}

func (h hintedFailure) Error() string             { return "synthetic failure" }
func (h hintedFailure) RetryDelay() time.Duration { return h.delay }
func (h hintedFailure) SuspendPolling() bool      { return h.halt }

func TestSchedulePolicyBackoffAndSuspension(t *testing.T) {
	policy := DefaultSchedulePolicy()
	for _, tc := range []struct {
		name       string
		failures   int
		transition Transition
		err        error
		want       Decision
	}{
		{"quiet", 4, Transition{}, nil, Decision{Delay: 3 * time.Minute}},
		{"active", 4, Transition{Notifications: []Notification{{ItemID: "new"}}}, nil, Decision{Delay: time.Minute}},
		{"first failure", 0, Transition{}, errors.New("temporary"), Decision{Delay: time.Minute, Failures: 1}},
		{"second failure", 1, Transition{}, errors.New("temporary"), Decision{Delay: 2 * time.Minute, Failures: 2}},
		{"capped", 20, Transition{}, errors.New("temporary"), Decision{Delay: 15 * time.Minute, Failures: 21}},
		{"saturated", 30, Transition{}, errors.New("temporary"), Decision{Delay: 15 * time.Minute, Failures: 30}},
		{"upstream longer", 2, Transition{}, fmt.Errorf("wrapped: %w", hintedFailure{delay: time.Hour}), Decision{Delay: time.Hour, Failures: 3}},
		{"upstream shorter", 2, Transition{}, hintedFailure{delay: time.Second}, Decision{Delay: 4 * time.Minute, Failures: 3}},
		{"unauthorized", 1, Transition{}, hintedFailure{halt: true}, Decision{Delay: 2 * time.Minute, Failures: 2, Suspended: true}},
		{"invalid cursor", 0, Transition{}, fmt.Errorf("wrapped: %w", ErrInvalid), Decision{Delay: time.Minute, Failures: 1, Suspended: true}},
		{"scope mismatch", 0, Transition{}, ErrScope, Decision{Delay: time.Minute, Failures: 1, Suspended: true}},
		{"cancel", 2, Transition{}, context.Canceled, Decision{Delay: time.Minute, Failures: 2}},
		{"conflict", 2, Transition{}, ErrConflict, Decision{Delay: time.Minute, Failures: 2}},
		{"timeout", 2, Transition{}, context.DeadlineExceeded, Decision{Delay: 4 * time.Minute, Failures: 3}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := policy.Decide(tc.failures, tc.transition, tc.err)
			if err != nil || !reflect.DeepEqual(got, tc.want) || !got.Valid() {
				t.Fatalf("got %+v %v want %+v", got, err, tc.want)
			}
		})
	}
	for _, failures := range []int{-1, MaxFailures + 1} {
		if _, err := policy.Decide(failures, Transition{}, nil); !errors.Is(err, ErrInvalid) {
			t.Fatal("invalid failure count accepted")
		}
	}
	if _, err := (SchedulePolicy{}).Decide(0, Transition{}, nil); !errors.Is(err, ErrInvalid) {
		t.Fatal("invalid policy accepted")
	}
	if (Decision{}).Valid() || (Decision{Delay: time.Second, Failures: -1}).Valid() {
		t.Fatal("invalid decision accepted")
	}
}

type jobFixture struct {
	store               Store
	job                 Job
	claimErr, finishErr error
	claims, finishes    int
	last                Decision
	finishContextErr    error
}

func (j *jobFixture) ClaimNext(ctx context.Context, _ Kind, lease time.Duration) (Job, error) {
	j.claims++
	if err := ctx.Err(); err != nil {
		return Job{}, err
	}
	if lease <= finishMargin {
		return Job{}, ErrInvalid
	}
	return j.job, j.claimErr
}
func (j *jobFixture) BeginClaimed(ctx context.Context, job Job) (Lease, error) {
	return j.store.Begin(ctx, job.Scope)
}
func (j *jobFixture) CommitClaimed(ctx context.Context, job Job, revision string, change Transition) error {
	return j.store.Commit(ctx, job.Scope, revision, change)
}
func (j *jobFixture) Finish(ctx context.Context, _ Job, d Decision) error {
	j.finishes++
	j.last = d
	j.finishContextErr = ctx.Err()
	return j.finishErr
}

func validJob(t *testing.T) *jobFixture {
	t.Helper()
	s, err := NormalizeScope(testScope)
	if err != nil {
		t.Fatal(err)
	}
	return &jobFixture{job: Job{Scope: s, ClaimID: "fixture", LeaseUntil: time.Now().Add(time.Minute)}}
}

func TestScheduledRunnerClaimPollAndFinish(t *testing.T) {
	ctx := context.Background()
	policy := DefaultSchedulePolicy()
	store := newMemoryStore(t)
	jobs := validJob(t)
	jobs.store = store
	first, err := RunNext(ctx, Queue, time.Minute, policy, jobs, listed("old"))
	if err != nil || !first.Claimed || first.PollError != nil || jobs.finishes != 1 || jobs.last.Delay != 3*time.Minute || len(first.Transition.Notifications) != 0 {
		t.Fatalf("quiet baseline: %+v %v jobs=%+v", first, err, jobs)
	}
	next, err := RunNext(ctx, Queue, time.Minute, policy, jobs, listed("old", "new"))
	if err != nil || next.PollError != nil || jobs.last.Delay != time.Minute || len(next.Transition.Notifications) != 1 {
		t.Fatalf("active poll: %+v %v", next, err)
	}
	failure := hintedFailure{delay: 20 * time.Minute}
	out, err := RunNext(ctx, Queue, time.Minute, policy, jobs, fetchFunc(func(context.Context, Scope) (Listing, error) { return Listing{}, failure }))
	if err != nil || !errors.Is(out.PollError, failure) || jobs.last.Delay != 20*time.Minute || jobs.last.Failures != 1 {
		t.Fatalf("handled poll failure: %+v %v", out, err)
	}
	jobs.claimErr = ErrNoDue
	out, err = RunNext(ctx, Queue, time.Minute, policy, jobs, listed())
	if err != nil || out.Claimed || jobs.finishes != 3 {
		t.Fatalf("empty queue performed work: %+v %v", out, err)
	}
}

func TestScheduledRunnerCancellationAndInvalidClaims(t *testing.T) {
	policy := DefaultSchedulePolicy()
	store := newMemoryStore(t)
	jobs := validJob(t)
	jobs.store = store
	ctx, cancel := context.WithCancel(context.Background())
	out, err := RunNext(ctx, Queue, time.Minute, policy, jobs, fetchFunc(func(context.Context, Scope) (Listing, error) { cancel(); return Listing{}, context.Canceled }))
	if err != nil || !errors.Is(out.PollError, context.Canceled) || jobs.finishes != 1 || jobs.finishContextErr != nil {
		t.Fatalf("cancellation did not schedule safe follow-up: %+v %v", out, err)
	}
	ctx = context.Background()
	for _, bad := range []Job{
		{},
		{Scope: Scope{AccountID: "x", Subreddit: "example", Kind: Modmail}, ClaimID: "c", LeaseUntil: time.Now().Add(time.Minute)},
		{Scope: jobs.job.Scope, ClaimID: "c", LeaseUntil: time.Now().Add(time.Minute), Failures: MaxFailures + 1},
	} {
		jobs.job = bad
		if _, err := RunNext(ctx, Queue, time.Minute, policy, jobs, listed()); !errors.Is(err, ErrInvalid) {
			t.Fatalf("invalid claim admitted: %+v %v", bad, err)
		}
	}
	jobs = validJob(t)
	jobs.store = store
	jobs.claimErr = errors.New("fixture claim error")
	if _, err := RunNext(ctx, Queue, time.Minute, policy, jobs, listed()); !errors.Is(err, jobs.claimErr) {
		t.Fatalf("claim error lost: %v", err)
	}
	jobs.claimErr = nil
	jobs.finishErr = errors.New("fixture finish error")
	if _, err := RunNext(ctx, Queue, time.Minute, policy, jobs, listed()); !errors.Is(err, jobs.finishErr) {
		t.Fatalf("finish error lost: %v", err)
	}
	for _, duration := range []time.Duration{0, 11 * time.Minute} {
		if _, err := RunNext(ctx, Queue, duration, policy, jobs, listed()); !errors.Is(err, ErrInvalid) {
			t.Fatal("invalid timeout accepted")
		}
	}
}
