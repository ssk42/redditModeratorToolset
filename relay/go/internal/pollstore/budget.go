package pollstore

import (
	"context"
	"database/sql"
	_ "embed"
	"errors"
	"time"

	"github.com/ssk42/redditModeratorToolset/relay/go/internal/ratelimit"
)

var ErrBudgetNotProvisioned = errors.New("request budget group is not provisioned")

// BudgetSchema is explicitly applied after the polling migration. It is never
// run from a worker startup or request handler.
//
//go:embed 002_budget.sql
var BudgetSchema string

// BudgetStore is a shared PostgreSQL request budget. Workers sharing an OAuth
// client must use the same operator-provisioned group ID and policy.
type BudgetStore struct {
	db     *sql.DB
	group  string
	config ratelimit.Config
}

var _ ratelimit.Budget = (*BudgetStore)(nil)

func NewBudget(db *sql.DB, group string, config ratelimit.Config) (*BudgetStore, error) {
	if db == nil || !ratelimit.ValidKey(group) || ratelimit.ValidateConfig(config) != nil ||
		config.Global.Refill%time.Microsecond != 0 || config.PerAccount.Refill%time.Microsecond != 0 ||
		config.UnknownCooldown%time.Microsecond != 0 {
		return nil, ratelimit.ErrConfig
	}
	return &BudgetStore{db: db, group: group, config: config}, nil
}

// Provision creates an explicit operator-owned group, or verifies that an
// existing group's policy is identical. Reopening never replenishes tokens.
func (b *BudgetStore) Provision(ctx context.Context) error {
	tx, err := b.db.BeginTx(ctx, nil)
	if err != nil {
		return dbError(ctx)
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, `
		INSERT INTO relay_budget_group (group_id,global_burst,global_refill_us,account_burst,
			account_refill_us,max_accounts,unknown_cooldown_us,tokens)
		VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
		b.group, b.config.Global.Burst, b.config.Global.Refill.Microseconds(),
		b.config.PerAccount.Burst, b.config.PerAccount.Refill.Microseconds(), b.config.MaxAccounts, b.config.UnknownCooldown.Microseconds(), float64(b.config.Global.Burst))
	if err != nil {
		return dbError(ctx)
	}
	if _, _, _, err := b.lockGroup(ctx, tx); err != nil {
		return err
	}
	if tx.Commit() != nil {
		return dbError(ctx)
	}
	return nil
}

func (b *BudgetStore) lockGroup(ctx context.Context, tx *sql.Tx) (ratelimit.TokenState, time.Time, time.Time, error) {
	var state ratelimit.TokenState
	var blocked sql.NullTime
	var gb, ab, cap int
	var gr, ar, cd int64
	err := tx.QueryRowContext(ctx, `
		SELECT global_burst,global_refill_us,account_burst,account_refill_us,
			max_accounts,unknown_cooldown_us,tokens,refreshed_at,blocked_until
		FROM relay_budget_group WHERE group_id=$1 FOR UPDATE`, b.group).
		Scan(&gb, &gr, &ab, &ar, &cap, &cd, &state.Tokens, &state.RefreshedAt, &blocked)
	if errors.Is(err, sql.ErrNoRows) {
		return ratelimit.TokenState{}, time.Time{}, time.Time{}, ErrBudgetNotProvisioned
	}
	if err != nil {
		return ratelimit.TokenState{}, time.Time{}, time.Time{}, dbError(ctx)
	}
	if gb != b.config.Global.Burst || gr != b.config.Global.Refill.Microseconds() ||
		ab != b.config.PerAccount.Burst || ar != b.config.PerAccount.Refill.Microseconds() ||
		cap != b.config.MaxAccounts || cd != b.config.UnknownCooldown.Microseconds() {
		return ratelimit.TokenState{}, time.Time{}, time.Time{}, ratelimit.ErrConfig
	}
	// Read database time only after obtaining the transaction's group lock.
	// Client clocks and a transaction's pre-lock start time are not used.
	var now time.Time
	if err = tx.QueryRowContext(ctx, "SELECT clock_timestamp()").Scan(&now); err != nil {
		return ratelimit.TokenState{}, time.Time{}, time.Time{}, dbError(ctx)
	}
	return state, blocked.Time, now, nil
}

func (b *BudgetStore) updateGroup(ctx context.Context, tx *sql.Tx, state ratelimit.TokenState, blocked time.Time) error {
	var until any
	if !blocked.IsZero() {
		until = blocked
	}
	res, err := tx.ExecContext(ctx, `
		UPDATE relay_budget_group SET tokens=$2,refreshed_at=$3,blocked_until=$4 WHERE group_id=$1`,
		b.group, state.Tokens, state.RefreshedAt, until)
	if err != nil {
		return dbError(ctx)
	}
	if count, err := res.RowsAffected(); err != nil || count != 1 {
		return dbError(ctx)
	}
	return nil
}

// Reserve atomically admits against both the app-wide and account bucket.
// Failure or denied admission consumes no tokens. A commit with an uncertain
// outcome is treated as failed; never make the outbound request on error.
func (b *BudgetStore) Reserve(ctx context.Context, accountID string) error {
	if !ratelimit.ValidKey(accountID) {
		return ratelimit.ErrConfig
	}
	tx, err := b.db.BeginTx(ctx, nil)
	if err != nil {
		return dbError(ctx)
	}
	defer tx.Rollback()
	global, blocked, now, err := b.lockGroup(ctx, tx)
	if err != nil {
		return err
	}
	if now.Before(blocked) {
		return &ratelimit.LimitedError{RetryAfter: blocked.Sub(now)}
	}
	global, globalWait, err := ratelimit.Advance(b.config.Global, global, now)
	if err != nil {
		return err
	}
	var account ratelimit.TokenState
	err = tx.QueryRowContext(ctx, `
		SELECT tokens,refreshed_at FROM relay_budget_account WHERE group_id=$1 AND account_id=$2`,
		b.group, accountID).Scan(&account.Tokens, &account.RefreshedAt)
	newAccount := errors.Is(err, sql.ErrNoRows)
	if newAccount {
		if globalWait > 0 {
			return &ratelimit.LimitedError{RetryAfter: globalWait}
		}
		var count int
		if err = tx.QueryRowContext(ctx, `SELECT count(*) FROM relay_budget_account WHERE group_id=$1`, b.group).Scan(&count); err != nil {
			return dbError(ctx)
		}
		if count >= b.config.MaxAccounts {
			return ratelimit.ErrCapacity
		}
		account = ratelimit.NewTokenState(b.config.PerAccount, now)
	} else if err != nil {
		return dbError(ctx)
	}
	account, accountWait, err := ratelimit.Advance(b.config.PerAccount, account, now)
	if err != nil {
		return err
	}
	if delay := max(globalWait, accountWait); delay > 0 {
		return &ratelimit.LimitedError{RetryAfter: delay}
	}
	global.Tokens--
	account.Tokens--
	if err = b.updateGroup(ctx, tx, global, blocked); err != nil {
		return err
	}
	var result sql.Result
	if newAccount {
		result, err = tx.ExecContext(ctx, `
			INSERT INTO relay_budget_account(group_id,account_id,tokens,refreshed_at) VALUES($1,$2,$3,$4)`,
			b.group, accountID, account.Tokens, account.RefreshedAt)
	} else {
		result, err = tx.ExecContext(ctx, `
			UPDATE relay_budget_account SET tokens=$3,refreshed_at=$4 WHERE group_id=$1 AND account_id=$2`,
			b.group, accountID, account.Tokens, account.RefreshedAt)
	}
	if err != nil {
		return dbError(ctx)
	}
	if count, err := result.RowsAffected(); err != nil || count != 1 {
		return dbError(ctx)
	}
	if tx.Commit() != nil {
		return dbError(ctx)
	}
	return nil
}

// Observe is serialized with all reservations for this OAuth-client group.
// Concurrent and late responses can only reduce allowance or extend cooldown.
func (b *BudgetStore) Observe(ctx context.Context, accountID string, feedback ratelimit.Feedback) error {
	if !ratelimit.ValidKey(accountID) {
		return ratelimit.ErrConfig
	}
	tx, err := b.db.BeginTx(ctx, nil)
	if err != nil {
		return dbError(ctx)
	}
	defer tx.Rollback()
	global, blocked, now, err := b.lockGroup(ctx, tx)
	if err != nil {
		return err
	}
	var exists bool
	if err = tx.QueryRowContext(ctx, `
		SELECT EXISTS(SELECT 1 FROM relay_budget_account WHERE group_id=$1 AND account_id=$2)`,
		b.group, accountID).Scan(&exists); err != nil {
		return dbError(ctx)
	}
	if !exists {
		return ratelimit.ErrConfig
	}
	global, _, err = ratelimit.Advance(b.config.Global, global, now)
	if err != nil {
		return err
	}
	global, blocked = ratelimit.ApplyFeedback(global, blocked, feedback, b.config.UnknownCooldown, now)
	if !blocked.IsZero() {
		// PostgreSQL stores microseconds. Round cooldown upward, never downward.
		rounded := blocked.Truncate(time.Microsecond)
		if rounded.Before(blocked) {
			rounded = rounded.Add(time.Microsecond)
		}
		blocked = rounded
	}
	if err = b.updateGroup(ctx, tx, global, blocked); err != nil {
		return err
	}
	if tx.Commit() != nil {
		return dbError(ctx)
	}
	return nil
}
