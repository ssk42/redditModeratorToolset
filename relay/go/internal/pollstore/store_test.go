package pollstore

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"testing"

	"github.com/DATA-DOG/go-sqlmock"
	"github.com/ssk42/redditModeratorToolset/relay/go/internal/polling"
)

var fixtureScope = polling.Scope{AccountID: "acct", Subreddit: "example", Kind: polling.Queue}
var fixturePrefs = polling.Preferences{Enabled: true}
var storageFailure = errors.New("synthetic driver failure with private values")

func mockStore(t *testing.T) (*Store, sqlmock.Sqlmock) {
	t.Helper()
	db, mock, err := sqlmock.New()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := mock.ExpectationsWereMet(); err != nil {
			t.Error(err)
		}
		_ = db.Close()
	})
	return New(db), mock
}

func fixtureTransition(t *testing.T) polling.Transition {
	t.Helper()
	base, err := polling.Plan(nil, polling.Snapshot{Scope: fixtureScope, Sequence: 1, Complete: true}, fixturePrefs)
	if err != nil {
		t.Fatal(err)
	}
	next, err := polling.Plan(&base.Next, polling.Snapshot{Scope: fixtureScope, Sequence: 2, Complete: true, Items: []polling.Item{{ID: "new"}}}, fixturePrefs)
	if err != nil {
		t.Fatal(err)
	}
	return next
}

func TestTokenValidation(t *testing.T) {
	token := revisionToken(fixtureScope, 3, 4)
	if revision, err := parseToken(fixtureScope, token, 4); err != nil || revision != 3 {
		t.Fatalf("valid token rejected: %d %v", revision, err)
	}
	other := fixtureScope
	other.AccountID = "other"
	for _, tc := range []struct {
		scope polling.Scope
		token string
		seq   uint64
	}{
		{fixtureScope, "bad", 4}, {fixtureScope, token, 0}, {fixtureScope, token, uint64(math.MaxInt64) + 1},
		{fixtureScope, token, 5}, {fixtureScope, revisionToken(fixtureScope, 0, 4), 4},
		{fixtureScope, revisionToken(fixtureScope, 3, -1), 4}, {other, token, 4},
		{fixtureScope, token + ":garbage", 4},
	} {
		if _, err := parseToken(tc.scope, tc.token, tc.seq); !errors.Is(err, polling.ErrInvalid) {
			t.Fatal("invalid lease admitted")
		}
	}
}

func TestEnrollValidationAndResults(t *testing.T) {
	ctx := context.Background()
	store, mock := mockStore(t)
	bad := fixtureScope
	bad.Subreddit = "/"
	if err := store.Enroll(ctx, bad, fixturePrefs); !errors.Is(err, polling.ErrInvalid) {
		t.Fatalf("invalid scope: %v", err)
	}
	if err := store.Enroll(ctx, fixtureScope, polling.Preferences{ReportReasons: []string{" "}}); !errors.Is(err, polling.ErrInvalid) {
		t.Fatalf("invalid prefs: %v", err)
	}
	for _, tc := range []struct {
		name          string
		result        sql.Result
		execErr, want error
	}{
		{"success", sqlmock.NewResult(0, 1), nil, nil},
		{"duplicate", sqlmock.NewResult(0, 0), nil, ErrAlreadyEnrolled},
		{"exec failure", nil, storageFailure, ErrStorage},
		{"rows failure", sqlmock.NewErrorResult(storageFailure), nil, ErrStorage},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := mock.ExpectExec("INSERT INTO relay_poll_state").WithArgs("acct", "example", polling.Queue, `{"enabled":true}`)
			if tc.execErr != nil {
				e.WillReturnError(tc.execErr)
			} else {
				e.WillReturnResult(tc.result)
			}
			err := store.Enroll(ctx, fixtureScope, fixturePrefs)
			if !errors.Is(err, tc.want) {
				t.Fatalf("got %v want %v", err, tc.want)
			}
		})
	}
}

func rows() *sqlmock.Rows {
	return sqlmock.NewRows([]string{"revision", "allocated_sequence", "committed_sequence", "cursor", "preferences"})
}
func beginExpectation(mock sqlmock.Sqlmock) *sqlmock.ExpectedQuery {
	return mock.ExpectQuery("UPDATE relay_poll_state").WithArgs("acct", "example", polling.Queue)
}
func TestBeginValidationAndPersistedState(t *testing.T) {
	ctx := context.Background()
	store, mock := mockStore(t)
	bad := fixtureScope
	bad.AccountID = ""
	if _, err := store.Begin(ctx, bad); !errors.Is(err, polling.ErrInvalid) {
		t.Fatalf("bad scope: %v", err)
	}
	beginExpectation(mock).WillReturnRows(rows())
	if _, err := store.Begin(ctx, fixtureScope); !errors.Is(err, ErrNotEnrolled) {
		t.Fatalf("missing scope: %v", err)
	}
	beginExpectation(mock).WillReturnError(storageFailure)
	if _, err := store.Begin(ctx, fixtureScope); !errors.Is(err, ErrStorage) {
		t.Fatalf("db error: %v", err)
	}
	beginExpectation(mock).WillReturnRows(rows().AddRow(1, 1, 0, nil, `{"enabled":true}`))
	lease, err := store.Begin(ctx, fixtureScope)
	if err != nil || lease.Sequence != 1 || lease.Cursor != nil || !lease.Preferences.Enabled {
		t.Fatalf("initial lease: %+v %v", lease, err)
	}
	cursor := fixtureTransition(t).Next
	encoded, _ := json.Marshal(cursor)
	beginExpectation(mock).WillReturnRows(rows().AddRow(2, 3, 2, encoded, `{"enabled":true,"report_reasons":[" Spam ","spam"]}`))
	lease, err = store.Begin(ctx, fixtureScope)
	if err != nil || lease.Sequence != 3 || lease.Cursor.Sequence != 2 || len(lease.Preferences.ReportReasons) != 1 || lease.Preferences.ReportReasons[0] != "spam" {
		t.Fatalf("restored lease: %+v %v", lease, err)
	}
	for _, tc := range []struct {
		name               string
		rev, alloc, commit int
		cursor             any
		prefs              string
		want               error
	}{
		{"revision", 0, 1, 0, nil, `{}`, polling.ErrInvalid},
		{"sequence", 1, 0, 0, nil, `{}`, polling.ErrInvalid},
		{"negative commit", 1, 2, -1, nil, `{}`, polling.ErrInvalid},
		{"overcommitted", 1, 2, 2, nil, `{}`, polling.ErrInvalid},
		{"invalid cursor JSON", 1, 3, 2, `broken`, `{}`, polling.ErrInvalid},
		{"sequence mismatch", 1, 4, 3, encoded, `{}`, polling.ErrInvalid},
		{"missing cursor", 1, 3, 2, nil, `{}`, polling.ErrInvalid},
		{"cursor without commit", 1, 3, 0, `{"sequence":0}`, `{}`, polling.ErrInvalid},
		{"bad cursor version", 1, 3, 2, `{"sequence":2,"version":999}`, `{}`, polling.ErrInvalid},
		{"invalid prefs JSON", 1, 1, 0, nil, `broken`, polling.ErrInvalid},
		{"invalid filter", 1, 1, 0, nil, `{"report_reasons":[" "]}`, polling.ErrInvalid},
	} {
		t.Run(tc.name, func(t *testing.T) {
			beginExpectation(mock).WillReturnRows(rows().AddRow(tc.rev, tc.alloc, tc.commit, tc.cursor, tc.prefs))
			if _, err := store.Begin(ctx, fixtureScope); !errors.Is(err, tc.want) {
				t.Fatalf("got %v want %v", err, tc.want)
			}
		})
	}
}

func expectCursorUpdate(mock sqlmock.Sqlmock) *sqlmock.ExpectedExec {
	return mock.ExpectExec("UPDATE relay_poll_state").WithArgs("acct", "example", polling.Queue, sqlmock.AnyArg(), int64(2), int64(1), 1)
}

func TestCommitValidationAndTransactionBranches(t *testing.T) {
	ctx := context.Background()
	store, mock := mockStore(t)
	change := fixtureTransition(t)
	token := revisionToken(fixtureScope, 1, 2)
	bad := fixtureScope
	bad.AccountID = ""
	if err := store.Commit(ctx, bad, token, change); !errors.Is(err, polling.ErrInvalid) {
		t.Fatalf("bad scope: %v", err)
	}
	if err := store.Commit(ctx, fixtureScope, token, polling.Transition{}); err == nil {
		t.Fatal("invalid transition accepted")
	}
	if err := store.Commit(ctx, fixtureScope, "bad", change); !errors.Is(err, polling.ErrInvalid) {
		t.Fatal("invalid token accepted")
	}
	mock.ExpectBegin().WillReturnError(storageFailure)
	if err := store.Commit(ctx, fixtureScope, token, change); !errors.Is(err, ErrStorage) {
		t.Fatalf("begin error: %v", err)
	}
	for _, tc := range []struct {
		name                                  string
		updateResult                          sql.Result
		updateErr, insertErr, commitErr, want error
	}{
		{"update error", nil, storageFailure, nil, nil, ErrStorage},
		{"rows error", sqlmock.NewErrorResult(storageFailure), nil, nil, nil, ErrStorage},
		{"conflict", sqlmock.NewResult(0, 0), nil, nil, nil, polling.ErrConflict},
		{"insert error", sqlmock.NewResult(0, 1), nil, storageFailure, nil, ErrStorage},
		{"commit error", sqlmock.NewResult(0, 1), nil, nil, storageFailure, ErrStorage},
		{"success", sqlmock.NewResult(0, 1), nil, nil, nil, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mock.ExpectBegin()
			update := expectCursorUpdate(mock)
			if tc.updateErr != nil {
				update.WillReturnError(tc.updateErr)
			} else {
				update.WillReturnResult(tc.updateResult)
			}
			if tc.name == "update error" || tc.name == "rows error" || tc.name == "conflict" {
				mock.ExpectRollback()
			} else {
				insert := mock.ExpectExec("INSERT INTO relay_notification_outbox").WithArgs("acct", "example", polling.Queue, `[{"notification_key":"`+change.Notifications[0].Key+`","item_id":"new"}]`, int64(2))
				if tc.insertErr != nil {
					insert.WillReturnError(tc.insertErr)
					mock.ExpectRollback()
				} else {
					insert.WillReturnResult(sqlmock.NewResult(0, 1))
					commit := mock.ExpectCommit()
					if tc.commitErr != nil {
						commit.WillReturnError(tc.commitErr)
					}
				}
			}
			if err := store.Commit(ctx, fixtureScope, token, change); !errors.Is(err, tc.want) {
				t.Fatalf("got %v want %v", err, tc.want)
			}
		})
	}
}

func prefRead(mock sqlmock.Sqlmock) *sqlmock.ExpectedQuery {
	return mock.ExpectQuery("SELECT preferences::text FROM relay_poll_state").WithArgs("acct", "example", polling.Queue)
}
func prefRows(value string) *sqlmock.Rows {
	return sqlmock.NewRows([]string{"preferences"}).AddRow(value)
}
func TestSetPreferencesValidationAndTransactionBranches(t *testing.T) {
	ctx := context.Background()
	store, mock := mockStore(t)
	bad := fixtureScope
	bad.AccountID = ""
	if err := store.SetPreferences(ctx, bad, fixturePrefs); !errors.Is(err, polling.ErrInvalid) {
		t.Fatalf("bad scope: %v", err)
	}
	if err := store.SetPreferences(ctx, fixtureScope, polling.Preferences{ReportReasons: []string{" "}}); !errors.Is(err, polling.ErrInvalid) {
		t.Fatalf("bad prefs: %v", err)
	}
	mock.ExpectBegin().WillReturnError(storageFailure)
	if err := store.SetPreferences(ctx, fixtureScope, fixturePrefs); !errors.Is(err, ErrStorage) {
		t.Fatalf("begin failure: %v", err)
	}
	for _, tc := range []struct {
		name, current                                  string
		readErr, updateErr, cancelErr, commitErr, want error
	}{
		{"missing", "", sql.ErrNoRows, nil, nil, nil, ErrNotEnrolled},
		{"read failure", "", storageFailure, nil, nil, nil, ErrStorage},
		{"bad JSON", "broken", nil, nil, nil, nil, polling.ErrInvalid},
		{"bad saved prefs", `{"report_reasons":[" "]}`, nil, nil, nil, nil, polling.ErrInvalid},
		{"same prefs", `{"enabled": true}`, nil, nil, nil, nil, nil},
		{"update failure", `{"enabled":false}`, nil, storageFailure, nil, nil, ErrStorage},
		{"cancel failure", `{"enabled":false}`, nil, nil, storageFailure, nil, ErrStorage},
		{"commit failure", `{"enabled":false}`, nil, nil, nil, storageFailure, ErrStorage},
		{"success", `{"enabled":false}`, nil, nil, nil, nil, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mock.ExpectBegin()
			read := prefRead(mock)
			if tc.readErr != nil {
				read.WillReturnError(tc.readErr)
				mock.ExpectRollback()
			} else {
				read.WillReturnRows(prefRows(tc.current))
				if tc.name == "bad JSON" || tc.name == "bad saved prefs" {
					mock.ExpectRollback()
				} else if tc.name == "same prefs" {
					mock.ExpectCommit()
				} else {
					update := mock.ExpectExec("UPDATE relay_poll_state SET preferences").WithArgs("acct", "example", polling.Queue, `{"enabled":true}`)
					if tc.updateErr != nil {
						update.WillReturnError(tc.updateErr)
						mock.ExpectRollback()
					} else {
						update.WillReturnResult(sqlmock.NewResult(0, 1))
						cancel := mock.ExpectExec("UPDATE relay_notification_outbox").WithArgs("acct", "example", polling.Queue)
						if tc.cancelErr != nil {
							cancel.WillReturnError(tc.cancelErr)
							mock.ExpectRollback()
						} else {
							cancel.WillReturnResult(sqlmock.NewResult(0, 1))
							commit := mock.ExpectCommit()
							if tc.commitErr != nil {
								commit.WillReturnError(tc.commitErr)
							}
						}
					}
				}
			}
			if err := store.SetPreferences(ctx, fixtureScope, fixturePrefs); !errors.Is(err, tc.want) {
				t.Fatalf("got %v want %v", err, tc.want)
			}
		})
	}
}

func TestStorageFailurePreservesCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if !errors.Is(dbError(ctx), context.Canceled) {
		t.Fatal("cancellation lost")
	}
	if !errors.Is(dbError(context.Background()), ErrStorage) {
		t.Fatal("storage classification lost")
	}
}

func TestOutboxBatchAffectedRowMismatchRollsBack(t *testing.T) {
	ctx := context.Background()
	store, mock := mockStore(t)
	change := fixtureTransition(t)
	token := revisionToken(fixtureScope, 1, 2)
	for _, result := range []sql.Result{sqlmock.NewErrorResult(storageFailure), sqlmock.NewResult(0, 0)} {
		mock.ExpectBegin()
		expectCursorUpdate(mock).WillReturnResult(sqlmock.NewResult(0, 1))
		mock.ExpectExec("INSERT INTO relay_notification_outbox").WithArgs("acct", "example", polling.Queue, sqlmock.AnyArg(), int64(2)).WillReturnResult(result)
		mock.ExpectRollback()
		if err := store.Commit(ctx, fixtureScope, token, change); !errors.Is(err, ErrStorage) {
			t.Fatalf("invalid batch count committed: %v", err)
		}
	}
}

func TestCorruptSavedPreferenceAllowsExplicitOptOut(t *testing.T) {
	ctx := context.Background()
	store, mock := mockStore(t)
	for _, old := range []string{`broken`, `{"enabled":true,"report_reasons":[" "]}`} {
		mock.ExpectBegin()
		prefRead(mock).WillReturnRows(prefRows(old))
		mock.ExpectExec("UPDATE relay_poll_state SET preferences").WithArgs("acct", "example", polling.Queue, `{"enabled":false}`).WillReturnResult(sqlmock.NewResult(0, 1))
		mock.ExpectExec("UPDATE relay_notification_outbox").WithArgs("acct", "example", polling.Queue).WillReturnResult(sqlmock.NewResult(0, 1))
		mock.ExpectCommit()
		if err := store.SetPreferences(ctx, fixtureScope, polling.Preferences{}); err != nil {
			t.Fatalf("explicit opt-out refused: %v", err)
		}
	}
}
