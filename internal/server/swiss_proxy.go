package server

import (
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strings"

	"github.com/modelsphere/console-inference-fleets/internal/config"
)

const backendResource = "backends"

type backendTarget struct {
	url    url.URL
	header string
	key    string
}

func swissTarget(backend config.Backend) (*backendTarget, error) {
	base, err := url.Parse(backend.URL)
	if err != nil {
		return nil, err
	}
	target := &backendTarget{url: *base, header: "Authorization"}
	if key := backend.APIKey(); key != "" {
		target.key = "Bearer " + key
	}
	return target, nil
}

func (s *Server) proxySwiss(w http.ResponseWriter, r *http.Request, prefix string, target *backendTarget) {
	proxy := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.Out.URL.Path = strings.TrimPrefix(pr.In.URL.Path, prefix)
			pr.Out.URL.RawPath = ""
			pr.SetURL(&target.url)
			setBackendIdentity(pr.Out, pr.In, target)
		},
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			s.log.Warn("Swiss backend unreachable", "path", r.URL.Path, "error", err)
			writeFleetError(w, fleetFailure(http.StatusBadGateway, "UpstreamError", fmt.Sprintf("Swiss backend %s unreachable", target.url.Host)))
		},
	}
	proxy.ServeHTTP(w, r)
}

func setBackendIdentity(out, in *http.Request, target *backendTarget) {
	for key := range out.Header {
		if strings.HasPrefix(http.CanonicalHeaderKey(key), "X-Remote-") {
			out.Header.Del(key)
		}
	}
	out.Header.Del("Cookie")
	out.Header.Del("Authorization")
	if id := identityFrom(in.Context()); id != nil {
		out.Header.Set("X-Remote-User", id.Name)
		for _, group := range id.Groups {
			out.Header.Add("X-Remote-Group", group)
		}
	}
	if target.key != "" {
		out.Header.Set(target.header, target.key)
	}
}

func backendVerb(method string) string {
	switch method {
	case http.MethodGet, http.MethodHead, http.MethodOptions:
		return "get"
	case http.MethodPost:
		return "create"
	case http.MethodPut, http.MethodPatch:
		return "update"
	case http.MethodDelete:
		return "delete"
	}
	return strings.ToLower(method)
}
