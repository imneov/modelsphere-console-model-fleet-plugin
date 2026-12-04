package server

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"
)

type identity struct {
	Name   string
	Groups []string
}

type identityKey struct{}

func withIdentity(ctx context.Context, id *identity) context.Context {
	return context.WithValue(ctx, identityKey{}, id)
}

func identityFrom(ctx context.Context) *identity {
	id, _ := ctx.Value(identityKey{}).(*identity)
	return id
}

type accessReview struct {
	Verb     string `json:"verb"`
	Resource string `json:"resource"`
	Name     string `json:"name,omitempty"`
}

func consoleAccessReviewer(consoleURL string) func(*http.Request, string, string, string) (bool, error) {
	endpoint := strings.TrimRight(consoleURL, "/") + "/api/iam/self-access-review"
	client := &http.Client{
		Timeout: 5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	return func(r *http.Request, verb, resource, name string) (bool, error) {
		body, err := json.Marshal(accessReview{Verb: verb, Resource: resource, Name: name})
		if err != nil {
			return false, err
		}
		req, err := http.NewRequestWithContext(r.Context(), http.MethodPost, endpoint, bytes.NewReader(body))
		if err != nil {
			return false, err
		}
		req.Header.Set("Content-Type", "application/json")
		if bearer := r.Header.Get("Authorization"); strings.HasPrefix(bearer, "Bearer ") {
			req.Header.Set("Authorization", bearer)
		}
		res, err := client.Do(req)
		if err != nil {
			return false, err
		}
		defer res.Body.Close()
		switch res.StatusCode {
		case http.StatusUnauthorized:
			return false, fleetFailure(http.StatusUnauthorized, "Unauthenticated", "Console session is unavailable")
		case http.StatusForbidden:
			return false, nil
		case http.StatusOK:
		default:
			return false, fleetFailure(http.StatusBadGateway, "AuthorizationUnavailable", "Console access review failed")
		}
		var result struct {
			Username string `json:"username"`
			Allowed  *bool  `json:"allowed"`
		}
		if err := json.NewDecoder(io.LimitReader(res.Body, 4096)).Decode(&result); err != nil || result.Allowed == nil {
			return false, fleetFailure(http.StatusBadGateway, "AuthorizationUnavailable", "invalid Console access review response")
		}
		if result.Username != identityFrom(r.Context()).Name {
			return false, fleetFailure(http.StatusUnauthorized, "Unauthenticated", "Console session does not match the forwarded user")
		}
		return *result.Allowed, nil
	}
}

func (s *Server) authorize(w http.ResponseWriter, r *http.Request, verb, resource, name string) bool {
	ok, err := s.checkAccess(r, verb, resource, name)
	if err != nil {
		writeAccessError(w, err)
		return false
	}
	if !ok {
		writeFleetError(w, fleetFailure(http.StatusForbidden, "Forbidden", "forbidden"))
	}
	return ok
}

func writeAccessError(w http.ResponseWriter, err error) {
	if failure, ok := err.(*fleetError); ok {
		writeFleetError(w, failure)
		return
	}
	writeFleetError(w, fleetFailure(http.StatusBadGateway, "AuthorizationUnavailable", "Console access review failed"))
}
