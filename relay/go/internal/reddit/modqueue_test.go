package reddit

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/ssk42/redditModeratorToolset/relay/go/internal/polling"
	"github.com/ssk42/redditModeratorToolset/relay/go/internal/ratelimit"
)

type fixtureBudget struct{}

func (fixtureBudget) Reserve(context.Context, string) error                     { return nil }
func (fixtureBudget) Observe(context.Context, string, ratelimit.Feedback) error { return nil }

type tokenFunc func(context.Context, string) (string, error)

func (f tokenFunc) AccessToken(ctx context.Context, account string) (string, error) {
	return f(ctx, account)
}

var scope = polling.Scope{AccountID: "acct-1", Subreddit: "r/Example", Kind: polling.Queue}

func safeToken(t *testing.T) tokenFunc {
	t.Helper()
	return func(_ context.Context, account string) (string, error) {
		if account != "acct-1" {
			t.Errorf("unexpected account: %s", account)
			return "", errors.New("wrong account")
		}
		return "synthetic-token", nil
	}
}

func newTestFetcher(t *testing.T, handler http.HandlerFunc) (*QueueFetcher, *httptest.Server) {
	t.Helper()
	server := httptest.NewTLSServer(handler)
	t.Cleanup(server.Close)
	fetcher, err := newQueueFetcher(server.URL, server.Client().Transport, safeToken(t), "test-modtoolset/0.1", fixtureBudget{})
	if err != nil {
		t.Fatal(err)
	}
	return fetcher, server
}

func checkRequest(t *testing.T, r *http.Request) {
	t.Helper()
	if r.Method != http.MethodGet || r.URL.Path != "/r/example/about/modqueue" ||
		r.URL.Query().Get("limit") != "100" || r.URL.Query().Get("raw_json") != "1" ||
		r.Header.Get("Authorization") != "Bearer synthetic-token" ||
		r.Header.Get("User-Agent") != "test-modtoolset/0.1" || r.Header.Get("Accept") != "application/json" ||
		r.Header.Get("Cookie") != "" {
		t.Errorf("unexpected queue request: method=%s path=%s query=%v", r.Method, r.URL.Path, r.URL.Query())
	}
}

func child(id string, reasons ...string) map[string]any {
	reports := make([][]any, 0, len(reasons))
	for _, reason := range reasons {
		reports = append(reports, []any{reason, 1})
	}
	return map[string]any{"kind": id[:2], "data": map[string]any{
		"name": id, "subreddit": "Example", "user_reports": reports,
		"mod_reports": [][]any{}, "title": "NEVER_PERSIST_TITLE",
		"body": "NEVER_PERSIST_BODY", "author": "NEVER_PERSIST_AUTHOR",
	}}
}
func writePage(w http.ResponseWriter, after any, children ...map[string]any) {
	if children == nil {
		children = []map[string]any{}
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{"kind": "Listing", "data": map[string]any{
		"after": after, "children": children,
	}})
}

func TestQueueFetcherTraversesPagesAndRetainsOnlyMetadata(t *testing.T) {
	var calls atomic.Int32
	fetcher, _ := newTestFetcher(t, func(w http.ResponseWriter, r *http.Request) {
		checkRequest(t, r)
		calls.Add(1)
		switch r.URL.Query().Get("after") {
		case "":
			w.Header().Set("Set-Cookie", "not-for-next-page=private")
			c := child("t3_a", "Spam")
			c["data"].(map[string]any)["mod_reports"] = [][]any{{"Harassment", "PRIVATE_MODERATOR"}}
			writePage(w, "t3_a", c)
		case "t3_a":
			writePage(w, nil, child("t1_b"), child("t3_a", "Other"))
		default:
			t.Error("unexpected pagination cursor")
			http.Error(w, "bad cursor", http.StatusBadRequest)
		}
	})
	listing, err := fetcher.Fetch(context.Background(), scope)
	if err != nil {
		t.Fatal(err)
	}
	if !listing.Complete || listing.Scope.Subreddit != "example" || calls.Load() != 2 {
		t.Fatalf("unexpected complete result: %+v calls=%d", listing, calls.Load())
	}
	want := []polling.Item{
		{ID: "t3_a", ReportReasons: []string{"Spam", "Harassment"}},
		{ID: "t1_b"},
		{ID: "t3_a", ReportReasons: []string{"Other"}},
	}
	if !reflect.DeepEqual(listing.Items, want) {
		t.Fatalf("items: %+v want %+v", listing.Items, want)
	}
	body, _ := json.Marshal(listing)
	for _, marker := range []string{"NEVER_PERSIST", "PRIVATE_MODERATOR", "synthetic-token"} {
		if strings.Contains(string(body), marker) {
			t.Fatalf("private field in listing: %s", marker)
		}
	}
}

func TestEmptyCompleteQueue(t *testing.T) {
	f, _ := newTestFetcher(t, func(w http.ResponseWriter, _ *http.Request) { writePage(w, nil) })
	result, err := f.Fetch(context.Background(), scope)
	if err != nil || !result.Complete || len(result.Items) != 0 {
		t.Fatalf("valid empty listing rejected: %+v %v", result, err)
	}
}

func TestPageFailuresDiscardAllPartialItems(t *testing.T) {
	for _, tc := range []struct {
		name   string
		fail   func(http.ResponseWriter)
		want   error
		status int
	}{
		{"429", func(w http.ResponseWriter) { w.Header().Set("Retry-After", "17"); http.Error(w, "PRIVATE_BODY", 429) }, nil, 429},
		{"401", func(w http.ResponseWriter) { http.Error(w, "PRIVATE_BODY", 401) }, nil, 401},
		{"503", func(w http.ResponseWriter) { http.Error(w, "PRIVATE_BODY", 503) }, nil, 503},
		{"malformed JSON", func(w http.ResponseWriter) { fmt.Fprint(w, "{") }, ErrMalformed, 0},
		{"HTML", func(w http.ResponseWriter) { fmt.Fprint(w, "<html>access denied</html>") }, ErrMalformed, 0},
		{"repeated cursor", func(w http.ResponseWriter) { writePage(w, "t3_a", child("t3_b")) }, ErrMalformed, 0},
		{"empty page with cursor", func(w http.ResponseWriter) { writePage(w, "t3_b") }, ErrMalformed, 0},
		{"other subreddit", func(w http.ResponseWriter) {
			c := child("t3_b")
			c["data"].(map[string]any)["subreddit"] = "Other"
			writePage(w, nil, c)
		}, ErrMalformed, 0},
		{"limit exhausted", func(w http.ResponseWriter) {
			w.Header().Set("X-Ratelimit-Remaining", "0")
			writePage(w, "t3_b", child("t3_b"))
		}, ErrRateLimit, 0},
		{"oversized", func(w http.ResponseWriter) { fmt.Fprint(w, strings.Repeat("x", maxBody+1)) }, ErrMalformed, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			f, _ := newTestFetcher(t, func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.URL.Query().Get("after") == "" {
					writePage(w, "t3_a", child("t3_a"))
					return
				}
				tc.fail(w)
			})
			result, err := f.Fetch(context.Background(), scope)
			if err == nil || !reflect.DeepEqual(result, polling.Listing{}) || calls.Load() != 2 {
				t.Fatalf("partial result admitted: %+v %v calls=%d", result, err, calls.Load())
			}
			if tc.want != nil && !errors.Is(err, tc.want) {
				t.Fatalf("received %v, expected %v", err, tc.want)
			}
			if tc.status != 0 {
				var status *HTTPStatusError
				if !errors.As(err, &status) || status.StatusCode != tc.status {
					t.Fatalf("expected status %d: %v", tc.status, err)
				}
				if tc.status == 429 && status.RetryAfter != 17*time.Second {
					t.Fatalf("retry delay=%v", status.RetryAfter)
				}
			}
			if strings.Contains(err.Error(), "PRIVATE_BODY") || strings.Contains(err.Error(), "synthetic-token") {
				t.Fatal("private data leaked into error")
			}
		})
	}
}

func TestRedirectNotFollowed(t *testing.T) {
	var redirected atomic.Int32
	target := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { redirected.Add(1); writePage(w, nil) }))
	defer target.Close()
	f, _ := newTestFetcher(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL, http.StatusTemporaryRedirect)
	})
	_, err := f.Fetch(context.Background(), scope)
	var status *HTTPStatusError
	if !errors.As(err, &status) || status.StatusCode != 307 || redirected.Load() != 0 {
		t.Fatalf("redirect mishandled: %v calls=%d", err, redirected.Load())
	}
}

func TestRateLimitOnLastPageStillCompletes(t *testing.T) {
	f, _ := newTestFetcher(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Ratelimit-Remaining", "0.0")
		writePage(w, nil, child("t3_a"))
	})
	result, err := f.Fetch(context.Background(), scope)
	if err != nil || !result.Complete {
		t.Fatalf("last available page rejected: %+v %v", result, err)
	}
}

func TestPageBound(t *testing.T) {
	var calls atomic.Int32
	f, _ := newTestFetcher(t, func(w http.ResponseWriter, _ *http.Request) {
		id := fmt.Sprintf("t3_%03d", calls.Add(1))
		writePage(w, id, child(id))
	})
	result, err := f.Fetch(context.Background(), scope)
	if !errors.Is(err, ErrPageLimit) || calls.Load() != maxPages || !reflect.DeepEqual(result, polling.Listing{}) {
		t.Fatalf("page limit: %+v %v calls=%d", result, err, calls.Load())
	}
}

func TestMalformedQueuePageShapes(t *testing.T) {
	for _, raw := range []string{
		`{}`,
		`{"kind":"Listing","data":{"children":[]}}`,
		`{"kind":"Listing","data":{"after":null}}`,
		`{"kind":"Listing","data":{"children":null,"after":null}}`,
		`{"kind":"Listing","data":{"children":[],"after":""}}`,
		`{"kind":"Listing","data":{"children":[],"after":123}}`,
		`{"kind":"Listing","data":{"children":[],"after":"https://other.example/"}}`,
		`{"kind":"Listing","data":{"children":[{"kind":"t3","data":null}],"after":null}}`,
		`{"kind":"Listing","data":{"children":[{"kind":"t3","data":{"name":"t1_a","subreddit":"Example"}}],"after":null}}`,
		`{"kind":"Listing","data":{"children":[{"kind":"t3","data":{"name":"t3_a","subreddit":"example","user_reports":[[]]}}],"after":null}}`,
		`{"kind":"Listing","data":{"children":[{"kind":"t3","data":{"name":"t3_a","subreddit":"example","user_reports":[[1,2]]}}],"after":null}}`,
		`{"kind":"Listing","data":{"children":[{"kind":"t3","data":{"name":"t3_a","subreddit":"example","user_reports":[[" ",2]]}}],"after":null}}`,
		`{"kind":"Listing","data":{"children":[{"kind":"t3","data":{"name":"t3_bad-id","subreddit":"example"}}],"after":null}}`,
	} {
		items, after, err := decodeQueuePage([]byte(raw), "example")
		if !errors.Is(err, ErrMalformed) || items != nil || after != "" {
			t.Errorf("malformed fixture accepted: %s", raw)
		}
	}
	many := make([]map[string]any, pageSize+1)
	for i := range many {
		many[i] = child("t3_a")
	}
	b, _ := json.Marshal(map[string]any{"kind": "Listing", "data": map[string]any{"after": nil, "children": many}})
	if _, _, err := decodeQueuePage(b, "example"); !errors.Is(err, ErrMalformed) {
		t.Fatalf("oversized page accepted: %v", err)
	}
}

func TestInvalidTokenOrScopeNeverRequests(t *testing.T) {
	var calls, tokens atomic.Int32
	f, _ := newTestFetcher(t, func(w http.ResponseWriter, _ *http.Request) { calls.Add(1); writePage(w, nil) })
	f.tokens = tokenFunc(func(context.Context, string) (string, error) {
		tokens.Add(1)
		return "", errors.New("PRIVATE_PROVIDER_VALUE")
	})
	for _, bad := range []polling.Scope{
		{AccountID: "acct-1", Subreddit: "bad/path", Kind: polling.Queue},
		{AccountID: "acct-1", Subreddit: "example", Kind: polling.Modmail},
	} {
		if _, err := f.Fetch(context.Background(), bad); err == nil {
			t.Fatal("bad scope accepted")
		}
	}
	if tokens.Load() != 0 {
		t.Fatal("invalid source reached token provider")
	}
	if _, err := f.Fetch(context.Background(), scope); !errors.Is(err, ErrToken) || strings.Contains(err.Error(), "PRIVATE_PROVIDER_VALUE") {
		t.Fatalf("token error leaked: %v", err)
	}
	for _, token := range []string{"", "a b", "inject\r\nHeader: value", "é"} {
		f.tokens = tokenFunc(func(context.Context, string) (string, error) { return token, nil })
		if _, err := f.Fetch(context.Background(), scope); !errors.Is(err, ErrToken) {
			t.Fatalf("invalid token accepted: %v", err)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := f.Fetch(ctx, scope); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled source reached token provider: %v", err)
	}
	if calls.Load() != 0 {
		t.Fatalf("invalid source made %d HTTP requests", calls.Load())
	}
	if _, err := NewQueueFetcher(nil, "agent", fixtureBudget{}); err == nil {
		t.Fatal("nil provider accepted")
	}
	if _, err := NewQueueFetcher(safeToken(t), "\r\n", fixtureBudget{}); err == nil {
		t.Fatal("invalid user agent accepted")
	}
	if actual, err := NewQueueFetcher(safeToken(t), "modtoolset/0.1", fixtureBudget{}); err != nil || actual.origin != oauthOrigin {
		t.Fatal("wrong production origin")
	}
}

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type failingBody struct{}

func (failingBody) Read([]byte) (int, error) { return 0, errors.New("PRIVATE_READ_ERROR") }
func (failingBody) Close() error             { return nil }
func TestTransportFailuresAreSanitized(t *testing.T) {
	for _, tc := range []struct {
		name      string
		transport transportFunc
	}{
		{"request", func(*http.Request) (*http.Response, error) { return nil, errors.New("PRIVATE_TRANSPORT_ERROR") }},
		{"body", func(*http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: 200, Body: failingBody{}, Header: make(http.Header)}, nil
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, err := newQueueFetcher(oauthOrigin, tc.transport, safeToken(t), "agent", fixtureBudget{})
			if err != nil {
				t.Fatal(err)
			}
			_, err = f.Fetch(context.Background(), scope)
			if err == nil || strings.Contains(err.Error(), "PRIVATE_") {
				t.Fatalf("error not sanitized: %v", err)
			}
		})
	}
}

func TestRetryAfter(t *testing.T) {
	now := time.Date(2026, time.December, 26, 15, 0, 0, 0, time.UTC)
	for raw, want := range map[string]time.Duration{"": 0, "0": 0, "-4": 0, "abc": 0, "5": 5 * time.Second, now.Add(2 * time.Minute).Format(http.TimeFormat): 2 * time.Minute, now.Add(-time.Second).Format(http.TimeFormat): 0} {
		if got := parseRetryAfter(raw, now); got != want {
			t.Errorf("%q: %s, want %s", raw, got, want)
		}
	}
}

func TestCancellationDuringRequest(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	f, _ := newTestFetcher(t, func(w http.ResponseWriter, r *http.Request) { cancel(); <-r.Context().Done() })
	defer cancel()
	if _, err := f.Fetch(ctx, scope); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled request not propagated: %v", err)
	}
}

var _ io.ReadCloser = failingBody{}

func TestInvalidSourceSubredditLookalike(t *testing.T) {
	c := child("t3_a")
	c["data"].(map[string]any)["subreddit"] = "K"
	page, _ := json.Marshal(map[string]any{"kind": "Listing", "data": map[string]any{"after": nil, "children": []map[string]any{c}}})
	if _, _, err := decodeQueuePage(page, "k"); !errors.Is(err, ErrMalformed) {
		t.Fatal("lookalike source passed as real subreddit")
	}
}

func TestReportBoundsFailClosedAcrossPages(t *testing.T) {
	reasons := make([]string, polling.MaxReasonsPerItem)
	for i := range reasons {
		reasons[i] = strings.Repeat("x", polling.MaxReasonBytes)
	}
	// Each page is comfortably below the individual body limit; cumulatively
	// the listing exceeds the metadata limit and must not be returned.
	var count atomic.Int32
	f, _ := newTestFetcher(t, func(w http.ResponseWriter, _ *http.Request) {
		p := count.Add(1)
		children := make([]map[string]any, 16)
		for i := range children {
			children[i] = child(fmt.Sprintf("t3_%d%02d", p, i), reasons...)
		}
		writePage(w, fmt.Sprintf("t3_%d", p), children...)
	})
	result, err := f.Fetch(context.Background(), scope)
	if !errors.Is(err, ErrPageLimit) || !reflect.DeepEqual(result, polling.Listing{}) || count.Load() != 5 {
		t.Fatalf("oversized listing metadata admitted: %v calls=%d", err, count.Load())
	}
	// One excessively long or excessively numerous reason also fails closed.
	for _, reasons := range [][]string{{strings.Repeat("x", polling.MaxReasonBytes+1)}, append(reasons, "extra")} {
		data, _ := json.Marshal(map[string]any{"kind": "Listing", "data": map[string]any{"after": nil, "children": []map[string]any{child("t3_a", reasons...)}}})
		if _, _, err := decodeQueuePage(data, "example"); !errors.Is(err, ErrMalformed) {
			t.Fatal("invalid reason admitted")
		}
	}
}

func FuzzQueuePageDecoder(f *testing.F) {
	f.Add([]byte(`{"kind":"Listing","data":{"after":null,"children":[]}}`))
	f.Add([]byte(`{"kind":"Listing","data":{"after":"t3_a","children":[{"kind":"t3","data":{"name":"t3_a","subreddit":"Example","user_reports":[["Spam",1]]}}]}}`))
	f.Add([]byte(`{"kind":"Listing","data":{"after":null,"children":[null]}}`))
	f.Fuzz(func(t *testing.T, raw []byte) {
		if len(raw) > maxBody {
			t.Skip()
		}
		items, after, err := decodeQueuePage(raw, "example")
		if err != nil {
			if items != nil || after != "" {
				t.Fatal("decoder returned partial data on error")
			}
			return
		}
		if len(items) > pageSize || after != "" && !fullname(after) {
			t.Fatal("invalid decoded pagination")
		}
		for _, item := range items {
			if !fullname(item.ID) {
				t.Fatal("invalid decoded ID")
			}
			if _, err := polling.ValidateReportReasons(item.ReportReasons); err != nil {
				t.Fatal("invalid decoded metadata")
			}
		}
	})
}

type budgetCapture struct {
	reservations           []string
	feedback               []ratelimit.Feedback
	reserveErr, observeErr error
}

func (b *budgetCapture) Reserve(_ context.Context, account string) error {
	b.reservations = append(b.reservations, account)
	return b.reserveErr
}
func (b *budgetCapture) Observe(_ context.Context, _ string, feedback ratelimit.Feedback) error {
	b.feedback = append(b.feedback, feedback)
	return b.observeErr
}

func TestBudgetAppliedToEveryRequestIncludingFinalAndErrorPages(t *testing.T) {
	var calls atomic.Int32
	f, _ := newTestFetcher(t, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.Header().Set("X-Ratelimit-Remaining", "5.5")
		w.Header().Set("X-Ratelimit-Reset", "23.5")
		if r.URL.Query().Get("after") == "" {
			writePage(w, "t3_a", child("t3_a"))
			return
		}
		writePage(w, nil, child("t3_b"))
	})
	b := &budgetCapture{}
	f.budget = b
	result, err := f.Fetch(context.Background(), scope)
	if err != nil || !result.Complete || len(b.reservations) != 2 || len(b.feedback) != 2 {
		t.Fatalf("budget not applied: %+v %v %+v", result, err, b)
	}
	for i, r := range b.reservations {
		if r != "acct-1" || b.feedback[i].Remaining == nil || *b.feedback[i].Remaining != 5.5 || b.feedback[i].ResetAfter != 23500*time.Millisecond {
			t.Fatalf("bad feedback %+v", b.feedback[i])
		}
	}
	b.reserveErr = &ratelimit.LimitedError{RetryAfter: time.Minute}
	if _, err := f.Fetch(context.Background(), scope); !errors.Is(err, ratelimit.ErrLimited) || calls.Load() != 2 {
		t.Fatalf("denied budget still requested: %v calls=%d", err, calls.Load())
	}
	b.reserveErr = nil
	b.observeErr = errors.New("synthetic observation store unavailable")
	if result, err := f.Fetch(context.Background(), scope); err == nil || result.Complete || calls.Load() != 3 {
		t.Fatalf("failed quota observation allowed completion: %+v %v calls=%d", result, err, calls.Load())
	}
}

func TestRealGateStopsPaginationAndCarriesCooldownAcrossScopes(t *testing.T) {
	var calls atomic.Int32
	f, _ := newTestFetcher(t, func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.Header().Set("X-Ratelimit-Remaining", "0.5")
		w.Header().Set("X-Ratelimit-Reset", "60")
		writePage(w, "t3_a", child("t3_a"))
	})
	gate, err := ratelimit.New(ratelimit.Config{Global: ratelimit.Policy{Burst: 10, Refill: time.Second}, PerAccount: ratelimit.Policy{Burst: 10, Refill: time.Second}, MaxAccounts: 10, UnknownCooldown: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	f.budget = gate
	result, err := f.Fetch(context.Background(), scope)
	var limited *ratelimit.LimitedError
	if !errors.As(err, &limited) || limited.RetryDelay() != time.Minute || result.Complete || calls.Load() != 1 {
		t.Fatalf("rate limit pagination: %+v %v", result, err)
	}
	other := scope
	other.Subreddit = "other"
	if _, err := f.Fetch(context.Background(), other); !errors.Is(err, ErrRateLimit) || calls.Load() != 1 {
		t.Fatalf("global cooldown not applied across scopes: %v", err)
	}
	// Last page data is complete even when it consumes the last token, whereas
	// a later poll must respect the shared cooldown.
	last, _ := newTestFetcher(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Ratelimit-Remaining", "0")
		writePage(w, nil)
	})
	fresh, err := ratelimit.New(ratelimit.Config{Global: ratelimit.Policy{Burst: 2, Refill: time.Second}, PerAccount: ratelimit.Policy{Burst: 2, Refill: time.Second}, MaxAccounts: 2, UnknownCooldown: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	last.budget = fresh
	if result, err := last.Fetch(context.Background(), scope); err != nil || !result.Complete {
		t.Fatalf("last page: %+v %v", result, err)
	}
	if _, err := last.Fetch(context.Background(), scope); !errors.Is(err, ErrRateLimit) {
		t.Fatalf("last page feedback lost: %v", err)
	}
}

func TestStatusAndHeaderCooldownParsing(t *testing.T) {
	h := http.Header{"X-Ratelimit-Remaining": []string{"NaN"}, "X-Ratelimit-Reset": []string{"Inf"}, "Retry-After": []string{"10"}}
	feedback := feedbackFromHeaders(429, h, time.Now())
	if feedback.Remaining != nil || feedback.ResetAfter != 0 || retryDelay(feedback) != 10*time.Second {
		t.Fatalf("invalid quota headers: %+v", feedback)
	}
	if e := (&HTTPStatusError{StatusCode: 429, RetryAfter: time.Second}); !errors.Is(e, ErrRateLimit) || e.RetryDelay() != time.Second {
		t.Fatal("429 lost retry classification")
	}
	if errors.Is(&HTTPStatusError{StatusCode: 401}, ErrRateLimit) {
		t.Fatal("401 treated as quota")
	}
	if _, err := NewQueueFetcher(safeToken(t), "agent", nil); err == nil {
		t.Fatal("unbudgeted fetcher admitted")
	}
}

func TestBudgetErrorsSanitizedAndCancellationRecordsQuota(t *testing.T) {
	for _, tc := range []struct{ in, want error }{
		{errors.New("PRIVATE_BUDGET_DRIVER_DETAIL"), ErrBudget},
		{fmt.Errorf("private context: %w", context.Canceled), context.Canceled},
		{fmt.Errorf("private context: %w", context.DeadlineExceeded), context.DeadlineExceeded},
		{fmt.Errorf("private context: %w", ratelimit.ErrCapacity), ratelimit.ErrCapacity},
		{fmt.Errorf("private context: %w", ratelimit.ErrConfig), ratelimit.ErrConfig},
		{ratelimit.ErrLimited, ErrRateLimit},
		{&ratelimit.LimitedError{RetryAfter: time.Minute}, ErrRateLimit},
	} {
		got := safeBudgetError(tc.in)
		if !errors.Is(got, tc.want) || strings.Contains(got.Error(), "private") || strings.Contains(got.Error(), "PRIVATE") {
			t.Fatalf("unsafe classification: %v", got)
		}
	}
	ctx, cancel := context.WithCancel(context.Background())
	b := &budgetCapture{}
	f, err := newQueueFetcher(oauthOrigin, transportFunc(func(*http.Request) (*http.Response, error) {
		cancel()
		return &http.Response{StatusCode: 429, Header: http.Header{"Retry-After": []string{"60"}}, Body: io.NopCloser(strings.NewReader("PRIVATE_BODY"))}, nil
	}), safeToken(t), "agent", b)
	if err != nil {
		t.Fatal(err)
	}
	result, err := f.Fetch(ctx, scope)
	if !errors.Is(err, context.Canceled) || result.Complete || len(b.feedback) != 1 || b.feedback[0].StatusCode != 429 || b.feedback[0].RetryAfter != time.Minute {
		t.Fatalf("canceled response lost quota: %+v %v feedback=%+v", result, err, b.feedback)
	}
}
