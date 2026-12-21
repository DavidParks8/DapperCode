// Package main runs the DapperCode Inference Link client.
package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/DavidParks8/DapperCode/apps/inference-link/internal/gateway"
	"github.com/gofrs/flock"
	"tailscale.com/logtail"
	"tailscale.com/tsnet"
)

const (
	defaultListenAddress = "127.0.0.1:12345"
	defaultMaxBodyBytes  = 16 << 20
	defaultConcurrency   = 8
)

type appOptions struct {
	target                *url.URL
	listenAddress         string
	hostname              string
	maxRequestBytes       int64
	maxConcurrentRequests int
	tailnetTag            string
	localToken            string
	upstreamToken         string
}

type tailnetNode interface {
	Start() error
	Close() error
	Dial(context.Context, string, string) (net.Conn, error)
}

type appRuntime struct {
	newTailnetNode func(stateDir, hostname, tailnetTag string) tailnetNode
	listen         func(address string) (net.Listener, error)
	notify         func() (context.Context, context.CancelFunc)
	logger         *log.Logger
	httpLogger     *log.Logger
}

func main() {
	if err := runCLI(os.Args[1:], os.Stdout); err != nil {
		log.Printf("inference-link: %v", err)
		os.Exit(1)
	}
}

func runCLI(args []string, output io.Writer) error {
	if len(args) == 1 && args[0] == "generate-local-token" {
		return writeLocalToken(output)
	}
	return run(args)
}

func run(args []string) error {
	options, err := parseOptions(args)
	if errors.Is(err, flag.ErrHelp) {
		return nil
	}
	if err != nil {
		return err
	}
	return runWithRuntime(options, systemRuntime())
}

func parseOptions(args []string) (appOptions, error) {
	flags := flag.NewFlagSet("inference-link", flag.ContinueOnError)
	flags.SetOutput(os.Stderr)
	targetValue := flags.String("target", os.Getenv("INFERENCE_LINK_TARGET"), "tailnet Agentgateway URL, for example https://gateway.example.ts.net:4000")
	listenAddress := flags.String("listen", defaultListenAddress, "local API listen address (must be loopback)")
	hostname := flags.String("hostname", defaultHostname(), "hostname for this app-specific tailnet node")
	maxBodyBytes := flags.Int64("max-request-bytes", defaultMaxBodyBytes, "maximum inference request body size")
	maxConcurrent := flags.Int("max-concurrent-requests", defaultConcurrency, "maximum in-flight inference requests")
	tailnetTag := flags.String("tailnet-tag", os.Getenv("INFERENCE_LINK_TAILNET_TAG"), "optional admin-approved Tailscale tag for this app node")
	if err := flags.Parse(args); err != nil {
		return appOptions{}, err
	}
	if flags.NArg() != 0 {
		return appOptions{}, errors.New("unexpected positional arguments; see --help")
	}

	if *targetValue == "" {
		return appOptions{}, errors.New("--target or INFERENCE_LINK_TARGET is required")
	}
	target, err := gateway.ParseTarget(*targetValue)
	if err != nil {
		return appOptions{}, err
	}
	options := appOptions{
		target:                target,
		listenAddress:         *listenAddress,
		hostname:              *hostname,
		maxRequestBytes:       *maxBodyBytes,
		maxConcurrentRequests: *maxConcurrent,
		tailnetTag:            *tailnetTag,
		localToken:            os.Getenv("INFERENCE_LINK_LOCAL_TOKEN"),
		upstreamToken:         os.Getenv("INFERENCE_LINK_UPSTREAM_TOKEN"),
	}
	if err := validateOptions(options); err != nil {
		return appOptions{}, err
	}
	return options, nil
}

func validateOptions(options appOptions) error {
	if err := gateway.ValidateLoopbackListenAddress(options.listenAddress); err != nil {
		return err
	}
	if err := validateRequestLimits(options.maxRequestBytes, options.maxConcurrentRequests); err != nil {
		return err
	}
	if options.tailnetTag != "" && !validTailnetTag(options.tailnetTag) {
		return errors.New("--tailnet-tag must use the form tag:name with lowercase letters, numbers, or hyphens")
	}
	if len(options.localToken) < 32 {
		return errors.New("INFERENCE_LINK_LOCAL_TOKEN must contain at least 32 characters; generate one with `inference-link generate-local-token`")
	}
	return nil
}

func validateRequestLimits(maxRequestBytes int64, maxConcurrentRequests int) error {
	if maxRequestBytes <= 0 {
		return errors.New("--max-request-bytes must be greater than zero")
	}
	if maxConcurrentRequests <= 0 {
		return errors.New("--max-concurrent-requests must be greater than zero")
	}
	if maxRequestBytes > defaultMaxBodyBytes {
		return errors.New("--max-request-bytes cannot exceed 16 MiB")
	}
	if maxConcurrentRequests > defaultConcurrency {
		return errors.New("--max-concurrent-requests cannot exceed 8")
	}
	return nil
}

func runWithRuntime(options appOptions, runtime appRuntime) error {
	stateDir, err := resolveStateDirectory()
	if err != nil {
		return err
	}
	if err := prepareStateDirectory(stateDir); err != nil {
		return fmt.Errorf("create private tailnet state directory: %w", err)
	}
	lock, err := lockStateDirectory(stateDir)
	if err != nil {
		return err
	}
	defer closeTailnetResource(lock, runtime.logger, "tailnet state lock")

	node := runtime.newTailnetNode(stateDir, options.hostname, options.tailnetTag)
	if err := node.Start(); err != nil {
		return fmt.Errorf("start embedded tailnet node: %w", err)
	}
	defer closeTailnetResource(node, runtime.logger, "tailnet node")
	return serveLocalAPI(options, node, runtime)
}

func lockStateDirectory(stateDir string) (*flock.Flock, error) {
	lock := flock.New(filepath.Join(stateDir, "inference-link.lock"))
	locked, err := lock.TryLock()
	if err != nil {
		return nil, fmt.Errorf("lock tailnet state directory: %w", err)
	}
	if !locked {
		return nil, errors.New("another Inference Link process is using this tailnet state directory")
	}
	return lock, nil
}

func closeTailnetResource(resource io.Closer, logger *log.Logger, name string) {
	if err := resource.Close(); err != nil {
		logger.Printf("inference-link: close %s: %v", name, err)
	}
}

func serveLocalAPI(options appOptions, node tailnetNode, runtime appRuntime) error {
	handler, err := gateway.NewHandler(gateway.Config{
		Target:                options.target,
		LocalToken:            options.localToken,
		UpstreamToken:         options.upstreamToken,
		MaxRequestBytes:       options.maxRequestBytes,
		MaxConcurrentRequests: options.maxConcurrentRequests,
		Logger:                runtime.logger,
	}, node.Dial)
	if err != nil {
		return fmt.Errorf("configure inference API: %w", err)
	}

	listener, err := runtime.listen(options.listenAddress)
	if err != nil {
		return fmt.Errorf("listen on loopback: %w", err)
	}
	defer closeLocalListener(listener, runtime.logger)

	server := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       45 * time.Second,
		IdleTimeout:       2 * time.Minute,
		MaxHeaderBytes:    64 << 10,
		ErrorLog:          runtime.httpLogger,
	}

	ctx, stop := runtime.notify()
	defer stop()

	runtime.logger.Printf("inference-link listening at http://%s/v1", listener.Addr())
	runtime.logger.Printf("inference target configured (scheme=%s)", options.target.Scheme)
	runtime.logger.Printf("inference request and response bodies are not logged")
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

func closeLocalListener(listener net.Listener, logger *log.Logger) {
	if err := listener.Close(); err != nil && !errors.Is(err, net.ErrClosed) {
		logger.Printf("inference-link: close local listener: %v", err)
	}
}

func systemRuntime() appRuntime {
	return appRuntime{
		newTailnetNode: func(stateDir, hostname, tailnetTag string) tailnetNode {
			// This is an app-specific tailnet node. It never creates a system tunnel,
			// interface, route, or tailnet listener for the inference API. tsnet still
			// uses its own transport sockets for direct and relayed tailnet traffic.
			// The build tag also removes logtail support from the Tailscale dependency.
			logtail.Disable()
			node := &tsnet.Server{Dir: stateDir, Hostname: hostname, UserLogf: log.Printf}
			if tailnetTag != "" {
				node.AdvertiseTags = []string{tailnetTag}
			}
			return &strictTailnetNode{Server: node}
		},
		listen: func(address string) (net.Listener, error) {
			return (&net.ListenConfig{}).Listen(context.Background(), "tcp", address)
		},
		notify: func() (context.Context, context.CancelFunc) {
			return signal.NotifyContext(context.Background(), shutdownSignals()...)
		},
		logger:     log.Default(),
		httpLogger: log.New(os.Stderr, "inference-link-http: ", log.LstdFlags),
	}
}

func defaultHostname() string {
	name, err := os.Hostname()
	return sanitizeHostname(name, err)
}

func sanitizeHostname(name string, err error) string {
	if err != nil || name == "" {
		return "inference-link-client"
	}
	return normalizeHostname(name)
}

func normalizeHostname(name string) string {
	var result strings.Builder
	result.WriteString("inference-link-")
	lastHyphen := false
	for _, char := range strings.ToLower(name) {
		if result.Len() >= 55 {
			break
		}
		lastHyphen = appendHostnameCharacter(&result, lastHyphen, char)
	}
	return strings.TrimRight(result.String(), "-")
}

func appendHostnameCharacter(result *strings.Builder, lastHyphen bool, char rune) bool {
	if isHostnameAlphaNumeric(char) {
		result.WriteRune(char)
		return false
	}
	if lastHyphen || result.Len() <= len("inference-link-") {
		return lastHyphen
	}
	result.WriteByte('-')
	return true
}

func isHostnameAlphaNumeric(char rune) bool {
	return (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9')
}

var validTagName = regexp.MustCompile(`^tag:[a-z0-9-]+$`)

func validTailnetTag(tag string) bool {
	return validTagName.MatchString(tag)
}

func writeLocalToken(output io.Writer) error {
	var token [32]byte
	if _, err := rand.Read(token[:]); err != nil {
		return fmt.Errorf("generate local API token: %w", err)
	}
	_, err := fmt.Fprintln(output, base64.RawURLEncoding.EncodeToString(token[:]))
	return err
}
