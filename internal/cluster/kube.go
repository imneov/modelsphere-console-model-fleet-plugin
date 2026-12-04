package cluster

import (
	"fmt"

	"k8s.io/client-go/dynamic"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
	"k8s.io/client-go/tools/clientcmd"
)

type Kube struct {
	dyn   dynamic.Interface
	typed kubernetes.Interface
}

// NewKube builds a client. An empty kubeconfig means in-cluster first, then the
// usual loading rules -- the same fallback swissd uses.
func NewKube(kubeconfig, context_ string) (*Kube, error) {
	cfg, err := restConfig(kubeconfig, context_)
	if err != nil {
		return nil, err
	}
	dyn, err := dynamic.NewForConfig(cfg)
	if err != nil {
		return nil, fmt.Errorf("dynamic client: %w", err)
	}
	typed, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		return nil, fmt.Errorf("clientset: %w", err)
	}
	return &Kube{dyn: dyn, typed: typed}, nil
}

// NewKubeFrom wraps a dynamic client the caller already has, which is how tests
// hand this package a fake.
func NewKubeFrom(dyn dynamic.Interface) *Kube { return &Kube{dyn: dyn} }

// WithTyped adds a clientset to a Kube built from a dynamic client alone.
func (k *Kube) WithTyped(typed kubernetes.Interface) *Kube {
	k.typed = typed
	return k
}

func (k *Kube) Dynamic() dynamic.Interface { return k.dyn }

func (k *Kube) Typed() kubernetes.Interface { return k.typed }

func restConfig(kubeconfig, context_ string) (*rest.Config, error) {
	if kubeconfig == "" && context_ == "" {
		if cfg, err := rest.InClusterConfig(); err == nil {
			return cfg, nil
		}
	}
	rules := clientcmd.NewDefaultClientConfigLoadingRules()
	if kubeconfig != "" {
		rules.ExplicitPath = kubeconfig
	}
	overrides := &clientcmd.ConfigOverrides{}
	if context_ != "" {
		overrides.CurrentContext = context_
	}
	cfg, err := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(rules, overrides).ClientConfig()
	if err != nil {
		return nil, fmt.Errorf("kubeconfig: %w", err)
	}
	return cfg, nil
}
