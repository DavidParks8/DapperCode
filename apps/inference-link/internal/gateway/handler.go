// Package gateway provides the fixed-target, inference-only local API handler.
package gateway

import (
	"bytes"
	"context"
	"crypto/subtle"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/textproto"
	"net/url"
	"strings"
	"time"
)

const (
	defaultMaxRequestBytes        int64 = 16 << 20
	defaultMaxConcurrentRequests        = 8
	maximumRequestBytes           int64 = defaultMaxRequestBytes
	maximumConcurrentRequests           = defaultMaxConcurrentRequests
	upstreamDialTimeout                 = 15 * time.Second
	upstreamTLSHandshakeTimeout         = 10 * time.Second
	upstreamResponseHeaderTimeout       = 2 * time.Minute
	// This total budget also covers time spent sending the request before the
	// transport starts its response-header timer.
	upstreamResponseStartTimeout = upstreamDialTimeout + upstreamTLSHandshakeTimeout + 45*time.Second + upstreamResponseHeaderTimeout
	upstreamReadIdleTimeout      = 2 * time.Minute
	upstreamHTTP2WriteTimeout    = 30 * time.Second
	localWriteTimeout            = 30 * time.Second
)

var allowedInferenceRoutes = map[string]map[string]struct{}{
	"/v1/models": {
		http.MethodGet: {},
	},
	"/v1/chat/completions": {
		http.MethodPost: {},
	},
	"/v1/completions": {
		http.MethodPost: {},
	},
	"/v1/responses": {
		http.MethodPost: {},
	},
	"/v1/embeddings": {
		http.MethodPost: {},
	},
	"/v1/messages": {
		http.MethodPost: {},
	},
	"/v1/messages/count_tokens": {
		http.MethodPost: {},
	},
}

// DialContextFunc matches the context-aware dialer required by the gateway transport.
type DialContextFunc func(ctx context.Context, network, address string) (net.Conn, error)

// Config contains the fixed target and security limits for the inference handler.
type Config struct {
	Target                *url.URL
	LocalToken            string
	UpstreamToken         string
	MaxRequestBytes       int64
	MaxConcurrentRequests int
	Logger                *log.Logger
}

// NewHandler creates a loopback inference proxy restricted to the configured tailnet target.
func NewHandler(config Config, dialContext DialContextFunc) (http.Handler, error) {
	config, err := normalizeConfig(config, dialContext)
	if err != nil {
		return nil, err
	}
	return &inferenceHandler{
		config:    config,
		proxy:     newInferenceReverseProxy(config, dialContext),
		semaphore: make(chan struct{}, config.MaxConcurrentRequests),
	}, nil
}

func normalizeConfig(config Config, dialContext DialContextFunc) (Config, error) {
	if config.Target == nil {
		return Config{}, errors.New("tailnet Agentgateway target is required")
	}
	validatedTarget, err := ParseTarget(config.Target.String())
	if err != nil {
		return Config{}, err
	}
	config.Target = validatedTarget
	if len(config.LocalToken) < 32 {
		return Config{}, errors.New("local API token must contain at least 32 characters")
	}
	if dialContext == nil {
		return Config{}, errors.New("tailnet dialer is required")
	}
	if err := normalizeRequestLimits(&config); err != nil {
		return Config{}, err
	}
	if config.Logger == nil {
		config.Logger = log.Default()
	}
	return config, nil
}

func normalizeRequestLimits(config *Config) error {
	if config.MaxRequestBytes <= 0 {
		config.MaxRequestBytes = defaultMaxRequestBytes
	}
	if config.MaxRequestBytes > maximumRequestBytes {
		return errors.New("maximum request body size cannot exceed 16 MiB")
	}
	if config.MaxConcurrentRequests <= 0 {
		config.MaxConcurrentRequests = defaultMaxConcurrentRequests
	}
	if config.MaxConcurrentRequests > maximumConcurrentRequests {
		return errors.New("maximum concurrent requests cannot exceed 8")
	}
	return nil
}

type inferenceHandler struct {
	config    Config
	proxy     *httputil.ReverseProxy
	semaphore chan struct{}
}

func newInferenceReverseProxy(config Config, dialContext DialContextFunc) *httputil.ReverseProxy {
	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           boundedUpstreamDial(dialContext, upstreamDialTimeout),
		TLSClientConfig:       &tls.Config{MinVersion: tls.VersionTLS12},
		TLSHandshakeTimeout:   upstreamTLSHandshakeTimeout,
		MaxIdleConns:          config.MaxConcurrentRequests,
		MaxIdleConnsPerHost:   config.MaxConcurrentRequests,
		MaxConnsPerHost:       config.MaxConcurrentRequests,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: upstreamResponseHeaderTimeout,
		ForceAttemptHTTP2:     true,
		// Canceling an HTTP/2 stream alone cannot interrupt a blocked socket write.
		HTTP2: &http.HTTP2Config{WriteByteTimeout: upstreamHTTP2WriteTimeout},
	}
	return &httputil.ReverseProxy{
		Transport: &inferenceTransport{
			Transport:            transport,
			responseStartTimeout: upstreamResponseStartTimeout,
			readIdleTimeout:      upstreamReadIdleTimeout,
		},
		FlushInterval: -1,
		ErrorLog:      config.Logger,
		Rewrite: func(request *httputil.ProxyRequest) {
			rewriteInferenceRequest(request, config)
		},
		ModifyResponse: modifyInferenceResponse,
		ErrorHandler: func(writer http.ResponseWriter, request *http.Request, err error) {
			handleInferenceProxyError(writer, request, err, config.Logger)
		},
	}
}

func boundedUpstreamDial(dial DialContextFunc, timeout time.Duration) DialContextFunc {
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		// http.Transport may detach dialing from the originating request's deadline.
		dialCtx, cancel := context.WithTimeout(ctx, timeout)
		defer cancel()
		return dial(dialCtx, network, address)
	}
}

func rewriteInferenceRequest(request *httputil.ProxyRequest, config Config) {
	request.SetURL(config.Target)
	request.Out.Host = config.Target.Host
	request.Out.Trailer = nil
	request.Out.TransferEncoding = nil
	request.Out.Header = inferenceHeaders(request.Out.Header)
	if config.UpstreamToken != "" {
		request.Out.Header.Set("Authorization", "Bearer "+config.UpstreamToken)
	}
}

func modifyInferenceResponse(response *http.Response) error {
	if response.StatusCode >= http.StatusMultipleChoices && response.StatusCode < http.StatusBadRequest {
		return errors.New("upstream redirects are not allowed")
	}
	response.Header.Del("Set-Cookie")
	response.Header.Del("Location")
	response.Trailer.Del("Set-Cookie")
	response.Trailer.Del("Location")
	return nil
}

func handleInferenceProxyError(writer http.ResponseWriter, request *http.Request, err error, logger *log.Logger) {
	logger.Printf("inference upstream request failed: path=%q error=%q", request.URL.EscapedPath(), err)
	writeAPIError(writer, http.StatusBadGateway, "inference gateway unavailable")
}

func (handler *inferenceHandler) ServeHTTP(writer http.ResponseWriter, request *http.Request) {
	if !handler.validateLocalClient(writer, request) {
		return
	}
	if !handler.validateInferenceRoute(writer, request) {
		return
	}
	if !handler.acquireRequestSlot(writer, request) {
		return
	}
	defer func() { <-handler.semaphore }()
	if !handler.prepareInferenceRequest(writer, request) {
		return
	}
	response := &inferenceResponseWriter{
		ResponseWriter: writer,
		controller:     http.NewResponseController(writer),
	}
	defer func() {
		// net/http emits the terminating chunk and trailers after ServeHTTP returns.
		if err := response.setWriteDeadline(time.Now().Add(localWriteTimeout)); err != nil {
			handler.config.Logger.Printf("inference response finalization deadline failed: %q", err)
		}
	}()
	handler.proxy.ServeHTTP(response, request)
}

func (handler *inferenceHandler) validateLocalClient(writer http.ResponseWriter, request *http.Request) bool {
	if !isLoopbackRemote(request.RemoteAddr) || !isLoopbackHost(request.Host) {
		writeAPIError(writer, http.StatusForbidden, "loopback clients only")
		return false
	}
	if request.Header.Get("Origin") != "" {
		writeAPIError(writer, http.StatusForbidden, "browser-origin requests are not supported")
		return false
	}
	if !hasLocalToken(request.Header, handler.config.LocalToken) {
		writer.Header().Set("WWW-Authenticate", "Bearer")
		writeAPIError(writer, http.StatusUnauthorized, "valid local bearer token required")
		return false
	}
	return true
}

func (handler *inferenceHandler) validateInferenceRoute(writer http.ResponseWriter, request *http.Request) bool {
	if request.URL.Opaque != "" || request.URL.RawPath != "" {
		writeAPIError(writer, http.StatusNotFound, "inference route not allowed")
		return false
	}
	if !allowedQuery(request.URL.Path, request.URL.RawQuery) {
		writeAPIError(writer, http.StatusBadRequest, "query parameters are not allowed on this inference route")
		return false
	}
	if request.Header.Get("Upgrade") != "" || hasConnectionUpgrade(request.Header.Get("Connection")) {
		writeAPIError(writer, http.StatusBadRequest, "protocol upgrades are not supported")
		return false
	}
	if !allowedMethod(request.Method, request.URL.Path) {
		writeMethodError(writer, request.URL.Path)
		return false
	}
	return true
}

func writeMethodError(writer http.ResponseWriter, path string) {
	if allowedInferencePath(path) {
		writeAPIError(writer, http.StatusMethodNotAllowed, "method not allowed for inference route")
		return
	}
	writeAPIError(writer, http.StatusNotFound, "inference route not allowed")
}

func (handler *inferenceHandler) acquireRequestSlot(writer http.ResponseWriter, request *http.Request) bool {
	select {
	case handler.semaphore <- struct{}{}:
		return true
	case <-request.Context().Done():
		return false
	default:
		writeAPIError(writer, http.StatusTooManyRequests, "inference request limit reached")
		return false
	}
}

func (handler *inferenceHandler) prepareInferenceRequest(writer http.ResponseWriter, request *http.Request) bool {
	if request.Method == http.MethodGet {
		if request.ContentLength != 0 || len(request.TransferEncoding) > 0 {
			writeAPIError(writer, http.StatusBadRequest, "GET request bodies are not supported")
			return false
		}
	} else if err := readBoundedBody(writer, request, handler.config.MaxRequestBytes); err != nil {
		writeBodyReadError(writer, err)
		return false
	}
	if len(request.Trailer) > 0 {
		writeAPIError(writer, http.StatusBadRequest, "request trailers are not supported")
		return false
	}
	request.Trailer = nil
	request.TransferEncoding = nil
	return true
}

func writeBodyReadError(writer http.ResponseWriter, err error) {
	var maxBytesError *http.MaxBytesError
	if errors.As(err, &maxBytesError) {
		writeAPIError(writer, http.StatusRequestEntityTooLarge, "inference request body exceeds configured limit")
		return
	}
	writeAPIError(writer, http.StatusBadRequest, "could not read inference request body")
}

func inferenceHeaders(source http.Header) http.Header {
	allowed := map[string]struct{}{
		"Accept":              {},
		"Anthropic-Beta":      {},
		"Anthropic-Version":   {},
		"Content-Type":        {},
		"Idempotency-Key":     {},
		"Openai-Beta":         {},
		"Openai-Organization": {},
		"Openai-Project":      {},
	}
	destination := make(http.Header)
	for name, values := range source {
		canonical := textproto.CanonicalMIMEHeaderKey(name)
		if _, ok := allowed[canonical]; !ok {
			continue
		}
		for _, value := range values {
			destination.Add(canonical, value)
		}
	}
	return destination
}

func allowedMethod(method, path string) bool {
	if methods, ok := allowedInferenceRoutes[path]; ok {
		_, ok = methods[method]
		return ok
	}
	return method == http.MethodPost && allowedGeminiInferencePath(path)
}

func allowedInferencePath(path string) bool {
	if _, ok := allowedInferenceRoutes[path]; ok {
		return true
	}
	return allowedGeminiInferencePath(path)
}

func allowedGeminiInferencePath(path string) bool {
	const prefix = "/v1beta/models/"
	if !strings.HasPrefix(path, prefix) {
		return false
	}
	modelAndOperation := strings.TrimPrefix(path, prefix)
	separator := strings.LastIndexByte(modelAndOperation, ':')
	if separator < 1 {
		return false
	}
	model := modelAndOperation[:separator]
	if len(model) > 128 || strings.ContainsAny(model, "/\\") {
		return false
	}
	switch modelAndOperation[separator+1:] {
	case "generateContent", "streamGenerateContent", "countTokens":
		return true
	default:
		return false
	}
}

func hasLocalToken(headers http.Header, expected string) bool {
	const prefix = "Bearer "
	credentials := []struct {
		name   string
		bearer bool
	}{
		{name: "Authorization", bearer: true},
		{name: "X-Api-Key"},
		{name: "X-Goog-Api-Key"},
	}
	provided := ""
	credentialCount := 0
	for _, credential := range credentials {
		values := headers.Values(credential.name)
		if len(values) > 1 {
			return false
		}
		if len(values) == 0 {
			continue
		}
		credentialCount++
		provided = values[0]
		if credential.bearer {
			if !strings.HasPrefix(provided, prefix) {
				return false
			}
			provided = strings.TrimSpace(strings.TrimPrefix(provided, prefix))
		}
	}
	return credentialCount == 1 && subtle.ConstantTimeCompare([]byte(provided), []byte(expected)) == 1
}

func hasConnectionUpgrade(value string) bool {
	for _, token := range strings.Split(value, ",") {
		if strings.EqualFold(strings.TrimSpace(token), "upgrade") {
			return true
		}
	}
	return false
}

func allowedQuery(path string, rawQuery string) bool {
	if rawQuery == "" {
		return true
	}
	if !strings.HasPrefix(path, "/v1beta/models/") || !strings.HasSuffix(path, ":streamGenerateContent") {
		return false
	}
	return rawQuery == "alt=sse"
}

func isLoopbackRemote(remoteAddress string) bool {
	host, _, err := net.SplitHostPort(remoteAddress)
	if err != nil {
		return false
	}
	address, err := netip.ParseAddr(host)
	return err == nil && address.Unmap().IsLoopback()
}

func isLoopbackHost(host string) bool {
	parsed, err := url.Parse("//" + host)
	if err != nil || parsed.User != nil {
		return false
	}
	name := parsed.Hostname()
	if strings.EqualFold(name, "localhost") {
		return true
	}
	address, err := netip.ParseAddr(name)
	return err == nil && address.Unmap().IsLoopback()
}

func readBoundedBody(writer http.ResponseWriter, request *http.Request, limit int64) error {
	if request.ContentLength > limit {
		if request.Body != nil {
			if closeErr := request.Body.Close(); closeErr != nil {
				return errors.Join(&http.MaxBytesError{Limit: limit}, closeErr)
			}
		}
		return &http.MaxBytesError{Limit: limit}
	}
	if request.Body == nil || request.Body == http.NoBody {
		request.Body = http.NoBody
		request.ContentLength = 0
		return nil
	}
	body, err := io.ReadAll(http.MaxBytesReader(writer, request.Body, limit))
	closeErr := request.Body.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	request.Body = io.NopCloser(bytes.NewReader(body))
	request.ContentLength = int64(len(body))
	return nil
}

func writeAPIError(writer http.ResponseWriter, statusCode int, message string) {
	writer.Header().Set("Content-Type", "application/json")
	writer.WriteHeader(statusCode)
	if err := json.NewEncoder(writer).Encode(apiErrorEnvelope{
		Error: apiError{
			Message: message,
			Type:    "inference_link_error",
		},
	}); err != nil {
		return
	}
}

type apiErrorEnvelope struct {
	Error apiError `json:"error"`
}

type apiError struct {
	Message string `json:"message"`
	Type    string `json:"type"`
}
