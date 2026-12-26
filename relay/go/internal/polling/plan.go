// Package polling implements the relay's side-effect-free snapshot comparison.
// It neither calls Reddit nor sends pushes. A worker must persist each transition
// and its outbox entries atomically before delivering notifications.
package polling

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"unicode/utf8"
)

const (
	CursorVersion = 1
	// Reject, rather than truncate, a snapshot that cannot be stored reliably.
	MaxItems = 10000
	// Bound transient filter metadata, including across all pages of a listing.
	MaxReasonsPerItem     = 128
	MaxReasonBytes        = 1024
	MaxListingReasonBytes = 8 << 20
)

var (
	ErrIncomplete = errors.New("incomplete poll snapshot")
	ErrStale      = errors.New("stale poll snapshot")
	ErrInvalid    = errors.New("invalid poll data")
	ErrScope      = errors.New("poll scope mismatch")
)

type Kind string

const (
	Queue   Kind = "queue:new"
	Modmail Kind = "modmail:new"
)

// Scope identifies one authenticated account, subreddit, and source. The account
// identifier is a stable internal ID, not a Reddit credential or display name.
type Scope struct {
	AccountID string `json:"account_id"`
	Subreddit string `json:"subreddit"`
	Kind      Kind   `json:"kind"`
}

// Item contains only the source's stable ID and transient queue filter metadata.
// Modmail items identify conversations, not their message bodies.
type Item struct {
	ID            string
	ReportReasons []string
}

// Snapshot is one successfully fetched source listing. Complete must only be true
// when all pages of that listing were consumed. Sequence is a durable, increasing
// order allocated before fetching for this scope, not a wall-clock timestamp.
type Snapshot struct {
	Scope    Scope
	Sequence uint64
	Complete bool
	Items    []Item
}

// Preferences apply to this scope only. Missing/disabled preferences never
// create notifications. Queue reasons are an optional any-match filter.
type Preferences struct {
	Enabled       bool     `json:"enabled"`
	ReportReasons []string `json:"report_reasons,omitempty"`
}

// Cursor stores only stable IDs from the last full snapshot. It is scoped and
// versioned so corrupt, mismatched or unsupported state cannot silently reset.
type Cursor struct {
	Version  int      `json:"version"`
	Scope    Scope    `json:"scope"`
	Sequence uint64   `json:"sequence"`
	IDs      []string `json:"ids"`
}

// Notification contains the minimum metadata for the authenticated worker to
// enqueue a device notification. The ID and kind let the app fetch fresh data.
type Notification struct {
	Key       string `json:"key"`
	Kind      Kind   `json:"kind"`
	Subreddit string `json:"subreddit"`
	ItemID    string `json:"item_id"`
}

type Transition struct {
	Next          Cursor
	Notifications []Notification
}

func identifier(s string, limit int, dash bool) bool {
	if s == "" || len(s) > limit {
		return false
	}
	for _, c := range s {
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
			(c >= '0' && c <= '9') || c == '_' || (dash && c == '-') {
			continue
		}
		return false
	}
	return true
}

// NormalizeScope validates the account, subreddit and source and normalizes subreddit spelling.
func NormalizeScope(scope Scope) (Scope, error) {
	scope.Subreddit = strings.TrimSpace(scope.Subreddit)
	if strings.HasPrefix(scope.Subreddit, "r/") || strings.HasPrefix(scope.Subreddit, "R/") {
		scope.Subreddit = scope.Subreddit[2:]
	}
	if !identifier(scope.AccountID, 128, true) ||
		!identifier(scope.Subreddit, 64, false) ||
		(scope.Kind != Queue && scope.Kind != Modmail) {
		return Scope{}, fmt.Errorf("%w: scope", ErrInvalid)
	}
	// Validate ASCII before lowercasing: Unicode lookalikes must not alias a real subreddit.
	scope.Subreddit = strings.ToLower(scope.Subreddit)
	return scope, nil
}

func validateCursor(cursor *Cursor, scope Scope, sequence uint64) error {
	if err := ValidateCursor(cursor, scope); err != nil {
		return err
	}
	if cursor != nil && sequence <= cursor.Sequence {
		return ErrStale
	}
	return nil
}

// ValidateCursor checks that persisted state belongs to the exact normalized scope.
func ValidateCursor(cursor *Cursor, scope Scope) error {
	if cursor == nil {
		return nil
	}
	if cursor.Version != CursorVersion || cursor.Sequence == 0 || cursor.IDs == nil || len(cursor.IDs) > MaxItems {
		return fmt.Errorf("%w: cursor", ErrInvalid)
	}
	scope, err := NormalizeScope(scope)
	if err != nil {
		return err
	}
	priorScope, err := NormalizeScope(cursor.Scope)
	if err != nil {
		return err
	}
	if priorScope != scope {
		return ErrScope
	}
	// Persisted IDs are canonical, sorted and unique. Do not accidentally treat
	// malformed saved state as a fresh enrollment and suppress pending events.
	for i, id := range cursor.IDs {
		if !identifier(id, 128, true) || (i > 0 && cursor.IDs[i-1] >= id) {
			return fmt.Errorf("%w: cursor IDs", ErrInvalid)
		}
	}
	return nil
}

// ValidateReportReasons bounds transient queue metadata without truncating or
// silently altering filters. The total counts input bytes, not just uniques.
func ValidateReportReasons(reasons []string) (int, error) {
	if len(reasons) > MaxReasonsPerItem {
		return 0, fmt.Errorf("%w: report reason count", ErrInvalid)
	}
	total := 0
	for _, reason := range reasons {
		if len(reason) > MaxReasonBytes || !utf8.ValidString(reason) ||
			strings.TrimSpace(reason) == "" || strings.ContainsRune(reason, 0) {
			return 0, fmt.Errorf("%w: report reason", ErrInvalid)
		}
		total += len(reason)
	}
	return total, nil
}

func normalizedReasons(reasons []string) map[string]struct{} {
	set := make(map[string]struct{})
	for _, reason := range reasons {
		if reason = strings.ToLower(strings.TrimSpace(reason)); reason != "" {
			set[reason] = struct{}{}
		}
	}
	return set
}

// NormalizePreferences validates and canonicalizes the scope's matching rules.
// It does not broaden an invalid nonempty filter to all reports.
func NormalizePreferences(kind Kind, prefs Preferences) (Preferences, error) {
	if kind != Queue && kind != Modmail {
		return Preferences{}, fmt.Errorf("%w: preference source", ErrInvalid)
	}
	if _, err := ValidateReportReasons(prefs.ReportReasons); err != nil {
		return Preferences{}, err
	}
	wanted := normalizedReasons(prefs.ReportReasons)
	if kind == Modmail && len(wanted) != 0 {
		return Preferences{}, fmt.Errorf("%w: queue reason filter on modmail", ErrInvalid)
	}
	out := Preferences{Enabled: prefs.Enabled}
	for reason := range wanted {
		out.ReportReasons = append(out.ReportReasons, reason)
	}
	sort.Strings(out.ReportReasons)
	// Unicode lowercase can increase UTF-8 length. Reject a rule that would
	// satisfy the input bound but fail the same validation when read back.
	if _, err := ValidateReportReasons(out.ReportReasons); err != nil {
		return Preferences{}, err
	}
	return out, nil
}

func matches(item Item, wanted map[string]struct{}) bool {
	if len(wanted) == 0 {
		return true
	}
	for _, reason := range item.ReportReasons {
		if _, ok := wanted[strings.ToLower(strings.TrimSpace(reason))]; ok {
			return true
		}
	}
	return false
}

// notificationKey is deterministic across retries of the same transition and
// distinct if an item leaves a complete listing and later reappears. The internal
// account is included in the digest, not in the thin notification metadata.
func notificationKey(scope Scope, sequence uint64, id string) string {
	// These fields have fixed JSON types and are all validated above; encoding
	// cannot fail. A structured tuple avoids ambiguous delimiter concatenation.
	data, _ := json.Marshal(struct {
		Version  int
		Scope    Scope
		Sequence uint64
		ID       string
	}{CursorVersion, scope, sequence, id})
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// Plan compares a complete snapshot with a previously committed cursor.
// First poll is a silent baseline. An item is new only if absent from the
// preceding complete listing. Filtered items are still recorded, so enabling
// notifications later does not replay an old backlog. Duplicate IDs from pages
// are folded; any matching queue report reason qualifies the ID once.
//
// Inputs are not mutated, errors never yield a successor, and the order of
// output is deterministic. The caller must not commit a successful transition
// without durably enqueueing its notifications in the same transaction.
func Plan(previous *Cursor, snapshot Snapshot, prefs Preferences) (Transition, error) {
	if !snapshot.Complete {
		return Transition{}, ErrIncomplete
	}
	if snapshot.Sequence == 0 || len(snapshot.Items) > MaxItems {
		return Transition{}, fmt.Errorf("%w: snapshot sequence or size", ErrInvalid)
	}
	scope, err := NormalizeScope(snapshot.Scope)
	if err != nil {
		return Transition{}, err
	}
	if err := validateCursor(previous, scope, snapshot.Sequence); err != nil {
		return Transition{}, err
	}

	prefs, err = NormalizePreferences(scope.Kind, prefs)
	if err != nil {
		return Transition{}, err
	}
	wanted := normalizedReasons(prefs.ReportReasons)
	seen := make(map[string]bool, len(snapshot.Items))
	reasonBytes := 0
	for _, item := range snapshot.Items {
		if !identifier(item.ID, 128, true) {
			return Transition{}, fmt.Errorf("%w: item ID", ErrInvalid)
		}
		size, err := ValidateReportReasons(item.ReportReasons)
		reasonBytes += size
		if err != nil || reasonBytes > MaxListingReasonBytes || (scope.Kind == Modmail && size != 0) {
			return Transition{}, fmt.Errorf("%w: listing report reasons", ErrInvalid)
		}
		seen[item.ID] = seen[item.ID] || matches(item, wanted)
	}
	ids := make([]string, 0, len(seen))
	for id := range seen {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	result := Transition{
		Next: Cursor{
			Version: CursorVersion, Scope: scope, Sequence: snapshot.Sequence, IDs: ids,
		},
		Notifications: []Notification{},
	}
	if previous == nil || !prefs.Enabled {
		return result, nil
	}
	for _, id := range ids {
		index := sort.SearchStrings(previous.IDs, id)
		if !seen[id] || (index < len(previous.IDs) && previous.IDs[index] == id) {
			continue
		}
		result.Notifications = append(result.Notifications, Notification{
			Key:  notificationKey(scope, snapshot.Sequence, id),
			Kind: scope.Kind, Subreddit: scope.Subreddit, ItemID: id,
		})
	}
	return result, nil
}

// ValidateTransition verifies the structural invariants a durable store must
// enforce before writing a cursor and outbox entries. It cannot prove a
// transition was fetched from Reddit; only the trusted worker may call Commit.
func ValidateTransition(scope Scope, change Transition) error {
	scope, err := NormalizeScope(scope)
	if err != nil {
		return err
	}
	if change.Next.Scope != scope {
		return ErrScope
	}
	if err := ValidateCursor(&change.Next, scope); err != nil {
		return err
	}
	previousID := ""
	for _, n := range change.Notifications {
		index := sort.SearchStrings(change.Next.IDs, n.ItemID)
		if n.Kind != scope.Kind || n.Subreddit != scope.Subreddit ||
			index == len(change.Next.IDs) || change.Next.IDs[index] != n.ItemID ||
			n.ItemID <= previousID || n.Key != notificationKey(scope, change.Next.Sequence, n.ItemID) {
			return fmt.Errorf("%w: notification transition", ErrInvalid)
		}
		previousID = n.ItemID
	}
	return nil
}
