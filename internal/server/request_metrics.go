package server

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const (
	requestMetricsHours = 24
	requestMetricsStep  = time.Hour
	promQueryTimeout    = 8 * time.Second
)

// Query inference request counters across Console router, AI backend router, and engine exporters.
// Preserve metric names via label_replace before increase() on regex-matched counters so multiple
// model series on the same gateway pod do not collide with duplicate labelsets (Prometheus HTTP 422).
const (
	promSuccessRequestsQuery = `sum(increase(router_requests_total{code=~"2.."}[1h])) or sum(increase(label_replace({__name__=~"ai_backend_router_model_.*_result_served_requests_total"}, "metric_name", "$1", "__name__", "(.*)")[1h:1m])) or sum(increase(sglang:http_requests_total[1h])) or sum(increase(vllm:request_success_total[1h]))`
	promFailedRequestsQuery  = `sum(increase(router_requests_total{code!~"2.."}[1h])) or sum(increase(openresty_rejected_total[1h]))`
)

type requestMetricBucket struct {
	At        string `json:"at"`
	Total     int64  `json:"total"`
	Succeeded int64  `json:"succeeded"`
	Failed    int64  `json:"failed"`
}

type requestMetricsTotals struct {
	Total     int64 `json:"total"`
	Succeeded int64 `json:"succeeded"`
	Failed    int64 `json:"failed"`
}

type requestMetricsResponse struct {
	Available bool                  `json:"available"`
	From      string                `json:"from,omitempty"`
	To        string                `json:"to,omitempty"`
	Buckets   []requestMetricBucket `json:"buckets"`
	Totals    *requestMetricsTotals `json:"totals,omitempty"`
}

type promRangeResponse struct {
	Status string `json:"status"`
	Error  string `json:"error"`
	Data   struct {
		Result []struct {
			Values [][]any `json:"values"`
		} `json:"result"`
	} `json:"data"`
}

func (s *Server) handleRequestMetrics(w http.ResponseWriter, r *http.Request) {
	baseURL := strings.TrimSpace(s.cfg.Prometheus.URL)
	if baseURL == "" {
		writeJSON(w, http.StatusOK, requestMetricsResponse{Available: false, Buckets: []requestMetricBucket{}})
		return
	}

	now := time.Now().UTC().Truncate(requestMetricsStep)
	start := now.Add(-time.Duration(requestMetricsHours-1) * requestMetricsStep)
	resp, err := queryRequestMetrics(r.Context(), baseURL, start, now)
	if err != nil {
		writeFleetError(w, fleetFailure(http.StatusBadGateway, "MetricsUnavailable", err.Error()))
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

func queryRequestMetrics(ctx context.Context, baseURL string, start, end time.Time) (requestMetricsResponse, error) {
	qctx, cancel := context.WithTimeout(ctx, promQueryTimeout)
	defer cancel()

	client := &http.Client{Timeout: promQueryTimeout}
	succeeded, err := queryPromHourly(qctx, client, baseURL, promSuccessRequestsQuery, start, end)
	if err != nil {
		return requestMetricsResponse{}, err
	}
	failed, err := queryPromHourly(qctx, client, baseURL, promFailedRequestsQuery, start, end)
	if err != nil {
		return requestMetricsResponse{}, err
	}

	buckets := make([]requestMetricBucket, 0, requestMetricsHours)
	totals := requestMetricsTotals{}
	for ts := start; !ts.After(end); ts = ts.Add(requestMetricsStep) {
		unix := ts.Unix()
		okCount := succeeded[unix]
		failCount := failed[unix]
		total := okCount + failCount
		buckets = append(buckets, requestMetricBucket{
			At:        ts.UTC().Format(time.RFC3339),
			Total:     total,
			Succeeded: okCount,
			Failed:    failCount,
		})
		totals.Succeeded += okCount
		totals.Failed += failCount
		totals.Total += total
	}

	return requestMetricsResponse{
		Available: true,
		From:      start.UTC().Format(time.RFC3339),
		To:        end.UTC().Format(time.RFC3339),
		Buckets:   buckets,
		Totals:    &totals,
	}, nil
}

func queryPromHourly(ctx context.Context, client *http.Client, baseURL, query string, start, end time.Time) (map[int64]int64, error) {
	endpoint := strings.TrimRight(baseURL, "/") + "/api/v1/query_range"
	params := url.Values{}
	params.Set("query", query)
	params.Set("start", strconv.FormatInt(start.Unix(), 10))
	params.Set("end", strconv.FormatInt(end.Unix(), 10))
	params.Set("step", strconv.Itoa(int(requestMetricsStep.Seconds())))

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+"?"+params.Encode(), nil)
	if err != nil {
		return nil, err
	}
	res, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("prometheus query failed: %w", err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("prometheus returned HTTP %d", res.StatusCode)
	}
	var payload promRangeResponse
	if err := json.NewDecoder(res.Body).Decode(&payload); err != nil {
		return nil, fmt.Errorf("decode prometheus response: %w", err)
	}
	if payload.Status != "success" {
		return nil, fmt.Errorf("prometheus error: %s", payload.Error)
	}

	out := make(map[int64]int64)
	for _, series := range payload.Data.Result {
		for _, sample := range series.Values {
			if len(sample) != 2 {
				continue
			}
			tsFloat, ok := sample[0].(float64)
			if !ok {
				continue
			}
			rawVal, ok := sample[1].(string)
			if !ok {
				continue
			}
			val, err := strconv.ParseFloat(rawVal, 64)
			if err != nil || math.IsNaN(val) || math.IsInf(val, 0) || val < 0 {
				continue
			}
			bucketUnix := time.Unix(int64(tsFloat), 0).UTC().Truncate(requestMetricsStep).Unix()
			out[bucketUnix] += int64(math.Round(val))
		}
	}
	return out, nil
}
