package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/config"
)

func (s *Server) consoleAccess(target string) *config.ConsoleAccess {
	fleets := s.cfg.InferenceFleets
	if fleets == nil || fleets.ConsoleAccess == nil || fleets.ConsoleAccess.TargetID(fleets) != target {
		return nil
	}
	return fleets.ConsoleAccess
}

func requireGrantCleanup(op *fleetShutdownOperation, then string) bool {
	if op.AccessSite == "" || !op.AccessCleanedAt.IsZero() {
		return false
	}
	op.Phase, op.AccessNextPhase, op.Message = deletionAccess, then, "Clearing Console API key bindings"
	return true
}

func (s *Server) clearConsoleFleetGrants(ctx context.Context, op fleetShutdownOperation) error {
	access := s.consoleAccess(op.TargetID)
	if access == nil || access.Site != op.AccessSite {
		return errors.New("Console Fleet authorization target changed")
	}
	endpoint, err := url.JoinPath(access.URL, "/oapis/router.modelsphere.dev/v1alpha1/sites", url.PathEscape(op.AccessSite),
		"namespaces", url.PathEscape(op.Namespace), "fleets", url.PathEscape(op.FleetName), "access", "close")
	if err != nil {
		return errors.New("invalid Console Fleet authorization URL")
	}
	body, err := json.Marshal(struct {
		FleetUID   string `json:"fleetUID"`
		ClusterUID string `json:"clusterUID"`
		TaskID     string `json:"deleteTaskID"`
	}{FleetUID: op.FleetUID, ClusterUID: op.ClusterUID, TaskID: op.ID})
	if err != nil {
		return err
	}
	call, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(call, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return errors.New("invalid Console Fleet authorization request")
	}
	token := access.Token()
	if len(token) < 32 {
		return errors.New("Console Fleet cleanup token is unavailable")
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+token)
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return errors.New("cannot confirm Console API key binding cleanup")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNoContent {
		return fmt.Errorf("Console API key binding cleanup failed: HTTP %d", resp.StatusCode)
	}
	return nil
}
