package gateway

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const testLocalToken = "local-token-which-is-long-enough-123456"

func newTestHandler(t *testing.T, upstream http.Handler, configOverrides func(*Config)) (http.Handler, *atomic.Int32) {
	t.Helper()
	var upstreamRequests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		upstreamRequests.Add(1)
		upstream.ServeHTTP(writer, request)
	}))
	t.Cleanup(server.Close)

	upstreamURL, err := url.Parse("http://gateway.example.ts.net:4000")
	if err != nil {
		t.Fatal(err)
	}
	config := Config{
		Target:                upstreamURL,
		LocalToken:            testLocalToken,
		UpstreamToken:         "upstream-secret",
		MaxRequestBytes:       1024,
		MaxConcurrentRequests: 2,
		Logger:                log.New(io.Discard, "", 0),
	}
	if configOverrides != nil {
		configOverrides(&config)
	}
	upstreamAddress := strings.TrimPrefix(server.URL, "http://")
	handler, err := NewHandler(config, func(ctx context.Context, network, address string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, upstreamAddress)
	})
	if err != nil {
		t.Fatal(err)
	}
	return handler, &upstreamRequests
}

func localRequest(method, path string, body io.Reader) *http.Request {
	request := httptest.NewRequest(method, "http://127.0.0.1:12345"+path, body)
	request.RemoteAddr = "127.0.0.1:54321"
	request.Header.Set("Authorization", "Bearer "+testLocalToken)
	return request
}

func TestInferenceRequestReplacesLocalTokenAndStreamsCompatibleResponse(t *testing.T) {
	t.Parallel()

	handler, count := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/v1/chat/completions" {
			t.Errorf("upstream path = %q", request.URL.Path)
		}
		if got := request.Header.Get("Authorization"); got != "Bearer upstream-secret" {
			t.Errorf("upstream authorization = %q", got)
		}
		if got := request.Header.Get("Cookie"); got != "" {
			t.Errorf("upstream received cookie %q", got)
		}
		if got := request.Header.Get("X-Api-Key"); got != "" {
			t.Errorf("upstream received local API key %q", got)
		}
		if got := request.Header.Get("X-Forwarded-For"); got != "" {
			t.Errorf("upstream received X-Forwarded-For %q", got)
		}
		body, err := io.ReadAll(request.Body)
		if err != nil {
			t.Errorf("read upstream body: %v", err)
		}
		if string(body) != `{"model":"local-model","messages":[]}` {
			t.Errorf("upstream body = %q", body)
		}
		writer.Header().Set("Content-Type", "text/event-stream")
		writer.WriteHeader(http.StatusOK)
		_, _ = io.WriteString(writer, "data: [DONE]\n\n")
	}), nil)

	request := localRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"local-model","messages":[]}`))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Cookie", "session=should-not-forward")
	request.Header.Set("X-Forwarded-For", "203.0.113.1")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
	}
	if got := response.Header().Get("Content-Type"); got != "text/event-stream" {
		t.Fatalf("content type = %q", got)
	}
	if !strings.Contains(response.Body.String(), "data: [DONE]") {
		t.Fatalf("stream response = %q", response.Body.String())
	}
	if got := count.Load(); got != 1 {
		t.Fatalf("upstream request count = %d", got)
	}
}

func TestInferenceRequestCanOmitUpstreamToken(t *testing.T) {
	t.Parallel()

	handler, _ := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if got := request.Header.Get("Authorization"); got != "" {
			t.Errorf("unexpected upstream authorization %q", got)
		}
		writer.WriteHeader(http.StatusOK)
	}), func(config *Config) {
		config.UpstreamToken = ""
	})

	request := localRequest(http.MethodGet, "/v1/models", nil)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, body = %s", response.Code, response.Body.String())
	}
}

func TestInferenceHandlerAcceptsLocalAPIKeyHeader(t *testing.T) {
	t.Parallel()

	handler, _ := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if got := request.Header.Get("Authorization"); got != "Bearer upstream-secret" {
			t.Errorf("upstream authorization = %q", got)
		}
		if got := request.Header.Get("X-Api-Key"); got != "" {
			t.Errorf("upstream received local API key %q", got)
		}
		writer.WriteHeader(http.StatusOK)
	}), nil)
	request := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:12345/v1/models", nil)
	request.RemoteAddr = "127.0.0.1:54321"
	request.Header.Set("X-Api-Key", testLocalToken)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusOK)
	}
}

func TestInferenceHandlerAcceptsGeminiLocalAPIKeyHeader(t *testing.T) {
	t.Parallel()

	handler, _ := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if got := request.Header.Get("Authorization"); got != "Bearer upstream-secret" {
			t.Errorf("upstream authorization = %q", got)
		}
		if got := request.Header.Get("X-Goog-Api-Key"); got != "" {
			t.Errorf("upstream received local Google API key %q", got)
		}
		writer.WriteHeader(http.StatusOK)
	}), nil)
	request := httptest.NewRequest(http.MethodPost, "http://127.0.0.1:12345/v1beta/models/gemini-2.5-flash:generateContent", strings.NewReader(`{"contents":[]}`))
	request.RemoteAddr = "127.0.0.1:54321"
	request.Header.Set("X-Goog-Api-Key", testLocalToken)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusOK)
	}
}

func TestInferenceHandlerRejectsTwoLocalCredentialHeaders(t *testing.T) {
	t.Parallel()

	handler, count := newTestHandler(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("request with ambiguous credentials reached upstream")
	}), nil)
	request := localRequest(http.MethodGet, "/v1/models", nil)
	request.Header.Set("X-Api-Key", testLocalToken)
	request.Header.Set("X-Goog-Api-Key", testLocalToken)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusUnauthorized)
	}
	if got := count.Load(); got != 0 {
		t.Fatalf("upstream request count = %d, want 0", got)
	}
}

func TestInferenceHandlerRejectsQueryParametersExceptGeminiSSE(t *testing.T) {
	t.Parallel()

	handler, count := newTestHandler(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("query credential request reached upstream")
	}), nil)
	for _, rawQuery := range []string{
		"key=provider-secret",
		"key=provider-secret;ignored",
		"x=%zz",
		"%zz",
	} {
		request := localRequest(http.MethodGet, "/v1/models?"+rawQuery, nil)
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, request)
		if response.Code != http.StatusBadRequest {
			t.Errorf("query %q status = %d, want %d", rawQuery, response.Code, http.StatusBadRequest)
		}
	}
	if got := count.Load(); got != 0 {
		t.Fatalf("upstream request count = %d, want 0", got)
	}

	if !allowedQuery("/v1beta/models/gemini-2.5-flash:streamGenerateContent", "alt=sse") {
		t.Fatal("Gemini stream's required alt=sse query parameter was rejected")
	}
	for _, rawQuery := range []string{
		"key=secret",
		"alt=%73se",
		"alt=sse;key=secret",
		"alt=sse&x=%zz",
	} {
		if allowedQuery("/v1beta/models/gemini-2.5-flash:streamGenerateContent", rawQuery) {
			t.Errorf("unapproved raw query %q was allowed", rawQuery)
		}
	}
	if allowedQuery("/v1/models", "key=secret") {
		t.Fatal("model-list credential query parameter was allowed")
	}
}

func TestInferenceHandlerSupportsGeminiInferenceRoutesOnly(t *testing.T) {
	t.Parallel()

	handler, count := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path != "/v1beta/models/gemini-2.5-flash:streamGenerateContent" {
			t.Errorf("upstream path = %q", request.URL.Path)
		}
		if request.URL.RawQuery != "alt=sse" {
			t.Errorf("upstream query = %q, want alt=sse", request.URL.RawQuery)
		}
		writer.WriteHeader(http.StatusOK)
	}), nil)
	request := localRequest(http.MethodPost, "/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse", strings.NewReader(`{"contents":[]}`))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d, body = %s", response.Code, http.StatusOK, response.Body.String())
	}
	if got := count.Load(); got != 1 {
		t.Fatalf("upstream request count = %d, want 1", got)
	}

	badRequest := localRequest(http.MethodPost, "/v1beta/models/gemini-2.5-flash:deleteModel", nil)
	badResponse := httptest.NewRecorder()
	handler.ServeHTTP(badResponse, badRequest)
	if badResponse.Code != http.StatusNotFound {
		t.Fatalf("unsupported Gemini operation status = %d, want %d", badResponse.Code, http.StatusNotFound)
	}
}

func TestInferenceHandlerFlushesStreamingResponses(t *testing.T) {
	t.Parallel()

	releaseUpstream := make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(releaseUpstream) })

	upstream := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Type", "text/event-stream")
		writer.WriteHeader(http.StatusOK)
		flusher, ok := writer.(http.Flusher)
		if !ok {
			t.Error("upstream response writer does not support streaming")
			return
		}
		_, _ = io.WriteString(writer, "data: first\n\n")
		flusher.Flush()
		<-releaseUpstream
		_, _ = io.WriteString(writer, "data: [DONE]\n\n")
		flusher.Flush()
	}))
	t.Cleanup(upstream.Close)

	upstreamAddress := strings.TrimPrefix(upstream.URL, "http://")
	target, err := url.Parse("http://gateway.example.ts.net:4000")
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHandler(Config{
		Target:     target,
		LocalToken: testLocalToken,
		Logger:     log.New(io.Discard, "", 0),
	}, func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, upstreamAddress)
	})
	if err != nil {
		t.Fatal(err)
	}
	localServer := httptest.NewServer(handler)
	t.Cleanup(localServer.Close)

	request, err := http.NewRequest(http.MethodPost, localServer.URL+"/v1/chat/completions", strings.NewReader(`{"stream":true}`))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+testLocalToken)
	request.Header.Set("Accept", "text/event-stream")
	responseChannel := make(chan *http.Response, 1)
	errorChannel := make(chan error, 1)
	go func() {
		response, requestErr := http.DefaultClient.Do(request)
		if requestErr != nil {
			errorChannel <- requestErr
			return
		}
		responseChannel <- response
	}()

	var response *http.Response
	select {
	case response = <-responseChannel:
	case err := <-errorChannel:
		t.Fatalf("streaming request failed: %v", err)
	case <-time.After(3 * time.Second):
		releaseOnce.Do(func() { close(releaseUpstream) })
		t.Fatal("local client did not receive streaming response headers before upstream completed")
	}
	defer response.Body.Close()

	firstLineChannel := make(chan string, 1)
	readErrorChannel := make(chan error, 1)
	go func() {
		firstLine, readErr := bufio.NewReader(response.Body).ReadString('\n')
		if readErr != nil {
			readErrorChannel <- readErr
			return
		}
		firstLineChannel <- firstLine
	}()
	select {
	case firstLine := <-firstLineChannel:
		if firstLine != "data: first\n" {
			t.Fatalf("first streamed line = %q", firstLine)
		}
	case err := <-readErrorChannel:
		t.Fatalf("read first streamed line: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("first inference chunk was buffered until upstream completion")
	}
	releaseOnce.Do(func() { close(releaseUpstream) })
}

func TestNewHandlerValidatesItsTarget(t *testing.T) {
	t.Parallel()

	publicTarget, err := url.Parse("https://example.com:4000")
	if err != nil {
		t.Fatal(err)
	}
	_, err = NewHandler(Config{Target: publicTarget, LocalToken: testLocalToken}, func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("test dialer must not be used")
	})
	if err == nil {
		t.Fatal("NewHandler accepted a non-tailnet target")
	}
}

func TestInferenceHandlerRejectsUnauthorizedRequests(t *testing.T) {
	t.Parallel()

	handler, count := newTestHandler(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("unauthorized request reached upstream")
	}), nil)
	request := httptest.NewRequest(http.MethodGet, "http://127.0.0.1:12345/v1/models", nil)
	request.RemoteAddr = "127.0.0.1:54321"
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusUnauthorized {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusUnauthorized)
	}
	if got := count.Load(); got != 0 {
		t.Fatalf("upstream request count = %d, want 0", got)
	}
}

func TestInferenceHandlerRestrictsRoutesAndMethods(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name   string
		method string
		path   string
		status int
	}{
		{name: "unknown path", method: http.MethodGet, path: "/admin/config", status: http.StatusNotFound},
		{name: "unsupported inference path", method: http.MethodPost, path: "/v1/audio/speech", status: http.StatusNotFound},
		{name: "wrong method", method: http.MethodPost, path: "/v1/models", status: http.StatusMethodNotAllowed},
		{name: "trailing slash", method: http.MethodPost, path: "/v1/chat/completions/", status: http.StatusNotFound},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			handler, count := newTestHandler(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
				t.Error("disallowed request reached upstream")
			}), nil)
			request := localRequest(test.method, test.path, nil)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != test.status {
				t.Fatalf("status = %d, want %d", response.Code, test.status)
			}
			if got := count.Load(); got != 0 {
				t.Fatalf("upstream request count = %d, want 0", got)
			}
		})
	}
}

func TestInferenceHandlerRejectsNonLoopbackAndBrowserRequests(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name       string
		remoteAddr string
		host       string
		origin     string
	}{
		{name: "remote source", remoteAddr: "192.168.1.8:54321", host: "127.0.0.1:12345"},
		{name: "non-loopback host header", remoteAddr: "127.0.0.1:54321", host: "gateway.example.ts.net:12345"},
		{name: "browser origin", remoteAddr: "127.0.0.1:54321", host: "127.0.0.1:12345", origin: "https://untrusted.example"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			handler, count := newTestHandler(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
				t.Error("disallowed request reached upstream")
			}), nil)
			request := localRequest(http.MethodGet, "/v1/models", nil)
			request.RemoteAddr = test.remoteAddr
			request.Host = test.host
			if test.origin != "" {
				request.Header.Set("Origin", test.origin)
			}
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if response.Code != http.StatusForbidden {
				t.Fatalf("status = %d, want %d", response.Code, http.StatusForbidden)
			}
			if got := count.Load(); got != 0 {
				t.Fatalf("upstream request count = %d, want 0", got)
			}
		})
	}
}

func TestInferenceHandlerRejectsOversizedRequest(t *testing.T) {
	t.Parallel()

	handler, count := newTestHandler(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("oversized request reached upstream")
	}), func(config *Config) {
		config.MaxRequestBytes = 8
	})
	request := localRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader("123456789"))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusRequestEntityTooLarge)
	}
	if got := count.Load(); got != 0 {
		t.Fatalf("upstream request count = %d, want 0", got)
	}
}

func TestInferenceHandlerDoesNotLogPromptsOrCredentials(t *testing.T) {
	t.Parallel()

	var logs bytes.Buffer
	target, err := url.Parse("https://gateway.example.ts.net:4000")
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHandler(Config{
		Target:        target,
		LocalToken:    testLocalToken,
		UpstreamToken: "upstream-secret-for-test",
		Logger:        log.New(&logs, "", 0),
	}, func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("test dial failure")
	})
	if err != nil {
		t.Fatal(err)
	}
	request := localRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader("private prompt that must not be logged"))
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusBadGateway)
	}
	for _, sensitive := range []string{"private prompt that must not be logged", testLocalToken, "upstream-secret-for-test"} {
		if strings.Contains(logs.String(), sensitive) {
			t.Fatalf("logs contain sensitive value %q", sensitive)
		}
	}
}
