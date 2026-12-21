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

const testHeaderValue = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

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
		LocalToken:            testHeaderValue,
		UpstreamToken:         "upstream-secret",
		MaxRequestBytes:       1024,
		MaxConcurrentRequests: 2,
		Logger:                log.New(io.Discard, "", 0),
	}
	if configOverrides != nil {
		configOverrides(&config)
	}
	upstreamAddress := strings.TrimPrefix(server.URL, "http://")
	handler, err := NewHandler(config, func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, upstreamAddress)
	})
	if err != nil {
		t.Fatal(err)
	}
	return handler, &upstreamRequests
}

func localRequest(method, path string, body io.Reader) *http.Request {
	request := httptest.NewRequestWithContext(context.Background(), method, "http://127.0.0.1:12345"+path, body)
	request.RemoteAddr = "127.0.0.1:54321"
	request.Header.Set("Authorization", "Bearer "+testHeaderValue)
	return request
}

func TestInferenceRequestReplacesLocalTokenAndStreamsCompatibleResponse(t *testing.T) {
	t.Parallel()

	handler, count := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		assertSameValue(t, "upstream path", request.URL.Path, "/v1/chat/completions")
		assertSameValue(t, "upstream host", request.Host, "gateway.example.ts.net:4000")
		assertSameValue(t, "upstream authorization", request.Header.Get("Authorization"), "Bearer upstream-secret")
		assertSameValue(t, "upstream cookie", request.Header.Get("Cookie"), "")
		assertSameValue(t, "upstream local API key", request.Header.Get("X-Api-Key"), "")
		assertSameValue(t, "upstream X-Forwarded-For", request.Header.Get("X-Forwarded-For"), "")
		assertSameValue(t, "upstream Accept", request.Header.Get("Accept"), "text/event-stream")
		assertSameValue(t, "connection-scoped idempotency key", request.Header.Get("Idempotency-Key"), "")
		body, err := io.ReadAll(request.Body)
		if err != nil {
			t.Errorf("read upstream body: %v", err)
			return
		}
		assertSameValue(t, "upstream body", string(body), `{"model":"local-model","messages":[]}`)
		writer.Header().Set("Content-Type", "text/event-stream")
		writer.WriteHeader(http.StatusOK)
		if _, err := io.WriteString(writer, "data: [DONE]\n\n"); err != nil {
			t.Errorf("write upstream completion event: %v", err)
		}
	}), nil)

	request := localRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"model":"local-model","messages":[]}`))
	request.Header.Set("Accept", "text/event-stream")
	request.Header.Set("Connection", "Idempotency-Key")
	request.Header.Set("Idempotency-Key", "local-retry-key")
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Cookie", "session=should-not-forward")
	request.Header.Set("X-Forwarded-For", "203.0.113.1")
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)

	assertSameValue(t, "status", response.Code, http.StatusOK)
	assertSameValue(t, "content type", response.Header().Get("Content-Type"), "text/event-stream")
	assertStringContains(t, "stream response", response.Body.String(), "data: [DONE]")
	assertSameValue(t, "upstream request count", count.Load(), int32(1))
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
	request := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "http://127.0.0.1:12345/v1/models", nil)
	request.RemoteAddr = "127.0.0.1:54321"
	request.Header.Set("X-Api-Key", testHeaderValue)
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
	request := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "http://127.0.0.1:12345/v1beta/models/gemini-2.5-flash:generateContent", strings.NewReader(`{"contents":[]}`))
	request.RemoteAddr = "127.0.0.1:54321"
	request.Header.Set("X-Goog-Api-Key", testHeaderValue)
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
	request.Header.Set("X-Api-Key", testHeaderValue)
	request.Header.Set("X-Goog-Api-Key", testHeaderValue)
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

func TestInferenceHandlerRejectsRequestTrailers(t *testing.T) {
	t.Parallel()

	handler, count := newTestHandler(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("request with forbidden trailers reached upstream")
	}), nil)
	request := localRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{"messages":[]}`))
	request.ContentLength = -1
	request.TransferEncoding = []string{"chunked"}
	request.Trailer = http.Header{
		"Authorization": {"Bearer forbidden-upstream-token"},
		"Cookie":        {"session=forbidden"},
	}
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", response.Code, http.StatusBadRequest)
	}
	if got := count.Load(); got != 0 {
		t.Fatalf("upstream request count = %d, want 0", got)
	}
}

func TestInferenceHandlerStripsSensitiveResponseTrailers(t *testing.T) {
	t.Parallel()

	handler, _ := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Add("Trailer", "Set-Cookie")
		writer.Header().Add("Trailer", "Location")
		writer.Header().Add("Trailer", "X-Usage")
		writer.WriteHeader(http.StatusOK)
		if _, err := io.WriteString(writer, "complete"); err != nil {
			t.Errorf("write upstream response: %v", err)
		}
		writer.Header().Set("Set-Cookie", "session=forbidden")
		writer.Header().Set("Location", "https://untrusted.example")
		writer.Header().Set("X-Usage", "input=1")
	}), nil)
	localServer := httptest.NewServer(handler)
	t.Cleanup(localServer.Close)

	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, localServer.URL+"/v1/models", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+testHeaderValue)
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("send request through local handler: %v", err)
	}
	body, readErr := io.ReadAll(response.Body)
	closeErr := response.Body.Close()
	if readErr != nil {
		t.Fatalf("read response body: %v", readErr)
	}
	if closeErr != nil {
		t.Fatalf("close response body: %v", closeErr)
	}
	if string(body) != "complete" {
		t.Fatalf("response body = %q, want complete", body)
	}
	if got := response.Trailer.Get("Set-Cookie"); got != "" {
		t.Errorf("response forwarded Set-Cookie trailer %q", got)
	}
	if got := response.Trailer.Get("Location"); got != "" {
		t.Errorf("response forwarded Location trailer %q", got)
	}
	if got := response.Trailer.Get("X-Usage"); got != "input=1" {
		t.Errorf("response X-Usage trailer = %q, want input=1", got)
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
	release := func() { releaseOnce.Do(func() { close(releaseUpstream) }) }
	defer release()

	upstream := newStreamingUpstream(t, releaseUpstream)
	localServer := newStreamingLocalServer(t, upstream)
	assertStreamingResponse(t, localServer, release)
	release()
}

func assertStreamingResponse(t *testing.T, localServer *httptest.Server, release func()) {
	t.Helper()
	response := sendStreamingRequest(t, localServer, release)
	defer func() {
		if err := response.Body.Close(); err != nil {
			t.Errorf("close streaming response: %v", err)
		}
	}()
	assertFirstStreamingChunk(t, response, release)
}

func newStreamingUpstream(t *testing.T, releaseUpstream <-chan struct{}) *httptest.Server {
	t.Helper()
	upstream := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Content-Type", "text/event-stream")
		writer.WriteHeader(http.StatusOK)
		flusher, ok := writer.(http.Flusher)
		if !ok {
			t.Error("upstream response writer does not support streaming")
			return
		}
		if _, err := io.WriteString(writer, "data: first\n\n"); err != nil {
			t.Errorf("write first event: %v", err)
		}
		flusher.Flush()
		<-releaseUpstream
		if _, err := io.WriteString(writer, "data: [DONE]\n\n"); err != nil {
			t.Errorf("write completion event: %v", err)
		}
		flusher.Flush()
	}))
	t.Cleanup(upstream.Close)
	return upstream
}

func newStreamingLocalServer(t *testing.T, upstream *httptest.Server) *httptest.Server {
	t.Helper()
	upstreamAddress := strings.TrimPrefix(upstream.URL, "http://")
	target, err := url.Parse("http://gateway.example.ts.net:4000")
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHandler(Config{
		Target:     target,
		LocalToken: testHeaderValue,
		Logger:     log.New(io.Discard, "", 0),
	}, func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, upstreamAddress)
	})
	if err != nil {
		t.Fatal(err)
	}
	localServer := httptest.NewServer(handler)
	t.Cleanup(localServer.Close)
	return localServer
}

func sendStreamingRequest(t *testing.T, localServer *httptest.Server, release func()) *http.Response {
	t.Helper()
	request, err := http.NewRequestWithContext(context.Background(), http.MethodPost, localServer.URL+"/v1/chat/completions", strings.NewReader(`{"stream":true}`))
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+testHeaderValue)
	request.Header.Set("Accept", "text/event-stream")
	responseChannel := make(chan *http.Response, 1)
	errorChannel := make(chan error, 1)
	go func() {
		response, requestErr := http.DefaultClient.Do(request) //nolint:bodyclose // response is returned to the caller for stream assertions.
		if requestErr != nil {
			errorChannel <- requestErr
			return
		}
		responseChannel <- response
	}()
	return awaitStreamingResponse(t, responseChannel, errorChannel, release)
}

func awaitStreamingResponse(t *testing.T, responses <-chan *http.Response, errors <-chan error, release func()) *http.Response {
	t.Helper()
	select {
	case response := <-responses:
		return response
	case err := <-errors:
		t.Fatalf("streaming request failed: %v", err)
	case <-time.After(3 * time.Second):
		release()
		t.Fatal("local client did not receive streaming response headers before upstream completed")
	}
	return nil
}

func assertFirstStreamingChunk(t *testing.T, response *http.Response, release func()) {
	t.Helper()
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
		assertSameValue(t, "first streamed line", firstLine, "data: first\n")
	case err := <-readErrorChannel:
		t.Fatalf("read first streamed line: %v", err)
	case <-time.After(3 * time.Second):
		release()
		t.Fatal("first inference chunk was buffered until upstream completion")
	}
}

func TestNewHandlerValidatesItsTarget(t *testing.T) {
	t.Parallel()

	publicTarget, err := url.Parse("https://example.com:4000")
	if err != nil {
		t.Fatal(err)
	}
	_, err = NewHandler(Config{Target: publicTarget, LocalToken: testHeaderValue}, func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("test dialer must not be used")
	})
	if err == nil {
		t.Fatal("NewHandler accepted a non-tailnet target")
	}
}

func TestNewHandlerRejectsInvalidConfiguration(t *testing.T) {
	t.Parallel()
	target, err := ParseTarget("https://gateway.example.ts.net")
	if err != nil {
		t.Fatal(err)
	}
	dial := func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("test dialer must not be used")
	}
	tests := []struct {
		name   string
		config Config
		dial   DialContextFunc
	}{
		{name: "missing target", config: Config{LocalToken: testHeaderValue}, dial: dial},
		{name: "missing token", config: Config{Target: target}, dial: dial},
		{name: "missing dialer", config: Config{Target: target, LocalToken: testHeaderValue}},
		{name: "body cap too high", config: Config{Target: target, LocalToken: testHeaderValue, MaxRequestBytes: maximumRequestBytes + 1}, dial: dial},
		{name: "concurrency cap too high", config: Config{Target: target, LocalToken: testHeaderValue, MaxConcurrentRequests: maximumConcurrentRequests + 1}, dial: dial},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			if _, err := NewHandler(test.config, test.dial); err == nil {
				t.Fatal("NewHandler accepted invalid configuration")
			}
		})
	}
}

func TestUpstreamDialHasItsOwnDeadline(t *testing.T) {
	t.Parallel()
	dial := boundedUpstreamDial(func(ctx context.Context, _, _ string) (net.Conn, error) {
		if _, hasDeadline := ctx.Deadline(); !hasDeadline {
			return nil, errors.New("dialer received no deadline")
		}
		<-ctx.Done()
		return nil, ctx.Err()
	}, 10*time.Millisecond)
	if _, err := dial(t.Context(), "tcp", "gateway.example.ts.net:443"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("dial error = %v, want deadline exceeded", err)
	}
}

func TestResponseHeaderTimeoutReleasesRequestSlot(t *testing.T) {
	t.Parallel()
	finishUpstream := make(chan struct{})
	defer close(finishUpstream)
	handler, _ := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/v1/chat/completions" {
			<-finishUpstream
			return
		}
		writer.WriteHeader(http.StatusOK)
	}), func(config *Config) { config.MaxConcurrentRequests = 1 })
	proxyHandler, ok := handler.(*inferenceHandler)
	if !ok {
		t.Fatal("unexpected handler type")
	}
	transport, ok := proxyHandler.proxy.Transport.(*inferenceTransport)
	if !ok || transport.ResponseHeaderTimeout <= 0 || transport.TLSHandshakeTimeout <= 0 {
		t.Fatal("the upstream transport must bound header and handshake waits")
	}
	transport.ResponseHeaderTimeout = 100 * time.Millisecond
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	response := httptest.NewRecorder()
	request := localRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(`{}`)).WithContext(ctx)
	handler.ServeHTTP(response, request)
	assertSameValue(t, "timeout response", response.Code, http.StatusBadGateway)
	if ctx.Err() != nil {
		t.Fatal("request deadline elapsed before the upstream header timeout")
	}
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, localRequest(http.MethodGet, "/v1/models", nil))
	assertSameValue(t, "next request", response.Code, http.StatusOK)
}

func TestInferenceHandlerRejectsUnauthorizedRequests(t *testing.T) {
	t.Parallel()

	handler, count := newTestHandler(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("unauthorized request reached upstream")
	}), nil)
	request := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "http://127.0.0.1:12345/v1/models", nil)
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

func TestInferenceHandlerRejectsInvalidRequestMetadata(t *testing.T) {
	t.Parallel()
	handler, count := newTestHandler(t, http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("invalid request reached upstream")
	}), nil)
	tests := []struct {
		name   string
		method string
		path   string
		update func(*http.Request)
		status int
	}{
		{name: "encoded path", method: http.MethodGet, path: "/v1/%6dodels", status: http.StatusNotFound},
		{name: "upgrade", method: http.MethodGet, path: "/v1/models", update: func(r *http.Request) {
			r.Header.Set("Connection", "upgrade")
		}, status: http.StatusBadRequest},
		{name: "GET body", method: http.MethodGet, path: "/v1/models", update: func(r *http.Request) {
			r.ContentLength = 1
		}, status: http.StatusBadRequest},
		{name: "duplicate credential", method: http.MethodGet, path: "/v1/models", update: func(r *http.Request) {
			r.Header.Add("Authorization", "Bearer "+testHeaderValue)
		}, status: http.StatusUnauthorized},
		{name: "unsupported credential scheme", method: http.MethodGet, path: "/v1/models", update: func(r *http.Request) {
			r.Header.Set("Authorization", "Basic "+testHeaderValue)
		}, status: http.StatusUnauthorized},
		{name: "missing Gemini operation", method: http.MethodPost, path: "/v1beta/models/gemini", status: http.StatusNotFound},
		{name: "nested Gemini model", method: http.MethodPost, path: "/v1beta/models/subdir/gemini:countTokens", status: http.StatusNotFound},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			request := localRequest(test.method, test.path, nil)
			if test.update != nil {
				test.update(request)
			}
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			assertSameValue(t, "status", response.Code, test.status)
		})
	}
	t.Cleanup(func() { assertSameValue(t, "upstream request count", count.Load(), int32(0)) })
}

func TestLimitRejectsBusyRequestAndHonorsCancellation(t *testing.T) {
	t.Parallel()
	handler := &inferenceHandler{semaphore: make(chan struct{}, 1)}
	request := localRequest(http.MethodGet, "/v1/models", nil)
	if !handler.acquireRequestSlot(httptest.NewRecorder(), request) {
		t.Fatal("first request was not admitted")
	}
	busy := httptest.NewRecorder()
	if handler.acquireRequestSlot(busy, request) || busy.Code != http.StatusTooManyRequests {
		t.Fatalf("busy request status = %d, want 429", busy.Code)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	canceled := httptest.NewRecorder()
	if handler.acquireRequestSlot(canceled, request.WithContext(ctx)) || canceled.Body.Len() != 0 {
		t.Fatal("canceled request was admitted or received a response")
	}
	<-handler.semaphore
}

func TestInferenceHandlerRejectsUpstreamRedirect(t *testing.T) {
	t.Parallel()
	handler, count := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		http.Redirect(writer, request, "/v1/models", http.StatusTemporaryRedirect)
	}), nil)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, localRequest(http.MethodGet, "/v1/models", nil))
	assertSameValue(t, "status", response.Code, http.StatusBadGateway)
	assertSameValue(t, "location", response.Header().Get("Location"), "")
	assertSameValue(t, "upstream request count", count.Load(), int32(1))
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
		LocalToken:    testHeaderValue,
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
	for _, sensitive := range []string{"private prompt that must not be logged", testHeaderValue, "upstream-secret-for-test"} {
		if strings.Contains(logs.String(), sensitive) {
			t.Fatalf("logs contain sensitive value %q", sensitive)
		}
	}
}

func assertSameValue[T comparable](t *testing.T, label string, got, want T) {
	t.Helper()
	if got != want {
		t.Errorf("%s = %v, want %v", label, got, want)
	}
}

func assertStringContains(t *testing.T, label, got, wantSubstring string) {
	t.Helper()
	if !strings.Contains(got, wantSubstring) {
		t.Errorf("%s = %q, want substring %q", label, got, wantSubstring)
	}
}
