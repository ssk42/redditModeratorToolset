package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// Credentials and request payloads must not be interpreted or accepted before
// the authenticated backend exists.
type unreadableBody struct{ t *testing.T }

func (b unreadableBody) Read([]byte) (int, error) {
	b.t.Fatal("unimplemented endpoint attempted to read request body")
	return 0, nil
}
func (unreadableBody) Close() error { return nil }

func TestUnimplementedRelayRoutesNeverReportSuccess(t *testing.T) {
	router := NewRouter()
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodPost, "/devices/register"},
		{http.MethodPost, "/oauth/link"},
		{http.MethodGet, "/prefs"},
		{http.MethodPut, "/prefs"},
		{http.MethodPost, "/debug/test-push"},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			request := httptest.NewRequest(tc.method, tc.path, unreadableBody{t})
			request.Header.Set("Authorization", "Bearer SYNTHETIC_PRIVATE_TOKEN")
			response := httptest.NewRecorder()
			router.ServeHTTP(response, request)
			if response.Code != http.StatusNotImplemented || response.Header().Get("Cache-Control") != "no-store" ||
				response.Header().Get("Content-Type") != "application/json" {
				t.Fatalf("wrong unimplemented response: status=%d headers=%v", response.Code, response.Header())
			}
			var payload map[string]any
			if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
				t.Fatal(err)
			}
			if payload["code"] != "not_implemented" || payload["error"] == nil || payload["status"] != nil || payload["prefs"] != nil ||
				strings.Contains(response.Body.String(), "SYNTHETIC_PRIVATE_TOKEN") {
				t.Fatal("fake success or credential in response")
			}
		})
	}
}

func TestRelayRoutesMethodNotAllowed(t *testing.T) {
	router := NewRouter()
	for _, tc := range []struct{ path, method, allow string }{
		{"/devices/register", http.MethodGet, http.MethodPost},
		{"/oauth/link", http.MethodGet, http.MethodPost},
		{"/prefs", http.MethodPost, "GET, PUT"},
		{"/debug/test-push", http.MethodGet, http.MethodPost},
	} {
		response := httptest.NewRecorder()
		router.ServeHTTP(response, httptest.NewRequest(tc.method, tc.path, nil))
		if response.Code != http.StatusMethodNotAllowed || response.Header().Get("Allow") != tc.allow {
			t.Fatalf("%s: wrong method response %d %q", tc.path, response.Code, response.Header().Get("Allow"))
		}
		var payload apiError
		if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil || payload.Code != "method_not_allowed" {
			t.Fatalf("bad error payload: %+v %v", payload, err)
		}
	}
}
