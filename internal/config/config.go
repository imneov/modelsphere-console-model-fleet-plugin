package config

import (
	"fmt"
	"io"
	"net/url"
	"os"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"
	"k8s.io/apimachinery/pkg/util/validation"
)

type Config struct {
	ConsoleNamespace  string           `yaml:"consoleNamespace"`
	ConsoleURL        string           `yaml:"consoleURL"` // Accepted for older configuration files.
	TrustConsoleProxy bool             `yaml:"trustConsoleProxy"`
	Cluster           Cluster          `yaml:"cluster"`
	InferenceFleets   *InferenceFleets `yaml:"inferenceFleets"`
	Backends          []Backend        `yaml:"backends"`
	Operations        Operations       `yaml:"operations"`
	Prometheus        Prometheus       `yaml:"prometheus,omitempty"`
	file              string
}

type Prometheus struct {
	URL string `yaml:"url,omitempty"`
}

type Cluster struct {
	Kubeconfig string `yaml:"kubeconfig"`
	Context    string `yaml:"context"`
}

type Operations struct {
	Namespace string `yaml:"namespace"`
	Owner     string `yaml:"owner"`
	Shutdown  bool   `yaml:"shutdown"`
	Delete    bool   `yaml:"delete"`
}

type Backend struct {
	Name      string `yaml:"name"`
	URL       string `yaml:"url"`
	Prefix    string `yaml:"prefix"`
	APIKeyEnv string `yaml:"apiKeyEnv"`
}

func (b Backend) APIKey() string { return os.Getenv(b.APIKeyEnv) }

func Load(path string) (*Config, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	dec := yaml.NewDecoder(f)
	dec.KnownFields(true)
	cfg := &Config{file: path}
	if err := dec.Decode(cfg); err != nil {
		return nil, err
	}
	if err := dec.Decode(new(any)); err != io.EOF {
		return nil, fmt.Errorf("%s: expected one configuration document", path)
	}
	return cfg, cfg.Validate()
}

func (c *Config) origin() string { return c.file }

func (c *Config) Validate() error {
	if c.InferenceFleets == nil {
		return fmt.Errorf("%s: inferenceFleets is required", c.origin())
	}
	seen := make(map[string]bool, len(c.Backends))
	for _, backend := range c.Backends {
		if backend.Name == "inference-fleets" || len(validation.IsDNS1123Label(backend.Name)) != 0 || seen[backend.Name] ||
			!validURL(backend.URL) || !validBackendPrefix(backend.Prefix) {
			return fmt.Errorf("%s: invalid or duplicate Swiss backend %q", c.origin(), backend.Name)
		}
		seen[backend.Name] = true
		if backend.APIKeyEnv != "" && strings.TrimSpace(backend.APIKey()) == "" {
			return fmt.Errorf("%s: Swiss backend %q requires %s", c.origin(), backend.Name, backend.APIKeyEnv)
		}
	}
	if ns := c.Operations.Namespace; ns != "" && len(validation.IsDNS1123Label(ns)) != 0 {
		return fmt.Errorf("%s: operations.namespace must be a DNS label", c.origin())
	}
	if raw := strings.TrimSpace(c.Prometheus.URL); raw != "" && !validURL(raw) {
		return fmt.Errorf("%s: invalid prometheus.url %q", c.origin(), c.Prometheus.URL)
	}
	if err := c.validateFleetTargets(); err != nil {
		return err
	}
	if access := c.InferenceFleets.ConsoleAccess; access != nil {
		if len(validation.IsDNS1123Label(access.Site)) != 0 {
			return fmt.Errorf("%s: inferenceFleets.consoleAccess.site must be a DNS label", c.origin())
		}
		target := access.TargetID(c.InferenceFleets)
		if target != c.InferenceFleets.DefaultTargetID() && !slices.ContainsFunc(c.InferenceFleets.Targets, func(t FleetTarget) bool { return t.ID == target }) {
			return fmt.Errorf("%s: inferenceFleets.consoleAccess.target must identify a configured Fleet target", c.origin())
		}
		if c.Operations.Delete {
			token := access.Token()
			if !validURL(access.URL) || len(token) < 32 || strings.ContainsAny(token, " \r\n\t") {
				return fmt.Errorf("%s: Console Fleet cleanup requires a Console URL and a token of at least 32 bytes", c.origin())
			}
		}
	}
	return nil
}

const consoleSwissOAPIPrefix = "/oapis/swiss.modelsphere.dev/v1alpha1"

func validBackendPrefix(prefix string) bool {
	if prefix == consoleSwissOAPIPrefix {
		return true
	}
	if !strings.HasPrefix(prefix, "/api/") || strings.HasSuffix(prefix, "/") {
		return false
	}
	for _, segment := range strings.Split(prefix, "/") {
		if segment == "." || segment == ".." {
			return false
		}
	}
	return true
}

func validURL(raw string) bool {
	u, err := url.Parse(raw)
	return err == nil && (u.Scheme == "http" || u.Scheme == "https") && u.Hostname() != "" &&
		u.User == nil && u.RawQuery == "" && !u.ForceQuery && u.Fragment == ""
}

type InferenceFleets struct {
	Namespace     string         `yaml:"namespace,omitempty"`
	SwissBackend  string         `yaml:"swissBackend,omitempty"`
	Gateway       FleetGateway   `yaml:"gateway,omitempty"`
	DefaultTarget string         `yaml:"defaultTarget,omitempty"`
	Targets       []FleetTarget  `yaml:"targets,omitempty"`
	MemberAccess  *MemberAccess  `yaml:"memberAccess,omitempty"`
	ConsoleAccess *ConsoleAccess `yaml:"consoleAccess,omitempty"`
}

type ConsoleAccess struct {
	Site     string `yaml:"site"`
	Target   string `yaml:"target,omitempty"`
	URL      string `yaml:"url,omitempty"`
	TokenEnv string `yaml:"tokenEnv,omitempty"`
}

func (a *ConsoleAccess) TargetID(fleets *InferenceFleets) string {
	if a.Target != "" {
		return a.Target
	}
	return fleets.DefaultTargetID()
}

func (a *ConsoleAccess) Token() string { return os.Getenv(a.TokenEnv) }

type MemberAccess struct {
	Automatic                 bool               `yaml:"automatic,omitempty"`
	ListAllNamespaceResources bool               `yaml:"listAllNamespaceResources,omitempty"`
	ClusterRole               string             `yaml:"clusterRole,omitempty"`
	NamespaceVerbs            []string           `yaml:"namespaceVerbs,omitempty"`
	Name                      string             `yaml:"name"`
	ServiceAccount            string             `yaml:"serviceAccount"`
	ServiceAccountNamespace   string             `yaml:"serviceAccountNamespace"`
	Rules                     []MemberAccessRule `yaml:"rules"`
}

func (a *MemberAccess) Owner() string {
	return a.ServiceAccountNamespace + "/" + a.ServiceAccount
}

type MemberAccessRule struct {
	APIGroups []string `yaml:"apiGroups" json:"apiGroups"`
	Resources []string `yaml:"resources" json:"resources"`
	Verbs     []string `yaml:"verbs" json:"verbs"`
}

type FleetTarget struct {
	ID           string        `yaml:"id"`
	Label        string        `yaml:"label,omitempty"`
	Kubeconfig   string        `yaml:"kubeconfig"`
	Context      string        `yaml:"context,omitempty"`
	Namespace    string        `yaml:"namespace"`
	SwissBackend string        `yaml:"swissBackend"`
	Gateway      FleetGateway  `yaml:"gateway,omitempty"`
	MemberAccess *MemberAccess `yaml:"memberAccess,omitempty"`
}

func (c *InferenceFleets) DefaultTargetID() string {
	if c.DefaultTarget != "" {
		return c.DefaultTarget
	}
	return "default"
}

type FleetGateway struct {
	Namespace             string   `yaml:"namespace,omitempty"`
	AuthConsumers         []string `yaml:"authConsumers"`
	UpstreamAuthSecretRef string   `yaml:"upstreamAuthSecretRef,omitempty"`
}

func (c *Config) validateFleetTargets() error {
	fleets := c.InferenceFleets
	if fleets == nil {
		return nil
	}
	defaultID := fleets.DefaultTargetID()
	if len(validation.IsDNS1123Label(defaultID)) != 0 {
		return fmt.Errorf("%s: inferenceFleets.defaultTarget must be a DNS label", c.origin())
	}
	if len(validation.IsDNS1123Label(fleets.Namespace)) != 0 {
		return fmt.Errorf("%s: inferenceFleets.namespace must be set for the default target", c.origin())
	}
	if err := validateMemberAccess(fleets.MemberAccess); err != nil {
		return fmt.Errorf("%s: %w", c.origin(), err)
	}
	static := make(map[string]bool, len(c.Backends))
	for _, backend := range c.Backends {
		static[backend.Name] = backend.URL != ""
	}
	if (fleets.SwissBackend != "" || len(fleets.Targets) != 0) && !static[fleets.SwissBackend] {
		return fmt.Errorf("%s: inferenceFleets.swissBackend must reference a configured Swiss URL backend for the default target", c.origin())
	}
	ids := map[string]bool{defaultID: true}
	bound := map[string]bool{fleets.SwissBackend: true}
	for i, target := range fleets.Targets {
		where := fmt.Sprintf("%s: inferenceFleets.targets[%d]", c.origin(), i)
		if len(validation.IsDNS1123Label(target.ID)) != 0 || ids[target.ID] {
			return fmt.Errorf("%s: id must be a unique DNS label", where)
		}
		if len(validation.IsDNS1123Label(target.Namespace)) != 0 {
			return fmt.Errorf("%s: namespace must be a DNS label", where)
		}
		if strings.TrimSpace(target.Kubeconfig) == "" {
			return fmt.Errorf("%s: kubeconfig must name an explicit file", where)
		}
		if !static[target.SwissBackend] || bound[target.SwissBackend] {
			return fmt.Errorf("%s: swissBackend must reference a distinct configured Swiss URL backend", where)
		}
		if err := validateMemberAccess(target.MemberAccess); err != nil {
			return fmt.Errorf("%s: %w", where, err)
		}
		ids[target.ID], bound[target.SwissBackend] = true, true
	}
	return nil
}

func validateMemberAccess(a *MemberAccess) error {
	if a == nil {
		return nil
	}
	if len(validation.IsDNS1123Subdomain(a.Name)) != 0 || len(validation.IsDNS1123Label(a.ServiceAccount)) != 0 || len(validation.IsDNS1123Label(a.ServiceAccountNamespace)) != 0 || len(a.Rules) == 0 || slices.ContainsFunc(a.NamespaceVerbs, func(v string) bool { return v != "patch" && v != "delete" }) {
		return fmt.Errorf("invalid member access configuration")
	}
	if a.Automatic && (len(validation.IsDNS1123Subdomain(a.ClusterRole)) != 0 || len(a.ClusterRole) > 200) {
		return fmt.Errorf("invalid automatic member access ClusterRole")
	}
	if a.ListAllNamespaceResources && (!a.Automatic || !slices.Contains(a.NamespaceVerbs, "delete")) {
		return fmt.Errorf("listing all namespace resources requires automatic namespace cleanup")
	}
	for _, rule := range a.Rules {
		if len(rule.APIGroups) == 0 || len(rule.Resources) == 0 || len(rule.Verbs) == 0 {
			return fmt.Errorf("empty member access rule")
		}
		for _, group := range rule.APIGroups {
			if group != "" && len(validation.IsDNS1123Subdomain(group)) != 0 {
				return fmt.Errorf("invalid member access API group")
			}
		}
		for _, resource := range rule.Resources {
			if resource == "*" || strings.Contains(resource, "/") || len(validation.IsDNS1123Subdomain(resource)) != 0 {
				return fmt.Errorf("invalid member access resource")
			}
		}
		for _, verb := range rule.Verbs {
			if verb == "delete" && slices.Equal(rule.APIGroups, []string{"coordination.k8s.io"}) && slices.Equal(rule.Resources, []string{"leases"}) {
				continue
			}
			if verb != "get" && verb != "list" {
				return fmt.Errorf("member access rules may only grant read access and CART Lease deletion")
			}
		}
	}
	return nil
}
