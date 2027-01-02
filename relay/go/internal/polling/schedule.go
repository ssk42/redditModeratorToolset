package polling

import (
	"context"
	"errors"
	"time"
)

var ErrNoDue = errors.New("no due poll job")

const MaxFailures = 30

// SchedulePolicy chooses follow-up delays. Successful quiet polls are less
// frequent; failures back off without shortening any upstream retry hint.
type SchedulePolicy struct {
	ActiveInterval time.Duration
	QuietInterval  time.Duration
	InitialFailure time.Duration
	MaxFailure     time.Duration
}

func DefaultSchedulePolicy() SchedulePolicy {
	return SchedulePolicy{
		ActiveInterval: time.Minute, QuietInterval: 3 * time.Minute,
		InitialFailure: time.Minute, MaxFailure: 15 * time.Minute,
	}
}

func (p SchedulePolicy) Valid() bool {
	return p.ActiveInterval > 0 && p.QuietInterval >= p.ActiveInterval && p.QuietInterval <= 24*time.Hour &&
		p.InitialFailure > 0 && p.MaxFailure >= p.InitialFailure && p.MaxFailure <= 24*time.Hour
}

// Decision is a database-clock-relative scheduling update. A suspended job
// requires explicit authorized recovery, not another automatic retry.
type Decision struct {
	Delay     time.Duration
	Failures  int
	Suspended bool
}

func (d Decision) Valid() bool {
	return d.Delay > 0 && d.Failures >= 0 && d.Failures <= MaxFailures
}

type retryHint interface{ RetryDelay() time.Duration }
type suspendHint interface{ SuspendPolling() bool }

func (p SchedulePolicy) Decide(previousFailures int, change Transition, pollErr error) (Decision, error) {
	if !p.Valid() || previousFailures < 0 || previousFailures > MaxFailures {
		return Decision{}, ErrInvalid
	}
	if pollErr == nil {
		delay := p.QuietInterval
		if len(change.Notifications) > 0 {
			delay = p.ActiveInterval
		}
		return Decision{Delay: delay}, nil
	}
	// Cancellation and optimistic conflicts don't prove the source is failing.
	if errors.Is(pollErr, context.Canceled) || errors.Is(pollErr, ErrConflict) {
		return Decision{Delay: p.InitialFailure, Failures: previousFailures}, nil
	}
	failures := min(previousFailures+1, MaxFailures)
	decision := Decision{Delay: p.InitialFailure, Failures: failures}
	for i := 1; i < failures && decision.Delay < p.MaxFailure; i++ {
		if decision.Delay > p.MaxFailure/2 {
			decision.Delay = p.MaxFailure
		} else {
			decision.Delay *= 2
		}
	}
	var retry retryHint
	if errors.As(pollErr, &retry) && retry.RetryDelay() > decision.Delay {
		decision.Delay = retry.RetryDelay()
	}
	var halt suspendHint
	if errors.Is(pollErr, ErrInvalid) || errors.Is(pollErr, ErrScope) ||
		(errors.As(pollErr, &halt) && halt.SuspendPolling()) {
		decision.Suspended = true
	}
	return decision, nil
}

// Job is a short-lived durable claim owned by one worker. The job store must
// reject completion after its claim has expired or another worker owns it.
type Job struct {
	Scope      Scope
	ClaimID    string
	LeaseUntil time.Time
	Failures   int
}

type Jobs interface {
	ClaimNext(ctx context.Context, kind Kind, leaseDuration time.Duration) (Job, error)
	// Both cursor operations must verify that this same job still owns an
	// unexpired claim. A stale worker must not fetch or commit a cursor.
	BeginClaimed(ctx context.Context, job Job) (Lease, error)
	CommitClaimed(ctx context.Context, job Job, revision string, change Transition) error
	Finish(ctx context.Context, job Job, decision Decision) error
}

// ScheduledOutcome separates a handled poll failure (whose next attempt is
// already scheduled) from an infrastructure error claiming/finishing the job.
type ScheduledOutcome struct {
	Claimed    bool
	Transition Transition
	Decision   Decision
	PollError  error
}

const finishMargin = 10 * time.Second

// claimedStore prevents a scheduler from accidentally using an unrelated
// cursor store or bypassing the job's durable ownership check.
type claimedStore struct {
	jobs  Jobs
	job   Job
	scope Scope
}

func (s claimedStore) Begin(ctx context.Context, scope Scope) (Lease, error) {
	if scope != s.scope {
		return Lease{}, ErrScope
	}
	return s.jobs.BeginClaimed(ctx, s.job)
}
func (s claimedStore) Commit(ctx context.Context, scope Scope, revision string, change Transition) error {
	if scope != s.scope {
		return ErrScope
	}
	return s.jobs.CommitClaimed(ctx, s.job, revision, change)
}

// RunNext claims at most one due job and performs one bounded poll. It does not
// loop or deliver pushes. The caller supplies an authorized source adapter and
// stops scheduling if enrollment/token authorization is revoked. The polling
// timeout starts before claiming so a slow claim cannot extend work past the
// lease's normal lifetime. A short independent finish context persists a
// cancellation/backoff without initiating new external source activity.
func RunNext(ctx context.Context, kind Kind, timeout time.Duration, policy SchedulePolicy, jobs Jobs, source Fetcher) (ScheduledOutcome, error) {
	if (kind != Queue && kind != Modmail) || timeout <= 0 || timeout > 10*time.Minute || !policy.Valid() ||
		jobs == nil || source == nil {
		return ScheduledOutcome{}, ErrInvalid
	}
	pollCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	job, err := jobs.ClaimNext(pollCtx, kind, timeout+finishMargin)
	if errors.Is(err, ErrNoDue) {
		return ScheduledOutcome{}, nil
	}
	if err != nil {
		return ScheduledOutcome{}, err
	}
	out := ScheduledOutcome{Claimed: true}
	scope, err := NormalizeScope(job.Scope)
	if err != nil || scope.Kind != kind || job.ClaimID == "" || job.LeaseUntil.IsZero() || job.Failures < 0 || job.Failures > MaxFailures {
		return out, ErrInvalid // do not use an invalid job; its lease will expire
	}
	out.Transition, out.PollError = RunOnce(pollCtx, scope, source, claimedStore{jobs: jobs, job: job, scope: scope})
	out.Decision, err = policy.Decide(job.Failures, out.Transition, out.PollError)
	if err != nil {
		return out, err
	}
	finishCtx, finishCancel := context.WithTimeout(context.WithoutCancel(ctx), finishMargin/2)
	defer finishCancel()
	if err := jobs.Finish(finishCtx, job, out.Decision); err != nil {
		return out, err
	}
	return out, nil
}
