// Package reddit contains read-only data adapters for the relay. OAuth token
// provision, account authorization and durable rate scheduling are external.
package reddit

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/ssk42/redditModeratorToolset/relay/go/internal/polling"
	"github.com/ssk42/redditModeratorToolset/relay/go/internal/ratelimit"
)

const (
	oauthOrigin = "https://oauth.reddit.com"
	pageSize    = 100
	maxPages    = polling.MaxItems / pageSize
	maxBody     = 4 << 20 // 4 MiB of decoded JSON per page
)

var (
	ErrMalformed = errors.New("malformed Reddit queue listing")
	ErrPageLimit = errors.New("Reddit queue page limit exceeded")
	ErrRateLimit = ratelimit.ErrLimited
	ErrToken     = errors.New("Reddit access token unavailable")
	ErrSource    = errors.New("unsupported Reddit source")
	ErrBudget    = errors.New("Reddit request budget unavailable")
)

// TokenProvider returns an authorized access token for the specified internal
// account. Implementations must never substitute another account's token.
type TokenProvider interface {
	AccessToken(ctx context.Context, accountID string) (string, error)
}

// HTTPStatusError contains only status and retry information, never response
// bodies, URLs, tokens, or moderator content.
type HTTPStatusError struct {
	StatusCode int
	RetryAfter time.Duration
}

func (e *HTTPStatusError) Error() string {
	return fmt.Sprintf("Reddit queue returned HTTP %d", e.StatusCode)
}
func (e *HTTPStatusError) RetryDelay() time.Duration { return e.RetryAfter }

// Do not repeatedly poll a forbidden/unauthorized or missing source.
func (e *HTTPStatusError) SuspendPolling() bool {
	return e.StatusCode == http.StatusUnauthorized || e.StatusCode == http.StatusForbidden || e.StatusCode == http.StatusNotFound || e.StatusCode == http.StatusBadRequest
}
func (e *HTTPStatusError) Unwrap() error {
	if e.StatusCode == http.StatusTooManyRequests {
		return ErrRateLimit
	}
	return nil
}

// QueueFetcher reads all advertised pages of one authorized community's
// moderation queue. It is not a moderator-action client.
type QueueFetcher struct {
	origin    string
	client    *http.Client
	tokens    TokenProvider
	budget    ratelimit.Budget
	userAgent string
}

// NewQueueFetcher creates a read-only adapter for Reddit's OAuth origin.
// userAgent should identify the app and its responsible developer per Reddit's
// data API guidance. The adapter does not obtain or refresh credentials itself.
func NewQueueFetcher(tokens TokenProvider, userAgent string, budget ratelimit.Budget) (*QueueFetcher, error) {
	base, ok := http.DefaultTransport.(*http.Transport)
	if !ok {
		return nil, ErrMalformed
	}
	transport := base.Clone()
	// Do not reuse connections: an idempotent GET on a reused connection
	// can be retried by net/http without another reservation.
	transport.DisableKeepAlives = true
	return newQueueFetcher(oauthOrigin, transport, tokens, userAgent, budget)
}

// Tests can substitute an isolated HTTPS server and transport. Always disable
// redirects and cookies, and bound the total lifetime of each page request.
func newQueueFetcher(origin string, transport http.RoundTripper, tokens TokenProvider, userAgent string, budget ratelimit.Budget) (*QueueFetcher, error) {
	if tokens == nil || budget == nil || strings.TrimSpace(userAgent) == "" || !validHeaderValue(userAgent) {
		return nil, ErrMalformed
	}
	return &QueueFetcher{
		origin: origin,
		client: &http.Client{
			Transport: transport,
			Timeout:   15 * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				// A redirect is a failed source response; do not forward auth.
				return http.ErrUseLastResponse
			},
		},
		tokens: tokens, userAgent: userAgent, budget: budget,
	}, nil
}

func validHeaderValue(s string) bool {
	for _, c := range s {
		if c < 0x20 || c >= 0x7f {
			return false
		}
	}
	return true
}

func validToken(s string) bool {
	return s != "" && validHeaderValue(s) && !strings.Contains(s, " ")
}

type queuePage struct {
	Kind string `json:"kind"`
	Data *struct {
		After    json.RawMessage `json:"after"`
		Children []struct {
			Kind string `json:"kind"`
			Data *struct {
				Name        string              `json:"name"`
				Subreddit   string              `json:"subreddit"`
				UserReports [][]json.RawMessage `json:"user_reports"`
				ModReports  [][]json.RawMessage `json:"mod_reports"`
			} `json:"data"`
		} `json:"children"`
	} `json:"data"`
}

func fullname(s string) bool {
	if len(s) < 4 || len(s) > 128 || (!strings.HasPrefix(s, "t1_") && !strings.HasPrefix(s, "t3_")) {
		return false
	}
	for _, c := range s[3:] {
		if (c < 'a' || c > 'z') && (c < '0' || c > '9') {
			return false
		}
	}
	return true
}

func parseRetryAfter(value string, now time.Time) time.Duration {
	if value == "" {
		return 0
	}
	if seconds, err := strconv.ParseInt(value, 10, 32); err == nil {
		if seconds > 0 {
			return time.Duration(seconds) * time.Second
		}
		return 0
	}
	if date, err := http.ParseTime(value); err == nil && date.After(now) {
		return date.Sub(now)
	}
	return 0
}

func feedbackFromHeaders(status int, header http.Header, now time.Time) ratelimit.Feedback {
	feedback := ratelimit.Feedback{StatusCode: status, RetryAfter: parseRetryAfter(header.Get("Retry-After"), now)}
	if n, err := strconv.ParseFloat(header.Get("X-Ratelimit-Remaining"), 64); err == nil &&
		!math.IsNaN(n) && !math.IsInf(n, 0) && n >= 0 {
		feedback.Remaining = &n
	}
	if seconds, err := strconv.ParseFloat(header.Get("X-Ratelimit-Reset"), 64); err == nil &&
		seconds > 0 && seconds < float64(math.MaxInt64)/float64(time.Second) {
		nanos := math.Ceil(seconds * float64(time.Second))
		if nanos < float64(math.MaxInt64) {
			feedback.ResetAfter = time.Duration(nanos)
		}
	}
	return feedback
}

func exhausted(feedback ratelimit.Feedback) bool {
	return feedback.Remaining != nil && *feedback.Remaining < 1
}

func retryDelay(feedback ratelimit.Feedback) time.Duration {
	if feedback.StatusCode == http.StatusTooManyRequests {
		return minimumCooldown(feedback)
	}
	return feedback.RetryAfter
}

func minimumCooldown(feedback ratelimit.Feedback) time.Duration {
	delay := max(feedback.ResetAfter, feedback.RetryAfter)
	if delay <= 0 {
		return time.Minute
	}
	return delay
}

func extractReasons(groups ...[][]json.RawMessage) ([]string, error) {
	var reasons []string
	for _, group := range groups {
		for _, report := range group {
			var reason string
			if len(report) == 0 || json.Unmarshal(report[0], &reason) != nil || strings.TrimSpace(reason) == "" {
				return nil, ErrMalformed
			}
			reasons = append(reasons, reason)
			if len(reasons) > polling.MaxReasonsPerItem {
				return nil, ErrMalformed
			}
		}
	}
	if _, err := polling.ValidateReportReasons(reasons); err != nil {
		return nil, ErrMalformed
	}
	return reasons, nil
}

func decodeQueuePage(body []byte, subreddit string) ([]polling.Item, string, error) {
	var page queuePage
	if err := json.Unmarshal(body, &page); err != nil || page.Kind != "Listing" || page.Data == nil ||
		page.Data.Children == nil || page.Data.After == nil || len(page.Data.Children) > pageSize {
		return nil, "", ErrMalformed
	}
	var after string
	if !bytes.Equal(bytes.TrimSpace(page.Data.After), []byte("null")) {
		if err := json.Unmarshal(page.Data.After, &after); err != nil || !fullname(after) {
			return nil, "", ErrMalformed
		}
	}
	items := make([]polling.Item, 0, len(page.Data.Children))
	for _, child := range page.Data.Children {
		if child.Data == nil || !fullname(child.Data.Name) || child.Kind != child.Data.Name[:2] {
			return nil, "", ErrMalformed
		}
		actual, err := polling.NormalizeScope(polling.Scope{AccountID: "validation", Subreddit: child.Data.Subreddit, Kind: polling.Queue})
		if err != nil || actual.Subreddit != subreddit ||
			strings.ToLower(child.Data.Subreddit) != subreddit {
			return nil, "", ErrMalformed
		}
		// Report arrays may be absent for entries with no reports. No author,
		// body, title or moderator identity is decoded into the planner input.
		reasons, err := extractReasons(child.Data.UserReports, child.Data.ModReports)
		if err != nil {
			return nil, "", err
		}
		items = append(items, polling.Item{ID: child.Data.Name, ReportReasons: reasons})
	}
	return items, after, nil
}

func safeBudgetError(err error) error {
	for _, safe := range []error{context.Canceled, context.DeadlineExceeded, ratelimit.ErrConfig, ratelimit.ErrCapacity} {
		if errors.Is(err, safe) {
			return safe
		}
	}
	var limited *ratelimit.LimitedError
	if errors.As(err, &limited) {
		return &ratelimit.LimitedError{RetryAfter: max(limited.RetryAfter, time.Nanosecond)}
	}
	if errors.Is(err, ratelimit.ErrLimited) {
		return ErrRateLimit
	}
	return ErrBudget
}

func (f *QueueFetcher) page(ctx context.Context, scope polling.Scope, token, after string) ([]polling.Item, string, ratelimit.Feedback, error) {
	query := url.Values{"limit": {strconv.Itoa(pageSize)}, "raw_json": {"1"}}
	if after != "" {
		query.Set("after", after)
	}
	endpoint := f.origin + "/r/" + scope.Subreddit + "/about/modqueue?" + query.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, "", ratelimit.Feedback{}, ErrMalformed
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("User-Agent", f.userAgent)
	req.Header.Set("Accept", "application/json")
	if err := f.budget.Reserve(ctx, scope.AccountID); err != nil {
		return nil, "", ratelimit.Feedback{}, safeBudgetError(err)
	}
	response, err := f.client.Do(req)
	if err != nil {
		// Transport errors may include URLs or arbitrary text; expose only a
		// safe classification, and preserve cancellation for the scheduler.
		if ctx.Err() != nil {
			return nil, "", ratelimit.Feedback{}, ctx.Err()
		}
		return nil, "", ratelimit.Feedback{}, errors.New("Reddit queue request failed")
	}
	defer response.Body.Close()
	feedback := feedbackFromHeaders(response.StatusCode, response.Header, time.Now())
	// A canceled poll must not discard a rate-limit header that has already
	// arrived. Record only sanitized quota metadata under a short independent
	// deadline; no further Reddit activity occurs if the original poll canceled.
	observeCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	observeErr := f.budget.Observe(observeCtx, scope.AccountID, feedback)
	cancel()
	if err := ctx.Err(); err != nil {
		return nil, "", ratelimit.Feedback{}, err
	}
	if observeErr != nil {
		return nil, "", ratelimit.Feedback{}, safeBudgetError(observeErr)
	}
	if response.StatusCode != http.StatusOK {
		return nil, "", ratelimit.Feedback{}, &HTTPStatusError{
			StatusCode: response.StatusCode, RetryAfter: retryDelay(feedback),
		}
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxBody+1))
	if err != nil {
		if ctx.Err() != nil {
			return nil, "", ratelimit.Feedback{}, ctx.Err()
		}
		return nil, "", ratelimit.Feedback{}, errors.New("Reddit queue response read failed")
	}
	if len(body) > maxBody {
		return nil, "", ratelimit.Feedback{}, ErrMalformed
	}
	items, next, err := decodeQueuePage(body, scope.Subreddit)
	return items, next, feedback, err
}

// Fetch returns only a complete traversal or an error and no item data. An
// API error, repeated cursor, wrong subreddit, cancellation or local page cap
// therefore cannot cause the planner to delete its previously committed IDs.
// Reddit's live listing can change while being traversed; this is not a
// server-side transaction or a guarantee that every transient item was seen.
func (f *QueueFetcher) Fetch(ctx context.Context, scope polling.Scope) (polling.Listing, error) {
	scope, err := polling.NormalizeScope(scope)
	if err != nil {
		return polling.Listing{}, err
	}
	if scope.Kind != polling.Queue {
		return polling.Listing{}, ErrSource
	}
	if err := ctx.Err(); err != nil {
		return polling.Listing{}, err
	}
	token, err := f.tokens.AccessToken(ctx, scope.AccountID)
	if err != nil || !validToken(token) {
		if ctx.Err() != nil {
			return polling.Listing{}, ctx.Err()
		}
		// Don't include provider errors or a token in logs.
		return polling.Listing{}, ErrToken
	}
	listing := polling.Listing{Scope: scope, Items: []polling.Item{}}
	after := ""
	seenCursors := make(map[string]struct{})
	reasonBytes := 0
	for i := 0; i < maxPages; i++ {
		items, next, feedback, err := f.page(ctx, scope, token, after)
		if err != nil {
			return polling.Listing{}, err
		}
		if len(listing.Items)+len(items) > polling.MaxItems {
			return polling.Listing{}, ErrPageLimit
		}
		for _, item := range items {
			// decodeQueuePage already validated per-item bounds.
			for _, reason := range item.ReportReasons {
				reasonBytes += len(reason)
			}
		}
		if reasonBytes > polling.MaxListingReasonBytes {
			return polling.Listing{}, ErrPageLimit
		}
		listing.Items = append(listing.Items, items...)
		if next == "" {
			listing.Complete = true
			return listing, nil
		}
		if _, repeated := seenCursors[next]; repeated || len(items) == 0 {
			return polling.Listing{}, ErrMalformed
		}
		if exhausted(feedback) {
			return polling.Listing{}, &ratelimit.LimitedError{RetryAfter: minimumCooldown(feedback)}
		}
		seenCursors[next] = struct{}{}
		after = next
	}
	return polling.Listing{}, ErrPageLimit
}
