package gateway

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/textproto"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestStalledUpstreamUploadReleasesRequestSlot(t *testing.T) {
	t.Parallel()
	const bodyBytes = 64 << 10
	handler, _ := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.WriteHeader(http.StatusOK)
	}), func(config *Config) {
		config.MaxRequestBytes = bodyBytes
		config.MaxConcurrentRequests = 1
	})
	transport := inferenceTransportForTest(t, handler)
	transport.responseStartTimeout = 250 * time.Millisecond
	acceptUploadHeadersOnly(t, transport, bodyBytes)

	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	response := httptest.NewRecorder()
	request := localRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(strings.Repeat("x", bodyBytes))).WithContext(ctx)
	handler.ServeHTTP(response, request)
	assertSameValue(t, "stalled upload status", response.Code, http.StatusBadGateway)
	if ctx.Err() != nil {
		t.Fatal("the request deadline elapsed before the upstream response-start guard canceled the upload")
	}
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, localRequest(http.MethodGet, "/v1/models", nil))
	assertSameValue(t, "next request status", response.Code, http.StatusOK)
}

func acceptUploadHeadersOnly(t *testing.T, transport *inferenceTransport, bodyBytes int64) {
	t.Helper()
	client, upstream := net.Pipe()
	dial := transport.DialContext
	var first atomic.Bool
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		if first.CompareAndSwap(false, true) {
			return client, nil
		}
		return dial(ctx, network, address)
	}
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		request, err := http.ReadRequest(bufio.NewReader(upstream))
		if err != nil {
			t.Errorf("read upstream request headers: %v", err)
			return
		}
		assertSameValue(t, "upstream content length", request.ContentLength, bodyBytes)
		// Leave the body unread on this in-process pipe until the test closes it.
	}()
	t.Cleanup(func() {
		if err := errors.Join(upstream.Close(), client.Close()); err != nil {
			t.Error(err)
		}
		<-readDone
	})
}

func TestStartedStreamOutlivesResponseStartBudget(t *testing.T) {
	t.Parallel()
	const startBudget = 300 * time.Millisecond
	handler, _ := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("Content-Type", "text/event-stream")
		if _, err := io.WriteString(writer, "data: first\n\n"); err != nil {
			t.Error(err)
			return
		}
		if err := http.NewResponseController(writer).Flush(); err != nil {
			t.Error(err)
			return
		}
		select {
		case <-time.After(2 * startBudget):
			if _, err := io.WriteString(writer, "data: done\n\n"); err != nil {
				t.Error(err)
			}
		case <-request.Context().Done():
			t.Error("an active stream was canceled before it finished")
		}
	}), nil)
	transport := inferenceTransportForTest(t, handler)
	transport.responseStartTimeout = startBudget
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	response := httptest.NewRecorder()
	request := localRequest(http.MethodPost, "/v1/chat/completions", nil).WithContext(ctx)
	handler.ServeHTTP(response, request)
	assertSameValue(t, "SSE response status", response.Code, http.StatusOK)
	assertSameValue(t, "complete stream", response.Body.String(), "data: first\n\ndata: done\n\n")
}

func TestStalledUpstreamBodyReleasesRequestSlot(t *testing.T) {
	t.Parallel()
	finishUpstream := make(chan struct{})
	defer close(finishUpstream)
	handler, _ := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if request.URL.Path == "/v1/models" {
			writer.WriteHeader(http.StatusOK)
			return
		}
		if _, err := io.WriteString(writer, "data: first\n\n"); err != nil {
			t.Errorf("write initial event: %v", err)
			return
		}
		if err := http.NewResponseController(writer).Flush(); err != nil {
			t.Errorf("flush initial event: %v", err)
			return
		}
		<-finishUpstream
	}), func(config *Config) { config.MaxConcurrentRequests = 1 })
	transport := inferenceTransportForTest(t, handler)
	if transport.readIdleTimeout <= 0 {
		t.Fatal("the upstream transport must bound idle body reads")
	}
	transport.readIdleTimeout = 100 * time.Millisecond
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	response := httptest.NewRecorder()
	request := localRequest(http.MethodPost, "/v1/chat/completions", nil).WithContext(ctx)
	handler.ServeHTTP(response, request)
	assertSameValue(t, "first event", response.Body.String(), "data: first\n\n")
	if ctx.Err() != nil {
		t.Fatal("the request deadline elapsed before the stream idle guard canceled the upstream read")
	}
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, localRequest(http.MethodGet, "/v1/models", nil))
	assertSameValue(t, "next request status", response.Code, http.StatusOK)
}

func TestInformationalUpstreamResponseIsNotForwarded(t *testing.T) {
	t.Parallel()
	handler, _ := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Location", "https://example.test")
		writer.WriteHeader(http.StatusEarlyHints)
		writer.WriteHeader(http.StatusOK)
	}), nil)
	localServer := httptest.NewServer(handler)
	t.Cleanup(localServer.Close)
	trace := &httptrace.ClientTrace{Got1xxResponse: func(int, textproto.MIMEHeader) error {
		return errors.New("unexpected informational response")
	}}
	ctx := httptrace.WithClientTrace(t.Context(), trace)
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, localServer.URL+"/v1/models", nil)
	if err != nil {
		t.Fatal(err)
	}
	request.Header.Set("Authorization", "Bearer "+testHeaderValue)
	response, err := localServer.Client().Do(request)
	if err != nil {
		t.Fatal(err)
	}
	if err := response.Body.Close(); err != nil {
		t.Fatal(err)
	}
	assertSameValue(t, "status", response.StatusCode, http.StatusOK)
	assertSameValue(t, "location", response.Header.Get("Location"), "")
}

func TestResponseWriterBoundsEachWriteAndFlush(t *testing.T) {
	t.Parallel()
	underlying := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
	writer := &inferenceResponseWriter{
		ResponseWriter: underlying,
		controller:     http.NewResponseController(underlying),
	}
	if _, err := writer.Write([]byte("data: first\n\n")); err != nil {
		t.Fatal(err)
	}
	if err := writer.FlushError(); err != nil {
		t.Fatal(err)
	}
	assertSameValue(t, "deadline operations", len(underlying.deadlines), 4)
	for index, deadline := range underlying.deadlines {
		assertSameValue(t, "write deadline cleared after each operation", deadline.IsZero(), index%2 == 1)
	}
}

func TestInferenceResponseLeavesFinalWriteDeadline(t *testing.T) {
	t.Parallel()
	handler, _ := newTestHandler(t, http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("Trailer", "X-Usage")
		if _, err := io.WriteString(writer, "data: done\n\n"); err != nil {
			t.Error(err)
		}
		writer.Header().Set("X-Usage", "1")
	}), nil)
	writer := &deadlineRecorder{ResponseRecorder: httptest.NewRecorder()}
	handler.ServeHTTP(writer, localRequest(http.MethodGet, "/v1/models", nil))
	assertSameValue(t, "response status", writer.Code, http.StatusOK)
	assertSameValue(t, "response body", writer.Body.String(), "data: done\n\n")
	assertSameValue(t, "forwarded trailer", writer.Header().Get("X-Usage"), "1")
	if len(writer.deadlines) == 0 || !writer.deadlines[len(writer.deadlines)-1].After(time.Now()) {
		t.Fatal("net/http has no deadline for the final response flush after ServeHTTP returns")
	}
}

func inferenceTransportForTest(t *testing.T, handler http.Handler) *inferenceTransport {
	t.Helper()
	proxyHandler, ok := handler.(*inferenceHandler)
	if !ok {
		t.Fatal("unexpected handler type")
	}
	transport, ok := proxyHandler.proxy.Transport.(*inferenceTransport)
	if !ok {
		t.Fatal("unexpected transport type")
	}
	return transport
}

type deadlineRecorder struct {
	*httptest.ResponseRecorder
	deadlines []time.Time
}

func (recorder *deadlineRecorder) SetWriteDeadline(deadline time.Time) error {
	recorder.deadlines = append(recorder.deadlines, deadline)
	return nil
}
