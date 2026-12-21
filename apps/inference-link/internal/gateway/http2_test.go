package gateway

import (
	"context"
	"crypto/x509"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestHTTP2TransportReplacesConnectionAfterStalledWrite(t *testing.T) {
	t.Parallel()
	firstConnection := make(chan *stallableHTTP2Conn, 1)
	handler := newHTTP2TestHandler(t, firstConnection)
	transport := inferenceTransportForTest(t, handler)
	if transport.HTTP2 != nil && transport.HTTP2.WriteByteTimeout > 0 {
		transport.HTTP2.WriteByteTimeout = 250 * time.Millisecond
	}
	assertHealthyHTTP2Request(t, handler)
	connection := <-firstConnection
	t.Cleanup(func() {
		if err := connection.Close(); err != nil {
			t.Error(err)
		}
	})

	connection.blockWrites.Store(true)
	transport.responseStartTimeout = 100 * time.Millisecond
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	request := localRequest(http.MethodPost, "/v1/chat/completions", strings.NewReader(strings.Repeat("x", 64<<10))).WithContext(ctx)
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	assertSameValue(t, "stalled upload status", response.Code, http.StatusBadGateway)
	if !connection.writeBlocked.Load() {
		t.Fatal("the pooled HTTP/2 socket never attempted a blocked write")
	}
	select {
	case <-connection.closed:
	case <-ctx.Done():
		t.Fatal("the HTTP/2 socket remained open after the stalled upload")
	}

	transport.responseStartTimeout = upstreamResponseStartTimeout
	assertHealthyHTTP2Request(t, handler)
}

func newHTTP2TestHandler(t *testing.T, firstConnection chan<- *stallableHTTP2Conn) http.Handler {
	t.Helper()
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		writer.Header().Set("X-Test-Upstream-Protocol", request.Proto)
		writer.WriteHeader(http.StatusOK)
	}))
	upstream.EnableHTTP2 = true
	upstream.StartTLS()
	t.Cleanup(upstream.Close)
	address := upstream.Listener.Addr().String()

	target, err := ParseTarget("https://gateway.example.ts.net:4000")
	if err != nil {
		t.Fatal(err)
	}
	var first atomic.Bool
	handler, err := NewHandler(Config{
		Target:                target,
		LocalToken:            testHeaderValue,
		MaxConcurrentRequests: 1,
		Logger:                log.New(io.Discard, "", 0),
	}, func(ctx context.Context, network, _ string) (net.Conn, error) {
		connection, err := (&net.Dialer{}).DialContext(ctx, network, address)
		if err != nil || !first.CompareAndSwap(false, true) {
			return connection, err
		}
		writer, reader := net.Pipe()
		stallable := &stallableHTTP2Conn{
			Conn: connection, stalledWriter: writer, stalledPeer: reader, closed: make(chan struct{}),
		}
		firstConnection <- stallable
		return stallable, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	transport := inferenceTransportForTest(t, handler)
	transport.TLSClientConfig.RootCAs = x509.NewCertPool()
	transport.TLSClientConfig.RootCAs.AddCert(upstream.Certificate())
	transport.TLSClientConfig.ServerName = "example.com" // Name on the httptest certificate.
	t.Cleanup(transport.CloseIdleConnections)
	return handler
}

func assertHealthyHTTP2Request(t *testing.T, handler http.Handler) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, localRequest(http.MethodGet, "/v1/models", nil).WithContext(ctx))
	if response.Code != http.StatusOK || response.Header().Get("X-Test-Upstream-Protocol") != "HTTP/2.0" {
		t.Fatalf("expected a healthy HTTP/2 request, got status %d and protocol %q", response.Code, response.Header().Get("X-Test-Upstream-Protocol"))
	}
}

type stallableHTTP2Conn struct {
	net.Conn
	stalledWriter net.Conn
	stalledPeer   net.Conn
	blockWrites   atomic.Bool
	writeBlocked  atomic.Bool
	closeOnce     sync.Once
	closed        chan struct{}
}

func (connection *stallableHTTP2Conn) Write(data []byte) (int, error) {
	if connection.blockWrites.Load() {
		connection.writeBlocked.Store(true)
		// The in-process pipe's peer never reads, so only a deadline or close releases this write.
		return connection.stalledWriter.Write(data)
	}
	return connection.Conn.Write(data)
}

func (connection *stallableHTTP2Conn) SetWriteDeadline(deadline time.Time) error {
	return errors.Join(connection.Conn.SetWriteDeadline(deadline), connection.stalledWriter.SetWriteDeadline(deadline))
}

func (connection *stallableHTTP2Conn) Close() error {
	var err error
	connection.closeOnce.Do(func() {
		err = errors.Join(connection.Conn.Close(), connection.stalledWriter.Close(), connection.stalledPeer.Close())
		close(connection.closed)
	})
	return err
}
