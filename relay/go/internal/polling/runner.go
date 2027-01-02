package polling

import (
	"context"
	"errors"
	"fmt"
)

var ErrConflict = errors.New("poll state changed before commit")

// Listing is returned by a read-only source adapter. It carries the source's
// actual scope; a caller must not relabel a broader or different listing.
type Listing struct {
	Scope    Scope
	Complete bool
	Items    []Item
}

type Fetcher interface {
	Fetch(ctx context.Context, scope Scope) (Listing, error)
}

// Lease combines a newly allocated source sequence with the currently
// committed cursor, preferences and an opaque optimistic-lock revision.
// The durable store must allocate sequences monotonically for each scope.
// Preference edits and cursor writes must invalidate the revision.
type Lease struct {
	Sequence    uint64
	Revision    string
	Cursor      *Cursor
	Preferences Preferences
}

// Store's Commit must atomically compare the revision with the current one,
// write the cursor, and enqueue each notification in a durable outbox. It must
// enforce per-scope uniqueness of notification keys. If the revision is no
// longer current, it must return ErrConflict without writing anything.
// A database transaction failure must likewise leave no partial transition.
// Begin may allocate a sequence even when its subsequent poll fails.
type Store interface {
	Begin(ctx context.Context, scope Scope) (Lease, error)
	Commit(ctx context.Context, scope Scope, revision string, change Transition) error
}

// RunOnce performs a single fetch/plan/commit cycle. It has no retry or push
// side effects; callers schedule retries with the API's rate limits and deliver
// only from the committed outbox. A successful return means a commit was
// acknowledged, not that a push has been sent.
func RunOnce(ctx context.Context, scope Scope, source Fetcher, store Store) (Transition, error) {
	var err error
	scope, err = NormalizeScope(scope)
	if err != nil {
		return Transition{}, err
	}
	if err := ctx.Err(); err != nil {
		return Transition{}, err
	}
	lease, err := store.Begin(ctx, scope)
	if err != nil {
		return Transition{}, fmt.Errorf("begin poll: %w", err)
	}
	if lease.Sequence == 0 || lease.Revision == "" {
		return Transition{}, fmt.Errorf("%w: poll lease", ErrInvalid)
	}
	if err := validateCursor(lease.Cursor, scope, lease.Sequence); err != nil {
		return Transition{}, err
	}
	if _, err := NormalizePreferences(scope.Kind, lease.Preferences); err != nil {
		return Transition{}, err
	}
	if err := ctx.Err(); err != nil {
		return Transition{}, err
	}
	listing, err := source.Fetch(ctx, scope)
	if err != nil {
		return Transition{}, fmt.Errorf("fetch poll: %w", err)
	}
	actualScope, err := NormalizeScope(listing.Scope)
	if err != nil {
		return Transition{}, err
	}
	if actualScope != scope {
		return Transition{}, ErrScope
	}
	change, err := Plan(lease.Cursor, Snapshot{
		Scope: actualScope, Sequence: lease.Sequence, Complete: listing.Complete, Items: listing.Items,
	}, lease.Preferences)
	if err != nil {
		return Transition{}, err
	}
	if err := ctx.Err(); err != nil {
		return Transition{}, err
	}
	if err := store.Commit(ctx, scope, lease.Revision, change); err != nil {
		return Transition{}, fmt.Errorf("commit poll: %w", err)
	}
	return change, nil
}
