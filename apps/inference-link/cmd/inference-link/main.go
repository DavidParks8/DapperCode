package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"time"

	"github.com/DavidParks8/DapperCode/apps/inference-link/internal/gateway"
	"tailscale.com/logtail"
	"tailscale.com/tsnet"
)

const (
	defaultListenAddress = "127.0.0.1:12345"
	defaultMaxBodyBytes  = 16 << 20
	defaultConcurrency   = 8
)

func main() {
	if len(os.Args) == 2 && os.Args[1] == "generate-local-token" {
		if err := writeLocalToken(); err != nil {
			log.Printf("inference-link: %v", err)
			os.Exit(1)
		}
		return
	}

	if err := run(); err != nil {
		log.Printf("inference-link: %v", err)
		os.Exit(1)
	}
}

func run() error {
	flags := flag.NewFlagSet("inference-link", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	targetValue := flags.String("target", os.Getenv("INFERENCE_LINK_TARGET"), "tailnet Agentgateway URL, for example https://gateway.example.ts.net:4000")
	listenAddress := flags.String("listen", defaultListenAddress, "local API listen address (must be loopback)")
	hostname := flags.String("hostname", defaultHostname(), "hostname for this app-specific tailnet node")
	maxBodyBytes := flags.Int64("max-request-bytes", defaultMaxBodyBytes, "maximum inference request body size")
	maxConcurrent := flags.Int("max-concurrent-requests", defaultConcurrency, "maximum in-flight inference requests")
	tailnetTag := flags.String("tailnet-tag", os.Getenv("INFERENCE_LINK_TAILNET_TAG"), "optional admin-approved Tailscale tag for this app node")
	if err := flags.Parse(os.Args[1:]); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return nil
		}
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("unexpected positional arguments; see --help")
	}

	if *targetValue == "" {
		return errors.New("--target or INFERENCE_LINK_TARGET is required")
	}
	target, err := gateway.ParseTarget(*targetValue)
	if err != nil {
		return err
	}
	if err := gateway.ValidateLoopbackListenAddress(*listenAddress); err != nil {
		return err
	}
	if *maxBodyBytes <= 0 {
		return errors.New("--max-request-bytes must be greater than zero")
	}
	if *maxConcurrent <= 0 {
		return errors.New("--max-concurrent-requests must be greater than zero")
	}
	if *maxBodyBytes > defaultMaxBodyBytes {
		return errors.New("--max-request-bytes cannot exceed 16 MiB")
	}
	if *maxConcurrent > defaultConcurrency {
		return errors.New("--max-concurrent-requests cannot exceed 8")
	}
	if *tailnetTag != "" && !validTailnetTag(*tailnetTag) {
		return errors.New("--tailnet-tag must use the form tag:name with lowercase letters, numbers, or hyphens")
	}
	localToken := os.Getenv("INFERENCE_LINK_LOCAL_TOKEN")
	if len(localToken) < 32 {
		return errors.New("INFERENCE_LINK_LOCAL_TOKEN must contain at least 32 characters; generate one with `inference-link generate-local-token`")
	}
	upstreamToken := os.Getenv("INFERENCE_LINK_UPSTREAM_TOKEN")

	stateDir, err := resolveStateDirectory()
	if err != nil {
		return err
	}
	if err := prepareStateDirectory(stateDir); err != nil {
		return fmt.Errorf("create private tailnet state directory: %w", err)
	}

	// This is an app-specific tailnet node. It never creates a system tunnel,
	// interface, route, or tailnet listener for the inference API. tsnet still
	// uses its own transport sockets for direct and relayed tailnet traffic.
	// The build tag also removes logtail support from the Tailscale dependency.
	logtail.Disable()
	ts := &tsnet.Server{
		Dir:      stateDir,
		Hostname: *hostname,
		UserLogf: log.Printf,
	}
	if *tailnetTag != "" {
		ts.AdvertiseTags = []string{*tailnetTag}
	}
	if err := ts.Start(); err != nil {
		return fmt.Errorf("start embedded tailnet node: %w", err)
	}
	defer func() {
		if err := ts.Close(); err != nil {
			log.Printf("inference-link: close tailnet node: %v", err)
		}
	}()

	handler, err := gateway.NewHandler(gateway.Config{
		Target:                target,
		LocalToken:            localToken,
		UpstreamToken:         upstreamToken,
		MaxRequestBytes:       *maxBodyBytes,
		MaxConcurrentRequests: *maxConcurrent,
		Logger:                log.Default(),
	}, ts.Dial)
	if err != nil {
		return fmt.Errorf("configure inference API: %w", err)
	}

	listener, err := net.Listen("tcp", *listenAddress)
	if err != nil {
		return fmt.Errorf("listen on loopback: %w", err)
	}
	defer listener.Close()

	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          log.New(os.Stderr, "inference-link-http: ", log.LstdFlags),
	}

	ctx, stop := signal.NotifyContext(context.Background(), shutdownSignals()...)
	defer stop()

	log.Printf("inference-link listening at http://%s/v1", listener.Addr())
	log.Printf("inference target: %s://%s", target.Scheme, target.Host)
	log.Printf("inference request and response bodies are not logged")
	serveErr := make(chan error, 1)
	go func() {
		serveErr <- server.Serve(listener)
	}()

	select {
	case err := <-serveErr:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return fmt.Errorf("serve local inference API: %w", err)
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := server.Shutdown(shutdownCtx); err != nil {
			return fmt.Errorf("shut down local inference API: %w", err)
		}
		return nil
	}
}

func defaultHostname() string {
	name, err := os.Hostname()
	if err != nil || name == "" {
		return "inference-link-client"
	}
	var result strings.Builder
	result.WriteString("inference-link-")
	lastHyphen := false
	for _, char := range strings.ToLower(name) {
		if result.Len() >= 55 {
			break
		}
		if char >= 'a' && char <= 'z' || char >= '0' && char <= '9' {
			result.WriteRune(char)
			lastHyphen = false
		} else if !lastHyphen && result.Len() > len("inference-link-") {
			result.WriteByte('-')
			lastHyphen = true
		}
	}
	return strings.TrimRight(result.String(), "-")
}

var validTagName = regexp.MustCompile(`^tag:[a-z0-9-]+$`)

func validTailnetTag(tag string) bool {
	return validTagName.MatchString(tag)
}

func writeLocalToken() error {
	var token [32]byte
	if _, err := rand.Read(token[:]); err != nil {
		return fmt.Errorf("generate local API token: %w", err)
	}
	_, err := fmt.Println(base64.RawURLEncoding.EncodeToString(token[:]))
	return err
}
