package gateway

import (
	"context"
	"errors"
	"io"
	"net/http"
	"time"
)

type inferenceTransport struct {
	*http.Transport
	responseStartTimeout time.Duration
	readIdleTimeout      time.Duration
}

var errUpstreamResponseStartTimeout = errors.New("timed out waiting for the inference gateway to start its response")

func (transport *inferenceTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	ctx, cancel := context.WithCancel(request.Context())
	// Stop this timer after headers arrive. A deadline on ctx itself would
	// remain in effect during a healthy, long-running inference stream.
	timer := time.AfterFunc(transport.responseStartTimeout, cancel)
	response, err := transport.Transport.RoundTrip(request.WithContext(ctx))
	if !timer.Stop() {
		cancel()
		if response != nil {
			return nil, errors.Join(errUpstreamResponseStartTimeout, response.Body.Close())
		}
		return nil, errUpstreamResponseStartTimeout
	}
	if err != nil {
		cancel()
		return nil, err
	}
	response.Body = &inferenceResponseBody{
		ReadCloser:      response.Body,
		response:        response,
		cancel:          cancel,
		readIdleTimeout: transport.readIdleTimeout,
	}
	return response, nil
}

type inferenceResponseBody struct {
	io.ReadCloser
	response        *http.Response
	cancel          context.CancelFunc
	readIdleTimeout time.Duration
}

func (body *inferenceResponseBody) Read(buffer []byte) (int, error) {
	// Cancel the request if this read stalls. A successful read gets a fresh
	// window on the next call, so active streams have no total time limit.
	timer := time.AfterFunc(body.readIdleTimeout, body.cancel)
	defer timer.Stop()
	read, err := body.ReadCloser.Read(buffer)
	if errors.Is(err, io.EOF) {
		body.response.Trailer.Del("Set-Cookie")
		body.response.Trailer.Del("Location")
	}
	return read, err
}

func (body *inferenceResponseBody) Close() error {
	defer body.cancel()
	return body.ReadCloser.Close()
}

type inferenceResponseWriter struct {
	http.ResponseWriter
	controller *http.ResponseController
}

func (writer *inferenceResponseWriter) WriteHeader(status int) {
	// ReverseProxy forwards informational responses before its normal header filter.
	if status >= http.StatusOK {
		writer.ResponseWriter.WriteHeader(status)
	}
}

func (writer *inferenceResponseWriter) Write(data []byte) (int, error) {
	if err := writer.setWriteDeadline(time.Now().Add(localWriteTimeout)); err != nil {
		return 0, err
	}
	written, err := writer.ResponseWriter.Write(data)
	return written, errors.Join(err, writer.setWriteDeadline(time.Time{}))
}

func (writer *inferenceResponseWriter) FlushError() error {
	if err := writer.setWriteDeadline(time.Now().Add(localWriteTimeout)); err != nil {
		return err
	}
	return errors.Join(writer.controller.Flush(), writer.setWriteDeadline(time.Time{}))
}

func (writer *inferenceResponseWriter) setWriteDeadline(deadline time.Time) error {
	err := writer.controller.SetWriteDeadline(deadline)
	if errors.Is(err, http.ErrNotSupported) {
		return nil
	}
	return err
}
