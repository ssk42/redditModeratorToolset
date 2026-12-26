package pollstore

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/DATA-DOG/go-sqlmock"
	"github.com/ssk42/redditModeratorToolset/relay/go/internal/polling"
)

func claimRows() *sqlmock.Rows {
	return sqlmock.NewRows([]string{"account_id", "subreddit", "source_kind", "claim_until", "failure_count"})
}

func TestClaimNextValidationAndResults(t *testing.T) {
	ctx := context.Background()
	store, mock := mockStore(t)
	for _, tc := range []struct {
		kind     polling.Kind
		duration time.Duration
	}{{"bad", time.Minute}, {polling.Queue, 0}, {polling.Queue, 31 * time.Minute}} {
		if _, err := store.ClaimNext(ctx, tc.kind, tc.duration); !errors.Is(err, polling.ErrInvalid) {
			t.Fatal("invalid claim accepted")
		}
	}
	lease := time.Minute + time.Nanosecond
	expect := func() *sqlmock.ExpectedQuery {
		return mock.ExpectQuery("WITH candidate AS").WithArgs(polling.Queue, sqlmock.AnyArg(), int64(time.Minute.Microseconds()+1))
	}
	expect().WillReturnRows(claimRows())
	if _, err := store.ClaimNext(ctx, polling.Queue, lease); !errors.Is(err, polling.ErrNoDue) {
		t.Fatalf("empty claim: %v", err)
	}
	expect().WillReturnError(storageFailure)
	if _, err := store.ClaimNext(ctx, polling.Queue, lease); !errors.Is(err, ErrStorage) {
		t.Fatalf("claim failure: %v", err)
	}
	expect().WillReturnRows(claimRows().AddRow("acct", "example", polling.Queue, budgetNow.Add(time.Minute), 2))
	job, err := store.ClaimNext(ctx, polling.Queue, lease)
	if err != nil || job.Scope != fixtureScope || job.Failures != 2 || !validClaimID(job.ClaimID) || !job.LeaseUntil.Equal(budgetNow.Add(time.Minute)) {
		t.Fatalf("wrong claim: %+v %v", job, err)
	}
}

func TestFinishClaimValidationAndResults(t *testing.T) {
	ctx := context.Background()
	store, mock := mockStore(t)
	id := strings.Repeat("a", 32)
	job := polling.Job{Scope: fixtureScope, ClaimID: id}
	decision := polling.Decision{Delay: time.Minute + time.Nanosecond, Failures: 2, Suspended: true}
	bad := job
	bad.Scope.AccountID = ""
	if err := store.Finish(ctx, bad, decision); !errors.Is(err, polling.ErrInvalid) {
		t.Fatal("invalid scope admitted")
	}
	bad = job
	bad.ClaimID = "bad"
	if err := store.Finish(ctx, bad, decision); !errors.Is(err, polling.ErrInvalid) {
		t.Fatal("invalid claim admitted")
	}
	bad = job
	bad.ClaimID = strings.Repeat("z", 32)
	if err := store.Finish(ctx, bad, decision); !errors.Is(err, polling.ErrInvalid) {
		t.Fatal("nonhex claim admitted")
	}
	if err := store.Finish(ctx, job, polling.Decision{}); !errors.Is(err, polling.ErrInvalid) {
		t.Fatal("invalid decision admitted")
	}
	for _, tc := range []struct {
		result        sql.Result
		execErr, want error
	}{
		{nil, storageFailure, ErrStorage},
		{sqlmock.NewErrorResult(storageFailure), nil, ErrStorage},
		{sqlmock.NewResult(0, 0), nil, polling.ErrConflict},
		{sqlmock.NewResult(0, 1), nil, nil},
	} {
		e := mock.ExpectExec("UPDATE relay_poll_state").WithArgs("acct", "example", polling.Queue, id, int64(time.Minute.Microseconds()+1), 2, true)
		if tc.execErr != nil {
			e.WillReturnError(tc.execErr)
		} else {
			e.WillReturnResult(tc.result)
		}
		if err := store.Finish(ctx, job, decision); !errors.Is(err, tc.want) {
			t.Fatalf("got %v want %v", err, tc.want)
		}
	}
}

func TestResumeValidationAndResults(t *testing.T) {
	ctx := context.Background()
	store, mock := mockStore(t)
	bad := fixtureScope
	bad.Subreddit = ""
	if err := store.Resume(ctx, bad); !errors.Is(err, polling.ErrInvalid) {
		t.Fatal("invalid resume admitted")
	}
	for _, tc := range []struct {
		result        sql.Result
		execErr, want error
	}{
		{nil, storageFailure, ErrStorage},
		{sqlmock.NewErrorResult(storageFailure), nil, ErrStorage},
		{sqlmock.NewResult(0, 0), nil, polling.ErrConflict},
		{sqlmock.NewResult(0, 1), nil, nil},
	} {
		e := mock.ExpectExec("UPDATE relay_poll_state SET suspended=false").WithArgs("acct", "example", polling.Queue)
		if tc.execErr != nil {
			e.WillReturnError(tc.execErr)
		} else {
			e.WillReturnResult(tc.result)
		}
		if err := store.Resume(ctx, fixtureScope); !errors.Is(err, tc.want) {
			t.Fatalf("got %v want %v", err, tc.want)
		}
	}
}

func TestClaimBoundCursorChecks(t *testing.T) {
	ctx := context.Background()
	store, mock := mockStore(t)
	job := polling.Job{Scope: fixtureScope, ClaimID: strings.Repeat("a", 32)}
	change := fixtureTransition(t)
	if _, err := store.BeginClaimed(ctx, polling.Job{}); !errors.Is(err, polling.ErrInvalid) {
		t.Fatal("invalid claim admitted to begin")
	}
	if err := store.CommitClaimed(ctx, polling.Job{}, "", change); !errors.Is(err, polling.ErrInvalid) {
		t.Fatal("invalid claim admitted to commit")
	}
	mock.ExpectQuery("UPDATE relay_poll_state.*claim_id").WithArgs("acct", "example", polling.Queue, job.ClaimID).WillReturnError(sql.ErrNoRows)
	if _, err := store.BeginClaimed(ctx, job); !errors.Is(err, polling.ErrConflict) {
		t.Fatalf("expired begin: %v", err)
	}
	mock.ExpectBegin()
	mock.ExpectExec("UPDATE relay_poll_state.*claim_id").WithArgs("acct", "example", polling.Queue, sqlmock.AnyArg(), int64(2), int64(1), 1, job.ClaimID).WillReturnResult(sqlmock.NewResult(0, 0))
	mock.ExpectRollback()
	if err := store.CommitClaimed(ctx, job, revisionToken(fixtureScope, 1, 2), change); !errors.Is(err, polling.ErrConflict) {
		t.Fatalf("expired commit: %v", err)
	}
}
