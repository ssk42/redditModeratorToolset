package pollstore

import (
	"context"
	"database/sql"
	"errors"
	"testing"
	"time"

	"github.com/DATA-DOG/go-sqlmock"
	"github.com/ssk42/redditModeratorToolset/relay/go/internal/ratelimit"
)

var budgetNow = time.Date(2026, time.December, 26, 15, 0, 0, 0, time.UTC)
var budgetConfig = ratelimit.Config{Global: ratelimit.Policy{Burst: 3, Refill: time.Hour}, PerAccount: ratelimit.Policy{Burst: 1, Refill: time.Hour}, MaxAccounts: 4, UnknownCooldown: time.Minute}

func mockBudget(t *testing.T) (*BudgetStore, sqlmock.Sqlmock) {
	t.Helper()
	store, mock := mockStore(t)
	b, err := NewBudget(store.db, "app", budgetConfig)
	if err != nil {
		t.Fatal(err)
	}
	return b, mock
}
func groupRows(config ratelimit.Config, tokens float64, blocked any) *sqlmock.Rows {
	return sqlmock.NewRows([]string{"global_burst", "global_refill_us", "account_burst", "account_refill_us", "max_accounts", "unknown_cooldown_us", "tokens", "refreshed_at", "blocked_until"}).
		AddRow(config.Global.Burst, config.Global.Refill.Microseconds(), config.PerAccount.Burst, config.PerAccount.Refill.Microseconds(), config.MaxAccounts, config.UnknownCooldown.Microseconds(), tokens, budgetNow, blocked)
}
func expectGroup(mock sqlmock.Sqlmock) *sqlmock.ExpectedQuery {
	return mock.ExpectQuery("SELECT global_burst,global_refill_us").WithArgs("app")
}
func expectClock(mock sqlmock.Sqlmock) *sqlmock.ExpectedQuery {
	return mock.ExpectQuery("SELECT clock_timestamp\\(\\)")
}
func lockFixture(mock sqlmock.Sqlmock, tokens float64, blocked any) {
	expectGroup(mock).WillReturnRows(groupRows(budgetConfig, tokens, blocked))
	expectClock(mock).WillReturnRows(sqlmock.NewRows([]string{"clock_timestamp"}).AddRow(budgetNow))
}
func expectAccount(mock sqlmock.Sqlmock) *sqlmock.ExpectedQuery {
	return mock.ExpectQuery("SELECT tokens,refreshed_at FROM relay_budget_account").WithArgs("app", "acct")
}
func accountRows(tokens float64) *sqlmock.Rows {
	return sqlmock.NewRows([]string{"tokens", "refreshed_at"}).AddRow(tokens, budgetNow)
}
func expectUpdateGroup(mock sqlmock.Sqlmock, tokens float64, blocked any) *sqlmock.ExpectedExec {
	return mock.ExpectExec("UPDATE relay_budget_group SET tokens").WithArgs("app", tokens, budgetNow, blocked)
}
func expectProvision(mock sqlmock.Sqlmock) *sqlmock.ExpectedExec {
	return mock.ExpectExec("INSERT INTO relay_budget_group").WithArgs("app", budgetConfig.Global.Burst, budgetConfig.Global.Refill.Microseconds(), budgetConfig.PerAccount.Burst, budgetConfig.PerAccount.Refill.Microseconds(), budgetConfig.MaxAccounts, budgetConfig.UnknownCooldown.Microseconds(), float64(budgetConfig.Global.Burst))
}

func TestBudgetStoreConfigAndProvision(t *testing.T) {
	ctx := context.Background()
	b, mock := mockBudget(t)
	if _, err := NewBudget(nil, "app", budgetConfig); !errors.Is(err, ratelimit.ErrConfig) {
		t.Fatal("nil database admitted")
	}
	if _, err := NewBudget(b.db, "bad/group", budgetConfig); !errors.Is(err, ratelimit.ErrConfig) {
		t.Fatal("invalid group admitted")
	}
	invalid := budgetConfig
	invalid.Global.Refill = time.Nanosecond
	if _, err := NewBudget(b.db, "app", invalid); !errors.Is(err, ratelimit.ErrConfig) {
		t.Fatal("non-database precision admitted")
	}
	mock.ExpectBegin().WillReturnError(storageFailure)
	if err := b.Provision(ctx); !errors.Is(err, ErrStorage) {
		t.Fatalf("begin failure: %v", err)
	}
	mock.ExpectBegin()
	expectProvision(mock).WillReturnError(storageFailure)
	mock.ExpectRollback()
	if err := b.Provision(ctx); !errors.Is(err, ErrStorage) {
		t.Fatalf("insert failure: %v", err)
	}
	mock.ExpectBegin()
	expectProvision(mock).WillReturnResult(sqlmock.NewResult(0, 1))
	expectGroup(mock).WillReturnError(sql.ErrNoRows)
	mock.ExpectRollback()
	if err := b.Provision(ctx); !errors.Is(err, ErrBudgetNotProvisioned) {
		t.Fatalf("missing provision: %v", err)
	}
	mock.ExpectBegin()
	expectProvision(mock).WillReturnResult(sqlmock.NewResult(0, 1))
	lockFixture(mock, 3, nil)
	mock.ExpectCommit().WillReturnError(storageFailure)
	if err := b.Provision(ctx); !errors.Is(err, ErrStorage) {
		t.Fatalf("commit failure: %v", err)
	}
	mock.ExpectBegin()
	expectProvision(mock).WillReturnResult(sqlmock.NewResult(0, 0))
	lockFixture(mock, 1, nil)
	mock.ExpectCommit()
	if err := b.Provision(ctx); err != nil {
		t.Fatal(err)
	}
}

func TestBudgetStoreReserveDenialsAndFailures(t *testing.T) {
	ctx := context.Background()
	b, mock := mockBudget(t)
	if err := b.Reserve(ctx, "bad/"); !errors.Is(err, ratelimit.ErrConfig) {
		t.Fatal("invalid account admitted")
	}
	mock.ExpectBegin().WillReturnError(storageFailure)
	if err := b.Reserve(ctx, "acct"); !errors.Is(err, ErrStorage) {
		t.Fatalf("begin failure: %v", err)
	}
	for _, tc := range []struct {
		name  string
		setup func()
		want  error
	}{
		{"missing group", func() { expectGroup(mock).WillReturnError(sql.ErrNoRows) }, ErrBudgetNotProvisioned},
		{"group query error", func() { expectGroup(mock).WillReturnError(storageFailure) }, ErrStorage},
		{"different policy", func() {
			different := budgetConfig
			different.Global.Burst++
			expectGroup(mock).WillReturnRows(groupRows(different, 3, nil))
		}, ratelimit.ErrConfig},
		{"clock error", func() {
			expectGroup(mock).WillReturnRows(groupRows(budgetConfig, 3, nil))
			expectClock(mock).WillReturnError(storageFailure)
		}, ErrStorage},
		{"blocked", func() { lockFixture(mock, 3, budgetNow.Add(time.Minute)) }, ratelimit.ErrLimited},
		{"bad global state", func() { lockFixture(mock, -1, nil) }, ratelimit.ErrConfig},
		{"account read error", func() { lockFixture(mock, 3, nil); expectAccount(mock).WillReturnError(storageFailure) }, ErrStorage},
		{"global empty new account", func() { lockFixture(mock, 0, nil); expectAccount(mock).WillReturnError(sql.ErrNoRows) }, ratelimit.ErrLimited},
		{"account count error", func() {
			lockFixture(mock, 3, nil)
			expectAccount(mock).WillReturnError(sql.ErrNoRows)
			mock.ExpectQuery("SELECT count").WithArgs("app").WillReturnError(storageFailure)
		}, ErrStorage},
		{"account cap", func() {
			lockFixture(mock, 3, nil)
			expectAccount(mock).WillReturnError(sql.ErrNoRows)
			mock.ExpectQuery("SELECT count").WithArgs("app").WillReturnRows(sqlmock.NewRows([]string{"count"}).AddRow(4))
		}, ratelimit.ErrCapacity},
		{"account corrupt", func() { lockFixture(mock, 3, nil); expectAccount(mock).WillReturnRows(accountRows(2)) }, ratelimit.ErrConfig},
		{"account empty", func() { lockFixture(mock, 3, nil); expectAccount(mock).WillReturnRows(accountRows(0)) }, ratelimit.ErrLimited},
		{"group update error", func() {
			lockFixture(mock, 3, nil)
			expectAccount(mock).WillReturnRows(accountRows(1))
			expectUpdateGroup(mock, 2, nil).WillReturnError(storageFailure)
		}, ErrStorage},
		{"group rows error", func() {
			lockFixture(mock, 3, nil)
			expectAccount(mock).WillReturnRows(accountRows(1))
			expectUpdateGroup(mock, 2, nil).WillReturnResult(sqlmock.NewErrorResult(storageFailure))
		}, ErrStorage},
		{"account update error", func() {
			lockFixture(mock, 3, nil)
			expectAccount(mock).WillReturnRows(accountRows(1))
			expectUpdateGroup(mock, 2, nil).WillReturnResult(sqlmock.NewResult(0, 1))
			mock.ExpectExec("UPDATE relay_budget_account SET tokens").WithArgs("app", "acct", float64(0), budgetNow).WillReturnError(storageFailure)
		}, ErrStorage},
		{"account update affected no row", func() {
			lockFixture(mock, 3, nil)
			expectAccount(mock).WillReturnRows(accountRows(1))
			expectUpdateGroup(mock, 2, nil).WillReturnResult(sqlmock.NewResult(0, 1))
			mock.ExpectExec("UPDATE relay_budget_account SET tokens").WithArgs("app", "acct", float64(0), budgetNow).WillReturnResult(sqlmock.NewResult(0, 0))
		}, ErrStorage},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mock.ExpectBegin()
			tc.setup()
			mock.ExpectRollback()
			if err := b.Reserve(ctx, "acct"); !errors.Is(err, tc.want) {
				t.Fatalf("got %v want %v", err, tc.want)
			}
		})
	}
	mock.ExpectBegin()
	lockFixture(mock, 3, nil)
	expectAccount(mock).WillReturnRows(accountRows(1))
	expectUpdateGroup(mock, 2, nil).WillReturnResult(sqlmock.NewResult(0, 1))
	mock.ExpectExec("UPDATE relay_budget_account SET tokens").WithArgs("app", "acct", float64(0), budgetNow).WillReturnResult(sqlmock.NewResult(0, 1))
	mock.ExpectCommit().WillReturnError(storageFailure)
	if err := b.Reserve(ctx, "acct"); !errors.Is(err, ErrStorage) {
		t.Fatalf("uncertain commit was admitted: %v", err)
	}
	mock.ExpectBegin()
	lockFixture(mock, 3, nil)
	expectAccount(mock).WillReturnError(sql.ErrNoRows)
	mock.ExpectQuery("SELECT count").WithArgs("app").WillReturnRows(sqlmock.NewRows([]string{"count"}).AddRow(0))
	expectUpdateGroup(mock, 2, nil).WillReturnResult(sqlmock.NewResult(0, 1))
	mock.ExpectExec("INSERT INTO relay_budget_account").WithArgs("app", "acct", float64(0), budgetNow).WillReturnResult(sqlmock.NewResult(0, 1))
	mock.ExpectCommit()
	if err := b.Reserve(ctx, "acct"); err != nil {
		t.Fatal(err)
	}
	mock.ExpectBegin()
	lockFixture(mock, 3, nil)
	expectAccount(mock).WillReturnRows(accountRows(1))
	expectUpdateGroup(mock, 2, nil).WillReturnResult(sqlmock.NewResult(0, 1))
	mock.ExpectExec("UPDATE relay_budget_account SET tokens").WithArgs("app", "acct", float64(0), budgetNow).WillReturnResult(sqlmock.NewResult(0, 1))
	mock.ExpectCommit()
	if err := b.Reserve(ctx, "acct"); err != nil {
		t.Fatal(err)
	}
}

func TestBudgetStoreObservationTransactions(t *testing.T) {
	ctx := context.Background()
	b, mock := mockBudget(t)
	if err := b.Observe(ctx, "bad/", ratelimit.Feedback{}); !errors.Is(err, ratelimit.ErrConfig) {
		t.Fatal("invalid account observed")
	}
	mock.ExpectBegin().WillReturnError(storageFailure)
	if err := b.Observe(ctx, "acct", ratelimit.Feedback{}); !errors.Is(err, ErrStorage) {
		t.Fatalf("begin failure: %v", err)
	}
	mock.ExpectBegin()
	expectGroup(mock).WillReturnError(sql.ErrNoRows)
	mock.ExpectRollback()
	if err := b.Observe(ctx, "acct", ratelimit.Feedback{}); !errors.Is(err, ErrBudgetNotProvisioned) {
		t.Fatalf("unknown group: %v", err)
	}
	existsQuery := func() *sqlmock.ExpectedQuery { return mock.ExpectQuery("SELECT EXISTS").WithArgs("app", "acct") }
	for _, tc := range []struct {
		name  string
		setup func()
		want  error
	}{
		{"account error", func() { lockFixture(mock, 3, nil); existsQuery().WillReturnError(storageFailure) }, ErrStorage},
		{"missing account", func() {
			lockFixture(mock, 3, nil)
			existsQuery().WillReturnRows(sqlmock.NewRows([]string{"exists"}).AddRow(false))
		}, ratelimit.ErrConfig},
		{"corrupt global", func() {
			lockFixture(mock, -1, nil)
			existsQuery().WillReturnRows(sqlmock.NewRows([]string{"exists"}).AddRow(true))
		}, ratelimit.ErrConfig},
		{"update failure", func() {
			lockFixture(mock, 3, nil)
			existsQuery().WillReturnRows(sqlmock.NewRows([]string{"exists"}).AddRow(true))
			expectUpdateGroup(mock, 3, budgetNow.Add(time.Minute+time.Microsecond)).WillReturnError(storageFailure)
		}, ErrStorage},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mock.ExpectBegin()
			tc.setup()
			mock.ExpectRollback()
			if err := b.Observe(ctx, "acct", ratelimit.Feedback{StatusCode: 429, RetryAfter: time.Minute + time.Nanosecond}); !errors.Is(err, tc.want) {
				t.Fatalf("got %v want %v", err, tc.want)
			}
		})
	}
	for _, commitErr := range []error{nil, storageFailure} {
		mock.ExpectBegin()
		lockFixture(mock, 3, nil)
		existsQuery().WillReturnRows(sqlmock.NewRows([]string{"exists"}).AddRow(true))
		expectUpdateGroup(mock, 3, budgetNow.Add(time.Minute+time.Microsecond)).WillReturnResult(sqlmock.NewResult(0, 1))
		c := mock.ExpectCommit()
		if commitErr != nil {
			c.WillReturnError(commitErr)
		}
		err := b.Observe(ctx, "acct", ratelimit.Feedback{StatusCode: 429, RetryAfter: time.Minute + time.Nanosecond})
		if commitErr == nil && err != nil || commitErr != nil && !errors.Is(err, ErrStorage) {
			t.Fatalf("commit error handling: %v", err)
		}
	}
}
