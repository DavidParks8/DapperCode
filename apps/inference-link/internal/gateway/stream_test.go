package gateway

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httptrace"
	"net/textproto"
	"testing"
	"time"
)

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
	proxyHandler, ok := handler.(*inferenceHandler)
	if !ok {
		t.Fatal("unexpected handler type")
	}
	transport, ok := proxyHandler.proxy.Transport.(*inferenceTransport)
	if !ok || transport.readIdleTimeout <= 0 {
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

type deadlineRecorder struct {
	*httptest.ResponseRecorder
	deadlines []time.Time
}

func (recorder *deadlineRecorder) SetWriteDeadline(deadline time.Time) error {
	recorder.deadlines = append(recorder.deadlines, deadline)
	return nil
}
