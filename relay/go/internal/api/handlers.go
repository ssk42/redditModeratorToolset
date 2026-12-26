package api

import (
	"encoding/json"
	"net/http"
)

type apiError struct {
	Error string `json:"error"`
	Code  string `json:"code,omitempty"`
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func methodNotAllowed(w http.ResponseWriter, allow string) {
	w.Header().Set("Allow", allow)
	writeJSON(w, http.StatusMethodNotAllowed, apiError{Error: "method not allowed", Code: "method_not_allowed"})
}

// unavailable is deliberately fail-closed until the authenticated account,
// device, OAuth-token, preference and push-provider services exist. Never tell
// a client that a credential was linked, a preference saved or a push sent
// when the relay did not perform that operation.
func unavailable(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusNotImplemented, apiError{Error: "relay operation is not implemented", Code: "not_implemented"})
}

// DeviceRegisterHandler handles /devices/register.
func DeviceRegisterHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, http.MethodPost)
		return
	}
	unavailable(w)
}

// OAuthLinkHandler handles /oauth/link.
func OAuthLinkHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, http.MethodPost)
		return
	}
	unavailable(w)
}

// PrefsHandler handles GET/PUT /prefs.
func PrefsHandler(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet, http.MethodPut:
		unavailable(w)
	default:
		methodNotAllowed(w, "GET, PUT")
	}
}

// DebugTestPushHandler handles /debug/test-push.
func DebugTestPushHandler(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		methodNotAllowed(w, http.MethodPost)
		return
	}
	unavailable(w)
}
