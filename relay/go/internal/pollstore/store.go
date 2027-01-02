// Package pollstore persists relay polling state and a thin notification outbox
// in PostgreSQL. It is an internal worker component, not an authenticated API.
// The account registry must authorize enrollment and preference edits before
// a production worker can use it.
package pollstore

import (
	"context"
	"crypto/sha256"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"github.com/ssk42/redditModeratorToolset/relay/go/internal/polling"
)

var (
	ErrNotEnrolled     = errors.New("poll scope is not enrolled")
	ErrAlreadyEnrolled = errors.New("poll scope is already enrolled")
	ErrStorage         = errors.New("relay poll storage failed")
)

// Schema is the first polling migration. It is never executed automatically by
// this package or the current API/worker command. A deployment must use its
// own explicit migration and account authorization process.
//
//go:embed 001_polling.sql
var Schema string

type Store struct {
	db *sql.DB
}

func New(db *sql.DB) *Store {
	return &Store{db: db}
}

var _ polling.Store = (*Store)(nil)

func dbError(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	// Driver errors can include query values. Do not leak account identifiers,
	// preferences or connection details into the scheduler's logs.
	return ErrStorage
}

func encodePrefs(scope polling.Scope, prefs polling.Preferences) (string, error) {
	normalized, err := polling.NormalizePreferences(scope.Kind, prefs)
	if err != nil {
		return "", err
	}
	data, _ := json.Marshal(normalized) // fixed fields and JSON-safe types
	return string(data), nil
}

func revisionToken(scope polling.Scope, revision, sequence int64) string {
	encoded, _ := json.Marshal(scope)
	digest := sha256.Sum256(encoded)
	return fmt.Sprintf("%x:%d:%d", digest, revision, sequence)
}

func parseToken(scope polling.Scope, token string, sequence uint64) (int64, error) {
	parts := strings.Split(token, ":")
	if len(parts) != 3 || sequence == 0 || sequence > math.MaxInt64 {
		return 0, polling.ErrInvalid
	}
	revision, e1 := strconv.ParseInt(parts[1], 10, 64)
	allocated, e2 := strconv.ParseInt(parts[2], 10, 64)
	if e1 != nil || e2 != nil || revision <= 0 || allocated <= 0 || uint64(allocated) != sequence ||
		token != revisionToken(scope, revision, allocated) {
		return 0, polling.ErrInvalid
	}
	return revision, nil
}

// Enroll registers an already-authorized scope without resetting an existing
// cursor. Prefer explicit, disabled-by-default preferences at enrollment.
func (s *Store) Enroll(ctx context.Context, scope polling.Scope, prefs polling.Preferences) error {
	scope, err := polling.NormalizeScope(scope)
	if err != nil {
		return err
	}
	encoded, err := encodePrefs(scope, prefs)
	if err != nil {
		return err
	}
	res, err := s.db.ExecContext(ctx, `
		INSERT INTO relay_poll_state (account_id, subreddit, source_kind, preferences)
		VALUES ($1, $2, $3, $4::jsonb) ON CONFLICT DO NOTHING`,
		scope.AccountID, scope.Subreddit, scope.Kind, encoded)
	if err != nil {
		return dbError(ctx)
	}
	count, err := res.RowsAffected()
	if err != nil {
		return dbError(ctx)
	}
	if count != 1 {
		return ErrAlreadyEnrolled
	}
	return nil
}

// Begin allocates a monotonically increasing sequence in one statement. The
// cursor and revision belong to the same returned row. Sequence gaps from
// failed polls are expected and do not reset the cursor.
func (s *Store) Begin(ctx context.Context, scope polling.Scope) (polling.Lease, error) {
	return s.begin(ctx, scope, "")
}
func (s *Store) begin(ctx context.Context, scope polling.Scope, claimID string) (polling.Lease, error) {
	scope, err := polling.NormalizeScope(scope)
	if err != nil {
		return polling.Lease{}, err
	}
	var revision, allocated, committed int64
	var cursorJSON, prefsJSON []byte
	query := `UPDATE relay_poll_state
		SET allocated_sequence = allocated_sequence + 1
		WHERE account_id = $1 AND subreddit = $2 AND source_kind = $3`
	args := []any{scope.AccountID, scope.Subreddit, scope.Kind}
	if claimID != "" {
		query += ` AND claim_id=$4 AND claim_until>clock_timestamp() AND NOT suspended`
		args = append(args, claimID)
	}
	query += ` RETURNING revision, allocated_sequence, committed_sequence, cursor, preferences`
	err = s.db.QueryRowContext(ctx, query, args...).
		Scan(&revision, &allocated, &committed, &cursorJSON, &prefsJSON)
	if errors.Is(err, sql.ErrNoRows) {
		if claimID != "" {
			return polling.Lease{}, polling.ErrConflict
		}
		return polling.Lease{}, ErrNotEnrolled
	}
	if err != nil {
		return polling.Lease{}, dbError(ctx)
	}
	if revision <= 0 || allocated <= 0 || committed < 0 || committed >= allocated {
		return polling.Lease{}, polling.ErrInvalid
	}
	var cursor *polling.Cursor
	if cursorJSON != nil {
		var saved polling.Cursor
		if json.Unmarshal(cursorJSON, &saved) != nil || saved.Sequence != uint64(committed) {
			return polling.Lease{}, polling.ErrInvalid
		}
		cursor = &saved
	}
	if (committed == 0) != (cursor == nil) {
		return polling.Lease{}, polling.ErrInvalid
	}
	if err := polling.ValidateCursor(cursor, scope); err != nil {
		return polling.Lease{}, err
	}
	var prefs polling.Preferences
	if json.Unmarshal(prefsJSON, &prefs) != nil {
		return polling.Lease{}, polling.ErrInvalid
	}
	prefs, err = polling.NormalizePreferences(scope.Kind, prefs)
	if err != nil {
		return polling.Lease{}, err
	}
	return polling.Lease{
		Sequence: uint64(allocated), Revision: revisionToken(scope, revision, allocated),
		Cursor: cursor, Preferences: prefs,
	}, nil
}

// Commit is an optimistic compare-and-swap of the cursor and an atomic outbox
// insert. A conflict, duplicate key, or other database failure rolls back both.
func (s *Store) Commit(ctx context.Context, scope polling.Scope, token string, change polling.Transition) error {
	return s.commit(ctx, scope, token, change, "")
}
func (s *Store) commit(ctx context.Context, scope polling.Scope, token string, change polling.Transition, claimID string) error {
	scope, err := polling.NormalizeScope(scope)
	if err != nil {
		return err
	}
	if err := polling.ValidateTransition(scope, change); err != nil {
		return err
	}
	revision, err := parseToken(scope, token, change.Next.Sequence)
	if err != nil {
		return err
	}
	cursorJSON, _ := json.Marshal(change.Next) // fixed fields and JSON-safe types
	seq := int64(change.Next.Sequence)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return dbError(ctx)
	}
	defer tx.Rollback()
	query := `UPDATE relay_poll_state
		SET cursor = $4::jsonb, committed_sequence = $5, revision = revision + 1
		WHERE account_id = $1 AND subreddit = $2 AND source_kind = $3
		  AND revision = $6 AND committed_sequence < $5 AND allocated_sequence >= $5
		  AND ($7 = 0 OR preferences ->> 'enabled' = 'true')`
	args := []any{scope.AccountID, scope.Subreddit, scope.Kind, string(cursorJSON), seq, revision, len(change.Notifications)}
	if claimID != "" {
		query += ` AND claim_id=$8 AND claim_until>clock_timestamp() AND NOT suspended`
		args = append(args, claimID)
	}
	res, err := tx.ExecContext(ctx, query, args...)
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
	if len(change.Notifications) > 0 {
		// A large moderation queue must not require one network round trip per
		// notification. The validated, bounded batch carries only key and ID.
		type outboxRow struct {
			Key    string `json:"notification_key"`
			ItemID string `json:"item_id"`
		}
		records := make([]outboxRow, len(change.Notifications))
		for i, notification := range change.Notifications {
			records[i] = outboxRow{Key: notification.Key, ItemID: notification.ItemID}
		}
		payload, _ := json.Marshal(records)
		res, err = tx.ExecContext(ctx, `
			INSERT INTO relay_notification_outbox
				(account_id, subreddit, source_kind, notification_key, item_id, poll_sequence)
			SELECT $1,$2,$3,entry.notification_key,entry.item_id,$5::bigint
			FROM jsonb_to_recordset($4::jsonb) AS entry(notification_key text,item_id text)`,
			scope.AccountID, scope.Subreddit, scope.Kind, string(payload), seq)
		if err != nil {
			return dbError(ctx)
		}
		count, err = res.RowsAffected()
		if err != nil || count != int64(len(records)) {
			return dbError(ctx)
		}
	}
	if tx.Commit() != nil {
		return dbError(ctx)
	}
	return nil
}

// SetPreferences updates the authorized scope only. Changing preferences
// invalidates in-flight polls and cancels all of this scope's undelivered
// notifications. Re-saving equivalent normalized preferences is a no-op.
func (s *Store) SetPreferences(ctx context.Context, scope polling.Scope, prefs polling.Preferences) error {
	scope, err := polling.NormalizeScope(scope)
	if err != nil {
		return err
	}
	encoded, err := encodePrefs(scope, prefs)
	if err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return dbError(ctx)
	}
	defer tx.Rollback()
	var current string
	err = tx.QueryRowContext(ctx, `
		SELECT preferences::text FROM relay_poll_state
		WHERE account_id = $1 AND subreddit = $2 AND source_kind = $3 FOR UPDATE`,
		scope.AccountID, scope.Subreddit, scope.Kind).Scan(&current)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrNotEnrolled
	}
	if err != nil {
		return dbError(ctx)
	}
	// Compare normalized values, not PostgreSQL's JSON whitespace/key order.
	var old polling.Preferences
	var currentEncoded string
	oldErr := json.Unmarshal([]byte(current), &old)
	if oldErr == nil {
		currentEncoded, oldErr = encodePrefs(scope, old)
	}
	if oldErr != nil {
		// An explicit opt-out must remain effective even when previously
		// stored preference data is corrupt. Enabling from that state needs
		// review; disabling writes a valid disabled state and cancels pending
		// events in the same transaction.
		if prefs.Enabled {
			return polling.ErrInvalid
		}
		currentEncoded = ""
	}
	if encoded != currentEncoded {
		if _, err = tx.ExecContext(ctx, `
			UPDATE relay_poll_state SET preferences = $4::jsonb, revision = revision + 1
			WHERE account_id = $1 AND subreddit = $2 AND source_kind = $3`,
			scope.AccountID, scope.Subreddit, scope.Kind, encoded); err != nil {
			return dbError(ctx)
		}
		if _, err = tx.ExecContext(ctx, `
			UPDATE relay_notification_outbox SET canceled_at = now()
			WHERE account_id = $1 AND subreddit = $2 AND source_kind = $3
			  AND delivered_at IS NULL AND canceled_at IS NULL`,
			scope.AccountID, scope.Subreddit, scope.Kind); err != nil {
			return dbError(ctx)
		}
	}
	if tx.Commit() != nil {
		return dbError(ctx)
	}
	return nil
}
