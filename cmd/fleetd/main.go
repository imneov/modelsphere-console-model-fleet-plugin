package main

import (
	"context"
	"errors"
	"flag"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/modelsphere/console-inference-fleets/internal/cluster"
	"github.com/modelsphere/console-inference-fleets/internal/config"
	"github.com/modelsphere/console-inference-fleets/internal/server"
)

func main() {
	path := flag.String("config", "/etc/fleetd/fleetd.yaml", "Fleet backend configuration")
	addr := flag.String("addr", ":8080", "HTTP listen address")
	flag.Parse()
	if err := run(*path, *addr); err != nil {
		slog.Error("fleetd stopped", "error", err)
		os.Exit(1)
	}
}

func run(path, addr string) error {
	cfg, err := config.Load(path)
	if err != nil {
		return err
	}
	kube, err := cluster.NewKube(cfg.Cluster.Kubeconfig, cfg.Cluster.Context)
	if err != nil {
		return err
	}
	backend := server.New(cfg, kube, slog.Default())
	srv := &http.Server{
		Addr: addr, Handler: backend.Handler(),
		ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 60 * time.Second,
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	workerDone := make(chan struct{})
	go func() {
		defer close(workerDone)
		backend.RunWorker(ctx)
	}()
	serveErr := make(chan error, 1)
	go func() {
		slog.Info("fleetd listening", "address", addr)
		serveErr <- srv.ListenAndServe()
	}()
	select {
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		err = srv.Shutdown(drain)
		if err != nil {
			_ = srv.Close()
		}
		if served := <-serveErr; !errors.Is(served, http.ErrServerClosed) {
			err = errors.Join(err, served)
		}
	case err = <-serveErr:
		stop()
	}
	<-workerDone
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}
