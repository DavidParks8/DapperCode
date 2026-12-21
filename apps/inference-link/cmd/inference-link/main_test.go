package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"errors"
	"io"
	"log"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

const testHeaderValue = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

func TestValidTailnetTag(t *testing.T) {
	t.Parallel()

	tests := []struct {
		tag   string
		valid bool
	}{
		{tag: "tag:inference-client", valid: true},
		{tag: "tag:model-gateway-1", valid: true},
		{tag: "tag:model_gateway_1", valid: false},
		{tag: "inference-client", valid: false},
		{tag: "tag:InferenceClient", valid: false},
		{tag: "tag:bad tag", valid: false},
		{tag: "", valid: false},
	}
	for _, test := range tests {
		t.Run(test.tag, func(t *testing.T) {
			t.Parallel()
			if got := validTailnetTag(test.tag); got != test.valid {
				t.Fatalf("validTailnetTag(%q) = %t, want %t", test.tag, got, test.valid)
			}
		})
	}
}

func TestDefaultHostnameIsStableSafeAndBounded(t *testing.T) {
	t.Parallel()

	got := defaultHostname()
	if len(got) > 63 {
		t.Fatalf("hostname length = %d, want at most 63", len(got))
	}
	if !strings.HasPrefix(got, "inference-link") {
		t.Fatalf("hostname = %q, too short", got)
	}
	for _, char := range got {
		switch {
		case char >= 'a' && char <= 'z', char >= '0' && char <= '9', char == '-':
		default:
			t.Fatalf("hostname %q contains invalid character %q", got, char)
		}
	}
	if got[len(got)-1] == '-' {
		t.Fatalf("hostname %q has a trailing hyphen", got)
	}
}

func TestSanitizeHostnameFallbacksAndBounds(t *testing.T) {
	tests := []struct {
		name string
		host string
		err  error
		want string
	}{
		{name: "empty hostname", want: "inference-link-client"},
		{name: "hostname error", host: "machine", err: errors.New("unavailable"), want: "inference-link-client"},
		{name: "punctuation", host: "My Workstation!", want: "inference-link-my-workstation"},
		{name: "unicode only", host: "你好", want: "inference-link"},
		{name: "long hostname", host: strings.Repeat("a", 100), want: "inference-link-" + strings.Repeat("a", 40)},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := sanitizeHostname(test.host, test.err); got != test.want {
				t.Fatalf("sanitizeHostname(%q, %v) = %q, want %q", test.host, test.err, got, test.want)
			}
		})
	}
}

func TestParseOptionsRejectsInvalidConfiguration(t *testing.T) {
	const validTarget = "https://gateway.example.ts.net:4000"
	tests := []struct {
		name       string
		args       []string
		targetEnv  string
		credential string
		wantError  string
	}{
		{name: "unknown flag", args: []string{"--unknown"}, targetEnv: validTarget, wantError: "flag provided but not defined"},
		{name: "positional argument", args: []string{"unexpected"}, targetEnv: validTarget, wantError: "unexpected positional arguments"},
		{name: "missing target", credential: testHeaderValue, wantError: "--target or INFERENCE_LINK_TARGET is required"},
		{name: "non-tailnet target", args: []string{"--target", "https://example.com:4000"}, credential: testHeaderValue, wantError: "target host must be"},
		{name: "non-loopback listener", args: []string{"--listen", "0.0.0.0:12345"}, targetEnv: validTarget, credential: testHeaderValue, wantError: "explicit loopback"},
		{name: "zero body cap", args: []string{"--max-request-bytes", "0"}, targetEnv: validTarget, wantError: "must be greater than zero"},
		{name: "zero concurrency cap", args: []string{"--max-concurrent-requests", "0"}, targetEnv: validTarget, wantError: "must be greater than zero"},
		{name: "body cap too high", args: []string{"--max-request-bytes", "16777217"}, targetEnv: validTarget, wantError: "cannot exceed 16 MiB"},
		{name: "concurrency cap too high", args: []string{"--max-concurrent-requests", "9"}, targetEnv: validTarget, wantError: "cannot exceed 8"},
		{name: "invalid tailnet tag", args: []string{"--tailnet-tag", "tag:Invalid"}, targetEnv: validTarget, wantError: "--tailnet-tag must use"},
		{name: "missing local credential", targetEnv: validTarget, wantError: "INFERENCE_LINK_LOCAL_TOKEN must contain"},
		{name: "short local credential", targetEnv: validTarget, credential: "too-short", wantError: "INFERENCE_LINK_LOCAL_TOKEN must contain"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Setenv("INFERENCE_LINK_TARGET", test.targetEnv)
			t.Setenv("INFERENCE_LINK_TAILNET_TAG", "")
			t.Setenv("INFERENCE_LINK_LOCAL_TOKEN", test.credential)
			t.Setenv("INFERENCE_LINK_UPSTREAM_TOKEN", "")
			_, err := parseOptions(test.args)
			if err == nil || !strings.Contains(err.Error(), test.wantError) {
				t.Fatalf("parseOptions(%q) error = %v, want substring %q", test.args, err, test.wantError)
			}
		})
	}
}

func TestParseOptionsAndRunHandleHelpAndValidValues(t *testing.T) {
	t.Setenv("INFERENCE_LINK_TARGET", "https://gateway.example.ts.net:4000")
	t.Setenv("INFERENCE_LINK_TAILNET_TAG", "tag:inference-client")
	t.Setenv("INFERENCE_LINK_LOCAL_TOKEN", testHeaderValue)
	t.Setenv("INFERENCE_LINK_UPSTREAM_TOKEN", "gateway-token")

	if err := run([]string{"-h"}); err != nil {
		t.Fatalf("run with help flag: %v", err)
	}
	options, err := parseOptions([]string{"--listen", "127.0.0.1:0", "--hostname", "unit-test"})
	if err != nil {
		t.Fatalf("parse valid options: %v", err)
	}
	if options.target.Host != "gateway.example.ts.net:4000" || options.listenAddress != "127.0.0.1:0" || options.hostname != "unit-test" {
		t.Fatalf("parsed options = %+v", options)
	}
	if options.tailnetTag != "tag:inference-client" || options.localToken == "" || options.upstreamToken != "gateway-token" {
		t.Fatalf("parsed credentials/tags = %+v", options)
	}
}

func TestRunCLIWritesA32ByteLocalCredential(t *testing.T) {
	var output bytes.Buffer
	if err := runCLI([]string{"generate-local-token"}, &output); err != nil {
		t.Fatalf("run token command: %v", err)
	}
	decoded, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(output.String()))
	if err != nil {
		t.Fatalf("decode generated credential: %v", err)
	}
	if len(decoded) != 32 {
		t.Fatalf("generated credential length = %d bytes, want 32", len(decoded))
	}
}

func TestRunCLIRejectsUnknownFlag(t *testing.T) {
	err := runCLI([]string{"--unknown"}, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "flag provided but not defined") {
		t.Fatalf("unexpected CLI error: %v", err)
	}
}

func TestWriteLocalTokenReportsWriterErrors(t *testing.T) {
	if err := writeLocalToken(failingWriter{}); err == nil {
		t.Fatal("writeLocalToken succeeded with a failing writer")
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) {
	return 0, errors.New("write failed")
}

func TestStateDirectoryIsPerUserAndPreparedPrivate(t *testing.T) {
	root := t.TempDir()
	want := configureTestStateRoot(t, root)
	got, err := resolveStateDirectory()
	if err != nil {
		t.Fatalf("resolve state directory: %v", err)
	}
	if got != want {
		t.Fatalf("state directory = %q, want %q", got, want)
	}
	if err := prepareStateDirectory(got); err != nil {
		t.Fatalf("prepare state directory: %v", err)
	}
	info, err := os.Stat(got)
	if err != nil {
		t.Fatalf("stat prepared state directory: %v", err)
	}
	if !info.IsDir() {
		t.Fatalf("state path is not a directory: %q", got)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm() != 0o700 {
		t.Fatalf("state directory mode = %04o, want 0700", info.Mode().Perm())
	}
}

func TestShutdownSignalsIncludesInterrupt(t *testing.T) {
	signals := shutdownSignals()
	for _, signal := range signals {
		if signal == os.Interrupt {
			return
		}
	}
	t.Fatalf("shutdown signals %v do not include os.Interrupt", signals)
}

func TestSystemRuntimeCreatesConfiguredTailnetNode(t *testing.T) {
	runtime := systemRuntime()
	if runtime.newTailnetNode == nil || runtime.listen == nil || runtime.notify == nil || runtime.logger == nil || runtime.httpLogger == nil {
		t.Fatal("system runtime has an incomplete dependency")
	}
	node, ok := runtime.newTailnetNode(t.TempDir(), "inference-link-test", "tag:inference-client").(*strictTailnetNode)
	if !ok {
		t.Fatal("system runtime did not create a tailnet-only node")
	}
	if node.Hostname != "inference-link-test" || len(node.AdvertiseTags) != 1 || node.AdvertiseTags[0] != "tag:inference-client" {
		t.Fatalf("tailnet node configuration = hostname %q, tags %v", node.Hostname, node.AdvertiseTags)
	}
}

func TestSystemRuntimeListensOnLoopback(t *testing.T) {
	runtime := systemRuntime()
	listener, err := runtime.listen("127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen on loopback: %v", err)
	}
	if err := listener.Close(); err != nil {
		t.Fatalf("close loopback listener: %v", err)
	}
}

func TestSystemRuntimeSignalContextCanBeCanceled(t *testing.T) {
	runtime := systemRuntime()
	ctx, cancel := runtime.notify()
	cancel()
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("signal notification context did not cancel")
	}
}

func TestRunWithRuntimeShutsDownAndClosesResources(t *testing.T) {
	setTestStateRoot(t)
	node := &testTailnetNode{closeErr: errors.New("close failure")}
	var logs bytes.Buffer
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	runtime := appRuntime{
		newTailnetNode: func(string, string, string) tailnetNode { return node },
		listen: func(address string) (net.Listener, error) {
			return (&net.ListenConfig{}).Listen(context.Background(), "tcp", address)
		},
		notify:     func() (context.Context, context.CancelFunc) { return ctx, func() {} },
		logger:     log.New(&logs, "", 0),
		httpLogger: log.New(io.Discard, "", 0),
	}
	options := validAppOptions(t)
	if err := runWithRuntime(options, runtime); err != nil {
		t.Fatalf("run with canceled signal context: %v", err)
	}
	if !node.started || !node.closed {
		t.Fatalf("tailnet node lifecycle: started=%t closed=%t", node.started, node.closed)
	}
	if !strings.Contains(logs.String(), "close tailnet node: close failure") {
		t.Fatalf("close error was not logged: %q", logs.String())
	}
}

func TestRunWithRuntimeReportsTailnetAndListenerFailures(t *testing.T) {
	t.Run("tailnet start", func(t *testing.T) {
		setTestStateRoot(t)
		node := &testTailnetNode{startErr: errors.New("start failure")}
		runtime := testRuntime(node, func(string) (net.Listener, error) {
			t.Fatal("listener created after tailnet start failure")
			return nil, nil
		})
		err := runWithRuntime(validAppOptions(t), runtime)
		if err == nil || !strings.Contains(err.Error(), "start embedded tailnet node") {
			t.Fatalf("run error = %v, want tailnet start failure", err)
		}
	})

	t.Run("listener creation", func(t *testing.T) {
		setTestStateRoot(t)
		node := &testTailnetNode{}
		runtime := testRuntime(node, func(string) (net.Listener, error) {
			return nil, errors.New("listen failure")
		})
		err := runWithRuntime(validAppOptions(t), runtime)
		if err == nil || !strings.Contains(err.Error(), "listen on loopback") {
			t.Fatalf("run error = %v, want listener failure", err)
		}
		if !node.closed {
			t.Fatal("tailnet node was not closed after listener failure")
		}
	})

	t.Run("serve", func(t *testing.T) {
		setTestStateRoot(t)
		node := &testTailnetNode{}
		runtime := testRuntime(node, func(address string) (net.Listener, error) {
			listener, err := (&net.ListenConfig{}).Listen(context.Background(), "tcp", address)
			if err != nil {
				return nil, err
			}
			if err := listener.Close(); err != nil {
				return nil, err
			}
			return listener, nil
		})
		err := runWithRuntime(validAppOptions(t), runtime)
		if err == nil || !strings.Contains(err.Error(), "serve local inference API") {
			t.Fatalf("run error = %v, want serve failure", err)
		}
	})
}

func TestRunRejectsDuplicateBeforeStartingTailnetNode(t *testing.T) {
	stateDir := configureTestStateRoot(t, t.TempDir())
	if err := prepareStateDirectory(stateDir); err != nil {
		t.Fatal(err)
	}
	lock, err := lockStateDirectory(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { closeTailnetResource(lock, log.Default(), "test lock") })
	node := &testTailnetNode{}
	runtime := testRuntime(node, func(string) (net.Listener, error) {
		return nil, errors.New("test listener unavailable")
	})
	options := validAppOptions(t)
	err = runWithRuntime(options, runtime)
	if err == nil || !strings.Contains(err.Error(), "another Inference Link process") || node.started {
		t.Fatalf("duplicate launch: started=%t, err=%v", node.started, err)
	}
	if err := lock.Close(); err != nil {
		t.Fatal(err)
	}
	if err := runWithRuntime(options, runtime); err == nil || !node.started || !node.closed {
		t.Fatalf("launch after release: started=%t, closed=%t, err=%v", node.started, node.closed, err)
	}
}

func TestStateLockReportsUnavailableDirectory(t *testing.T) {
	t.Parallel()
	if _, err := lockStateDirectory(filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Fatal("locking an unavailable state directory succeeded")
	}
}

type testTailnetNode struct {
	startErr error
	closeErr error
	started  bool
	closed   bool
}

func (node *testTailnetNode) Start() error {
	node.started = true
	return node.startErr
}

func (node *testTailnetNode) Close() error {
	node.closed = true
	return node.closeErr
}

func (*testTailnetNode) Dial(context.Context, string, string) (net.Conn, error) {
	return nil, errors.New("test tailnet dialer must not be used")
}

func validAppOptions(t *testing.T) appOptions {
	t.Helper()
	target, err := url.Parse("https://gateway.example.ts.net:4000")
	if err != nil {
		t.Fatal(err)
	}
	return appOptions{
		target:                target,
		listenAddress:         "127.0.0.1:0",
		hostname:              "inference-link-test",
		maxRequestBytes:       defaultMaxBodyBytes,
		maxConcurrentRequests: defaultConcurrency,
		localToken:            testHeaderValue,
	}
}

func setTestStateRoot(t *testing.T) {
	t.Helper()
	configureTestStateRoot(t, t.TempDir())
}

func configureTestStateRoot(t *testing.T, root string) string {
	t.Helper()
	switch runtime.GOOS {
	case "windows":
		t.Setenv("LOCALAPPDATA", root)
		return filepath.Join(root, "DapperCode", "InferenceLink", "tsnet")
	case "darwin", "ios":
		t.Setenv("HOME", root)
		return filepath.Join(root, "Library", "Application Support", "dappercode", "inference-link", "tsnet")
	default:
		t.Setenv("XDG_CONFIG_HOME", root)
		return filepath.Join(root, "dappercode", "inference-link", "tsnet")
	}
}

func testRuntime(node *testTailnetNode, listen func(string) (net.Listener, error)) appRuntime {
	return appRuntime{
		newTailnetNode: func(string, string, string) tailnetNode { return node },
		listen:         listen,
		notify: func() (context.Context, context.CancelFunc) {
			return context.Background(), func() {}
		},
		logger:     log.New(io.Discard, "", 0),
		httpLogger: log.New(io.Discard, "", 0),
	}
}
