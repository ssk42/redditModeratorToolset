package polling

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"reflect"
	"sort"
	"strings"
	"testing"
)

var testScope = Scope{AccountID: "user-1", Subreddit: "r/Example", Kind: Queue}
var enabled = Preferences{Enabled: true}

func snapshot(scope Scope, seq uint64, ids ...string) Snapshot {
	items := make([]Item, len(ids))
	for i, id := range ids {
		items[i] = Item{ID: id}
	}
	return Snapshot{Scope: scope, Sequence: seq, Complete: true, Items: items}
}

func mustPlan(t *testing.T, cursor *Cursor, observation Snapshot, prefs Preferences) Transition {
	t.Helper()
	result, err := Plan(cursor, observation, prefs)
	if err != nil {
		t.Fatal(err)
	}
	return result
}

func notificationIDs(t Transition) []string {
	ids := make([]string, 0, len(t.Notifications))
	for _, n := range t.Notifications {
		ids = append(ids, n.ItemID)
	}
	return ids
}

func assertIDs(t *testing.T, got, want []string) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("IDs: got %v, want %v", got, want)
	}
}

func TestPollLifecycle(t *testing.T) {
	baseline := mustPlan(t, nil, snapshot(testScope, 1, "old", "existing", "existing"), enabled)
	assertIDs(t, baseline.Next.IDs, []string{"existing", "old"})
	assertIDs(t, notificationIDs(baseline), []string{})
	if baseline.Next.Version != CursorVersion || baseline.Next.Sequence != 1 || baseline.Next.Scope.Subreddit != "example" {
		t.Fatalf("incorrect baseline: %+v", baseline.Next)
	}
	second := mustPlan(t, &baseline.Next, snapshot(testScope, 2, "old", "new", "second"), enabled)
	assertIDs(t, notificationIDs(second), []string{"new", "second"})
	for _, n := range second.Notifications {
		if n.Kind != Queue || n.Subreddit != "example" || len(n.Key) != 64 {
			t.Fatalf("unexpected notification: %+v", n)
		}
	}
	retry := mustPlan(t, &baseline.Next, snapshot(testScope, 2, "second", "old", "new", "second"), enabled)
	if !reflect.DeepEqual(second, retry) {
		t.Fatal("retry/reordering changed transition")
	}
	repeat := mustPlan(t, &second.Next, snapshot(testScope, 3, "second", "new", "old"), enabled)
	assertIDs(t, notificationIDs(repeat), []string{})
	empty := mustPlan(t, &repeat.Next, snapshot(testScope, 4), enabled)
	assertIDs(t, empty.Next.IDs, []string{})
	assertIDs(t, notificationIDs(empty), []string{})
	returned := mustPlan(t, &empty.Next, snapshot(testScope, 5, "new"), enabled)
	assertIDs(t, notificationIDs(returned), []string{"new"})
	if returned.Notifications[0].Key == second.Notifications[0].Key {
		t.Fatal("reappearance was assigned its old deduplication key")
	}
}

func TestFiltersAndOptIn(t *testing.T) {
	baseline := mustPlan(t, nil, snapshot(testScope, 1, "old"), Preferences{})
	disabled := mustPlan(t, &baseline.Next, snapshot(testScope, 2, "old", "newly_seen"), Preferences{})
	assertIDs(t, notificationIDs(disabled), []string{})
	filtered := Snapshot{Scope: testScope, Sequence: 3, Complete: true, Items: []Item{
		{ID: "old", ReportReasons: []string{"spam"}},
		{ID: "newly_seen", ReportReasons: []string{"spam"}},
		{ID: "a", ReportReasons: []string{"unknown"}},
		{ID: "a", ReportReasons: []string{" SPAM "}},
		{ID: "b", ReportReasons: []string{"harassment"}},
		{ID: "c"},
		{ID: "d", ReportReasons: []string{"other"}},
	}}
	result := mustPlan(t, &disabled.Next, filtered, Preferences{Enabled: true, ReportReasons: []string{" Spam ", "HARASSMENT", "spam"}})
	assertIDs(t, notificationIDs(result), []string{"a", "b"})
	assertIDs(t, result.Next.IDs, []string{"a", "b", "c", "d", "newly_seen", "old"})
	broaden := mustPlan(t, &result.Next, snapshot(testScope, 4, "a", "b", "c", "d", "newly_seen", "old", "e"), enabled)
	assertIDs(t, notificationIDs(broaden), []string{"e"})
	// The planner must not log or persist report text, even for matched items.
	serialized, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	for _, marker := range []string{"SPAM", "spam", "unknown", "harassment", "other", "ReportReasons"} {
		if strings.Contains(string(serialized), marker) {
			t.Fatalf("filter metadata leaked: %s", marker)
		}
	}
}

func TestModmailAndIsolation(t *testing.T) {
	scope := testScope
	scope.Kind = Modmail
	base := mustPlan(t, nil, snapshot(scope, 1), enabled)
	change := mustPlan(t, &base.Next, snapshot(scope, 2, "conversation1"), enabled)
	if len(change.Notifications) != 1 || change.Notifications[0].Kind != Modmail {
		t.Fatalf("unexpected modmail transition: %+v", change)
	}
	queueBase := mustPlan(t, nil, snapshot(testScope, 1), enabled)
	queueChange := mustPlan(t, &queueBase.Next, snapshot(testScope, 2, "conversation1"), enabled)
	if queueChange.Notifications[0].Key == change.Notifications[0].Key {
		t.Fatal("source kind was not represented in idempotency key")
	}
	for _, other := range []Scope{
		{AccountID: "other-user", Subreddit: "example", Kind: Queue},
		{AccountID: "user-1", Subreddit: "other", Kind: Queue},
		scope,
	} {
		if result, err := Plan(&queueBase.Next, snapshot(other, 2, "conversation1"), enabled); !errors.Is(err, ErrScope) || !reflect.DeepEqual(result, Transition{}) {
			t.Fatalf("mismatched scope admitted: %+v %v", result, err)
		}
		otherBase := mustPlan(t, nil, snapshot(other, 1), enabled)
		otherChange := mustPlan(t, &otherBase.Next, snapshot(other, 2, "conversation1"), enabled)
		if otherChange.Notifications[0].Key == queueChange.Notifications[0].Key {
			t.Fatalf("different scope shared notification key: %+v", other)
		}
	}
	alias := testScope
	alias.Subreddit = "  EXAMPLE  "
	result := mustPlan(t, &queueBase.Next, snapshot(alias, 2, "conversation1"), enabled)
	if !reflect.DeepEqual(result, queueChange) {
		t.Fatal("case-equivalent subreddit changed result")
	}
}

func TestRejectMalformedAndIncompletePolls(t *testing.T) {
	base := mustPlan(t, nil, snapshot(testScope, 10, "prior"), enabled)
	good := snapshot(testScope, 11, "later")
	cases := []struct {
		name   string
		mutate func(*Cursor, *Snapshot, *Preferences)
		want   error
	}{
		{"partial", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Complete = false }, ErrIncomplete},
		{"same sequence", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Sequence = 10 }, ErrStale},
		{"older sequence", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Sequence = 9 }, ErrStale},
		{"zero sequence", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Sequence = 0 }, ErrInvalid},
		{"overflow", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Items = make([]Item, MaxItems+1) }, ErrInvalid},
		{"empty item", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Items[0].ID = "" }, ErrInvalid},
		{"content in ID", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Items[0].ID = "long message with spaces" }, ErrInvalid},
		{"oversized ID", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Items[0].ID = strings.Repeat("x", 129) }, ErrInvalid},
		{"wrong account", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Scope.AccountID = "other" }, ErrScope},
		{"bad account", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Scope.AccountID = "not valid" }, ErrInvalid},
		{"bad sub", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Scope.Subreddit = "r/other/sub" }, ErrInvalid},
		{"unknown kind", func(_ *Cursor, s *Snapshot, _ *Preferences) { s.Scope.Kind = "digest" }, ErrInvalid},
		{"future cursor version", func(c *Cursor, _ *Snapshot, _ *Preferences) { c.Version++ }, ErrInvalid},
		{"zero cursor sequence", func(c *Cursor, _ *Snapshot, _ *Preferences) { c.Sequence = 0 }, ErrInvalid},
		{"oversized cursor", func(c *Cursor, _ *Snapshot, _ *Preferences) { c.IDs = make([]string, MaxItems+1) }, ErrInvalid},
		{"bad cursor scope", func(c *Cursor, _ *Snapshot, _ *Preferences) { c.Scope.Subreddit = "?" }, ErrInvalid},
		{"duplicate saved ID", func(c *Cursor, _ *Snapshot, _ *Preferences) { c.IDs = []string{"prior", "prior"} }, ErrInvalid},
		{"unsorted saved ID", func(c *Cursor, _ *Snapshot, _ *Preferences) { c.IDs = []string{"z", "a"} }, ErrInvalid},
		{"invalid saved ID", func(c *Cursor, _ *Snapshot, _ *Preferences) { c.IDs = []string{""} }, ErrInvalid},
		{"blank filter", func(_ *Cursor, _ *Snapshot, p *Preferences) { p.ReportReasons = []string{" "} }, ErrInvalid},
		{"queue filters on modmail", func(c *Cursor, s *Snapshot, p *Preferences) {
			c.Scope.Kind, s.Scope.Kind, p.ReportReasons = Modmail, Modmail, []string{"spam"}
		}, ErrInvalid},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cursor := base.Next
			s := good
			s.Items = append([]Item(nil), good.Items...)
			prefs := enabled
			tc.mutate(&cursor, &s, &prefs)
			result, err := Plan(&cursor, s, prefs)
			if !errors.Is(err, tc.want) || !reflect.DeepEqual(result, Transition{}) {
				t.Fatalf("unexpected transition: %+v error=%v; want %v", result, err, tc.want)
			}
		})
	}
	// A rejected poll neither changes the existing cursor nor loses the later
	// alert when a subsequent complete poll succeeds.
	result := mustPlan(t, &base.Next, good, enabled)
	assertIDs(t, notificationIDs(result), []string{"later"})
	assertIDs(t, base.Next.IDs, []string{"prior"})
}

func TestPersistAndRestoreCursorWithoutMutatingInputs(t *testing.T) {
	initial := mustPlan(t, nil, snapshot(testScope, 1, "z", "a"), enabled)
	encoded, err := json.Marshal(initial.Next)
	if err != nil {
		t.Fatal(err)
	}
	var restored Cursor
	if err := json.Unmarshal(encoded, &restored); err != nil {
		t.Fatal(err)
	}
	observation := snapshot(testScope, 2, "z", "c", "a", "b")
	result := mustPlan(t, &restored, observation, enabled)
	assertIDs(t, notificationIDs(result), []string{"b", "c"})
	assertIDs(t, restored.IDs, []string{"a", "z"})
	if observation.Items[0].ID != "z" || observation.Items[1].ID != "c" {
		t.Fatal("planner reordered caller-owned observation")
	}
	result.Next.IDs[0] = "changed"
	assertIDs(t, restored.IDs, []string{"a", "z"})
}

func TestMaxSizeSnapshot(t *testing.T) {
	items := make([]string, MaxItems)
	for i := range items {
		items[i] = fmt.Sprintf("t3_%05d", i)
	}
	baseline := mustPlan(t, nil, snapshot(testScope, 1, items...), enabled)
	if len(baseline.Next.IDs) != MaxItems {
		t.Fatal("valid full snapshot was truncated")
	}
	items[0] = "t3_new"
	result := mustPlan(t, &baseline.Next, snapshot(testScope, 2, items...), enabled)
	assertIDs(t, notificationIDs(result), []string{"t3_new"})
	if len(result.Next.IDs) != MaxItems {
		t.Fatal("successor lost snapshot IDs")
	}
}

func FuzzOrderAndRetry(f *testing.F) {
	f.Add("a,b", "b,c,d")
	f.Add("", "t3_abc,t1_123,t1_123")
	f.Add("old,old", "old")
	f.Fuzz(func(t *testing.T, old, current string) {
		if len(old)+len(current) > 4096 {
			t.Skip()
		}
		valid := func(raw string) []string {
			var ids []string
			for _, id := range strings.Split(raw, ",") {
				if identifier(id, 128, true) {
					ids = append(ids, id)
				}
			}
			return ids
		}
		base := mustPlan(t, nil, snapshot(testScope, 1, valid(old)...), enabled)
		ids := valid(current)
		first := mustPlan(t, &base.Next, snapshot(testScope, 2, ids...), enabled)
		for i, j := 0, len(ids)-1; i < j; i, j = i+1, j-1 {
			ids[i], ids[j] = ids[j], ids[i]
		}
		retry := mustPlan(t, &base.Next, snapshot(testScope, 2, ids...), enabled)
		if !reflect.DeepEqual(first, retry) {
			t.Fatal("permuted snapshot produced different plan")
		}
		repeat := mustPlan(t, &first.Next, snapshot(testScope, 3, ids...), enabled)
		if len(repeat.Notifications) != 0 {
			t.Fatal("same snapshot produced another notification")
		}
	})
}

func TestCanonicalPreferencesAndTransitionValidation(t *testing.T) {
	if _, err := NormalizePreferences("bad", enabled); !errors.Is(err, ErrInvalid) {
		t.Fatalf("accepted invalid preference source: %v", err)
	}
	prefs, err := NormalizePreferences(Queue, Preferences{Enabled: true, ReportReasons: []string{"B", " a ", "b", "A"}})
	if err != nil || !reflect.DeepEqual(prefs.ReportReasons, []string{"a", "b"}) {
		t.Fatalf("preference normalization: %+v %v", prefs, err)
	}
	base := mustPlan(t, nil, snapshot(testScope, 1), enabled)
	change := mustPlan(t, &base.Next, snapshot(testScope, 2, "a", "b"), enabled)
	if err := ValidateTransition(testScope, change); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name   string
		mutate func(*Transition)
		want   error
	}{
		{"scope", func(c *Transition) { c.Next.Scope.AccountID = "different" }, ErrScope},
		{"cursor version", func(c *Transition) { c.Next.Version++ }, ErrInvalid},
		{"missing IDs", func(c *Transition) { c.Next.IDs = nil }, ErrInvalid},
		{"kind", func(c *Transition) { c.Notifications[0].Kind = Modmail }, ErrInvalid},
		{"subreddit", func(c *Transition) { c.Notifications[0].Subreddit = "different" }, ErrInvalid},
		{"missing item", func(c *Transition) { c.Notifications[0].ItemID = "c" }, ErrInvalid},
		{"duplicate", func(c *Transition) { c.Notifications[1] = c.Notifications[0] }, ErrInvalid},
		{"wrong key", func(c *Transition) { c.Notifications[0].Key = "wrong" }, ErrInvalid},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bad := change
			bad.Notifications = append([]Notification(nil), change.Notifications...)
			tc.mutate(&bad)
			if err := ValidateTransition(testScope, bad); !errors.Is(err, tc.want) {
				t.Fatalf("invalid transition accepted: %v", err)
			}
		})
	}
	badScope := testScope
	badScope.AccountID = ""
	if err := ValidateTransition(badScope, change); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad scope accepted: %v", err)
	}
	if err := ValidateCursor(&change.Next, badScope); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad expected scope accepted: %v", err)
	}
}

func TestScopeRejectsUnicodeAliases(t *testing.T) {
	scope := testScope
	scope.Subreddit = "R/EXAMPLE"
	canonical, err := NormalizeScope(scope)
	if err != nil || canonical.Subreddit != "example" {
		t.Fatalf("ordinary subreddit spelling rejected: %+v %v", canonical, err)
	}
	scope.Subreddit = "K"
	if _, err := NormalizeScope(scope); !errors.Is(err, ErrInvalid) {
		t.Fatal("Unicode lookalike aliased an ASCII subreddit")
	}
}

func TestReportMetadataBounds(t *testing.T) {
	for _, reasons := range [][]string{
		{" "}, {"a", ""}, {strings.Repeat("a", MaxReasonBytes+1)},
		{string([]byte{0xff})}, {"reason\x00suffix"}, make([]string, MaxReasonsPerItem+1),
	} {
		if _, err := ValidateReportReasons(reasons); !errors.Is(err, ErrInvalid) {
			t.Fatal("invalid reason accepted")
		}
		if _, err := NormalizePreferences(Queue, Preferences{Enabled: true, ReportReasons: reasons}); !errors.Is(err, ErrInvalid) {
			t.Fatal("invalid filter accepted")
		}
	}
	reasons := make([]string, MaxReasonsPerItem)
	for i := range reasons {
		reasons[i] = strings.Repeat("r", MaxReasonBytes)
	}
	if size, err := ValidateReportReasons(reasons); err != nil || size != MaxReasonsPerItem*MaxReasonBytes {
		t.Fatalf("valid limit: %d %v", size, err)
	}
	items := make([]Item, MaxListingReasonBytes/(MaxReasonsPerItem*MaxReasonBytes))
	for i := range items {
		items[i] = Item{ID: fmt.Sprintf("t3_%d", i), ReportReasons: reasons}
	}
	obs := Snapshot{Scope: testScope, Sequence: 1, Complete: true, Items: items}
	if _, err := Plan(nil, obs, enabled); err != nil {
		t.Fatalf("valid listing bound rejected: %v", err)
	}
	obs.Items = append(obs.Items, Item{ID: "extra", ReportReasons: []string{"x"}})
	if _, err := Plan(nil, obs, enabled); !errors.Is(err, ErrInvalid) {
		t.Fatal("oversized transient metadata accepted")
	}
	obs.Items = []Item{{ID: "bad", ReportReasons: []string{" "}}}
	if _, err := Plan(nil, obs, enabled); !errors.Is(err, ErrInvalid) {
		t.Fatal("invalid item metadata accepted")
	}
	obs.Scope.Kind = Modmail
	obs.Items = []Item{{ID: "mail", ReportReasons: []string{"spam"}}}
	if _, err := Plan(nil, obs, enabled); !errors.Is(err, ErrInvalid) {
		t.Fatal("queue metadata admitted under modmail")
	}
}

func BenchmarkLargeSnapshot(b *testing.B) {
	ids := make([]string, MaxItems)
	for i := range ids {
		ids[i] = fmt.Sprintf("t3_%05d", i)
	}
	base, err := Plan(nil, snapshot(testScope, 1, ids...), enabled)
	if err != nil {
		b.Fatal(err)
	}
	ids[0] = "t3_new"
	observation := snapshot(testScope, 2, ids...)
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		result, err := Plan(&base.Next, observation, enabled)
		if err != nil || len(result.Notifications) != 1 {
			b.Fatal("incorrect large snapshot")
		}
	}
}

func TestNormalizedPreferenceCannotExpandPastStorageBound(t *testing.T) {
	raw := strings.Repeat("Ⱥ", MaxReasonBytes/2)
	if len(raw) != MaxReasonBytes || len(strings.ToLower(raw)) <= MaxReasonBytes {
		t.Fatal("invalid expansion fixture")
	}
	if _, err := NormalizePreferences(Queue, Preferences{Enabled: true, ReportReasons: []string{raw}}); !errors.Is(err, ErrInvalid) {
		t.Fatal("case normalization admitted a filter that cannot be read back")
	}
	valid := strings.Repeat("Ⱥ", MaxReasonBytes/4)
	normalized, err := NormalizePreferences(Queue, Preferences{Enabled: true, ReportReasons: []string{valid}})
	if err != nil {
		t.Fatal(err)
	}
	again, err := NormalizePreferences(Queue, normalized)
	if err != nil || !reflect.DeepEqual(again, normalized) {
		t.Fatalf("valid preference not idempotent: %v", err)
	}
}

// Compare the planner against a deliberately independent set model over
// thousands of persisted, interleaved account/source observations.
func TestModelBasedPollHistory(t *testing.T) {
	rng := rand.New(rand.NewSource(20261226))
	type state struct {
		cursor   *Cursor
		observed map[string]bool
		keys     map[string]bool
		sequence uint64
	}
	const scopes = 16
	states := make([]state, scopes)
	for i := range states {
		states[i].keys = make(map[string]bool)
	}
	for step := 0; step < 6400; step++ {
		index := rng.Intn(scopes)
		st := &states[index]
		kind := Queue
		if index%2 != 0 {
			kind = Modmail
		}
		scope := Scope{AccountID: fmt.Sprintf("acct-%d", index/4), Subreddit: fmt.Sprintf("sub%d", index%4), Kind: kind}
		st.sequence++
		prefs := Preferences{Enabled: rng.Intn(3) != 0}
		filter := kind == Queue && rng.Intn(2) == 0
		if filter {
			prefs.ReportReasons = []string{"spam"}
		}
		listing := Snapshot{Scope: scope, Sequence: st.sequence, Complete: rng.Intn(10) != 0}
		present := map[string]bool{}
		matching := map[string]bool{}
		for i := 0; i < rng.Intn(80); i++ {
			id := fmt.Sprintf("id%03d", rng.Intn(100))
			item := Item{ID: id}
			match := !filter
			if kind == Queue {
				if rng.Intn(3) == 0 {
					item.ReportReasons = []string{" SpAm "}
					match = true
				} else {
					item.ReportReasons = []string{"other"}
				}
			}
			listing.Items = append(listing.Items, item)
			present[id] = true
			if match {
				matching[id] = true
			}
		}
		result, err := Plan(st.cursor, listing, prefs)
		if !listing.Complete {
			if !errors.Is(err, ErrIncomplete) || !reflect.DeepEqual(result, Transition{}) {
				t.Fatalf("partial poll at %d committed: %v", step, err)
			}
			continue
		}
		if err != nil {
			t.Fatalf("step %d: %v", step, err)
		}
		expectedIDs := make([]string, 0, len(present))
		expectedNotifications := []string{}
		for id := range present {
			expectedIDs = append(expectedIDs, id)
			if st.observed != nil && prefs.Enabled && !st.observed[id] && matching[id] {
				expectedNotifications = append(expectedNotifications, id)
			}
		}
		sort.Strings(expectedIDs)
		sort.Strings(expectedNotifications)
		assertIDs(t, result.Next.IDs, expectedIDs)
		assertIDs(t, notificationIDs(result), expectedNotifications)
		for _, n := range result.Notifications {
			if st.keys[n.Key] {
				t.Fatalf("duplicate event key on step %d", step)
			}
			st.keys[n.Key] = true
		}
		// Compare an exact retry from the previous durable cursor.
		retry, err := Plan(st.cursor, listing, prefs)
		if err != nil || !reflect.DeepEqual(result, retry) {
			t.Fatalf("nondeterministic retry: %v", err)
		}
		serialized, err := json.Marshal(result.Next)
		if err != nil {
			t.Fatal(err)
		}
		var recovered Cursor
		if err := json.Unmarshal(serialized, &recovered); err != nil {
			t.Fatal(err)
		}
		st.cursor = &recovered
		st.observed = present
	}
}
