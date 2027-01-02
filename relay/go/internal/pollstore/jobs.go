package pollstore

import (
	"context"
	"crypto/rand"
	"database/sql"
	_ "embed"
	"encoding/hex"
	"errors"
	"time"

	"github.com/ssk42/redditModeratorToolset/relay/go/internal/polling"
)

// ScheduleSchema is the separately applied due-job claim migration.
//
//go:embed 003_schedule.sql
var ScheduleSchema string

var _ polling.Jobs = (*Store)(nil)

// ClaimNext claims one due, non-suspended scope for the requested source kind.
// Concurrent workers skip locked rows; a crashed claim can become due again
// after its lease. Callers should request only sources they can actually fetch.
func (s *Store) ClaimNext(ctx context.Context, kind polling.Kind, leaseDuration time.Duration) (polling.Job, error) {
	if (kind != polling.Queue && kind != polling.Modmail) || leaseDuration < time.Microsecond || leaseDuration > 30*time.Minute {
		return polling.Job{}, polling.ErrInvalid
	}
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return polling.Job{}, ErrStorage
	}
	claimID := hex.EncodeToString(random[:])
	// Round up to the DB's microsecond precision; do not shorten a lease.
	micros := (leaseDuration + time.Microsecond - 1).Microseconds()
	var job polling.Job
	err := s.db.QueryRowContext(ctx, `
		WITH candidate AS (
			SELECT account_id,subreddit,source_kind FROM relay_poll_state
			WHERE source_kind=$1 AND NOT suspended AND next_due_at<=clock_timestamp()
			  AND (claim_until IS NULL OR claim_until<=clock_timestamp())
			ORDER BY next_due_at,account_id,subreddit
			FOR UPDATE SKIP LOCKED LIMIT 1
		)
		UPDATE relay_poll_state AS p
		SET claim_id=$2,claim_until=clock_timestamp()+($3::bigint * interval '1 microsecond')
		FROM candidate c
		WHERE p.account_id=c.account_id AND p.subreddit=c.subreddit AND p.source_kind=c.source_kind
		RETURNING p.account_id,p.subreddit,p.source_kind,p.claim_until,p.failure_count`,
		kind, claimID, micros).Scan(&job.Scope.AccountID, &job.Scope.Subreddit, &job.Scope.Kind, &job.LeaseUntil, &job.Failures)
	if errors.Is(err, sql.ErrNoRows) {
		return polling.Job{}, polling.ErrNoDue
	}
	if err != nil {
		return polling.Job{}, dbError(ctx)
	}
	job.ClaimID = claimID
	return job, nil
}

func validClaimID(id string) bool {
	if len(id) != 32 {
		return false
	}
	_, err := hex.DecodeString(id)
	return err == nil
}

// BeginClaimed and CommitClaimed require the job to still own its scope
// inside the actual cursor allocation/update statements, rather than checking
// ownership only when the scheduler later marks the job complete.
func (s *Store) BeginClaimed(ctx context.Context, job polling.Job) (polling.Lease, error) {
	if !validClaimID(job.ClaimID) {
		return polling.Lease{}, polling.ErrInvalid
	}
	return s.begin(ctx, job.Scope, job.ClaimID)
}
func (s *Store) CommitClaimed(ctx context.Context, job polling.Job, revision string, change polling.Transition) error {
	if !validClaimID(job.ClaimID) {
		return polling.ErrInvalid
	}
	return s.commit(ctx, job.Scope, revision, change, job.ClaimID)
}

// Finish applies exactly one still-owned, unexpired claim. A stale worker
// cannot postpone or unsuspend work that a subsequent worker has claimed.
func (s *Store) Finish(ctx context.Context, job polling.Job, decision polling.Decision) error {
	scope, err := polling.NormalizeScope(job.Scope)
	if err != nil {
		return err
	}
	if !validClaimID(job.ClaimID) || !decision.Valid() {
		return polling.ErrInvalid
	}
	// Ceil rather than adding a duration unconditionally (which can overflow
	// for a very long upstream Retry-After).
	micros := decision.Delay.Microseconds()
	if decision.Delay%time.Microsecond != 0 {
		micros++
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE relay_poll_state
		SET next_due_at=clock_timestamp()+($5::bigint * interval '1 microsecond'),
			failure_count=$6,suspended=$7,claim_id=NULL,claim_until=NULL
		WHERE account_id=$1 AND subreddit=$2 AND source_kind=$3 AND claim_id=$4
		  AND claim_until>clock_timestamp()`,
		scope.AccountID, scope.Subreddit, scope.Kind, job.ClaimID, micros, decision.Failures, decision.Suspended)
	if err != nil {
		return dbError(ctx)
	}
	count, err := res.RowsAffected()
	if err != nil {
		return dbError(ctx)
	}
	if count != 1 {
		return polling.ErrConflict
	}
	return nil
}

// Resume is an internal operation for use only after the authorized account
// registry verifies repaired access. It invalidates any old claim and schedules
// a fresh check without resetting the committed cursor.
func (s *Store) Resume(ctx context.Context, scope polling.Scope) error {
	scope, err := polling.NormalizeScope(scope)
	if err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx, `
		UPDATE relay_poll_state SET suspended=false,failure_count=0,next_due_at=clock_timestamp(),
			claim_id=NULL,claim_until=NULL,revision=revision+1
		WHERE account_id=$1 AND subreddit=$2 AND source_kind=$3 AND suspended`,
		scope.AccountID, scope.Subreddit, scope.Kind)
	if err != nil {
		return dbError(ctx)
	}
	count, err := res.RowsAffected()
	if err != nil {
		return dbError(ctx)
	}
	if count != 1 {
		return polling.ErrConflict
	}
	return nil
}
