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
	defaultMaxRequestBytes       int64 = 16 << 20
	defaultMaxConcurrentRequests       = 8
	maximumRequestBytes          int64 = defaultMaxRequestBytes
	maximumConcurrentRequests          = defaultMaxConcurrentRequests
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

type DialContextFunc func(ctx context.Context, network, address string) (net.Conn, error)

type Config struct {
	Target                *url.URL
	LocalToken            string
	UpstreamToken         string
	MaxRequestBytes       int64
	MaxConcurrentRequests int
	Logger                *log.Logger
}

func NewHandler(config Config, dialContext DialContextFunc) (http.Handler, error) {
	if config.Target == nil {
		return nil, errors.New("tailnet Agentgateway target is required")
	}
	validatedTarget, err := ParseTarget(config.Target.String())
	if err != nil {
		return nil, err
	}
	config.Target = validatedTarget
	if len(config.LocalToken) < 32 {
		return nil, errors.New("local API token must contain at least 32 characters")
	}
	if dialContext == nil {
		return nil, errors.New("tailnet dialer is required")
	}
	if config.MaxRequestBytes <= 0 {
		config.MaxRequestBytes = defaultMaxRequestBytes
	}
	if config.MaxRequestBytes > maximumRequestBytes {
		return nil, errors.New("maximum request body size cannot exceed 16 MiB")
	}
	if config.MaxConcurrentRequests <= 0 {
		config.MaxConcurrentRequests = defaultMaxConcurrentRequests
	}
	if config.MaxConcurrentRequests > maximumConcurrentRequests {
		return nil, errors.New("maximum concurrent requests cannot exceed 8")
	}
	if config.Logger == nil {
		config.Logger = log.Default()
	}

	transport := &http.Transport{
		Proxy:                 nil,
		DialContext:           dialContext,
		TLSClientConfig:       &tls.Config{MinVersion: tls.VersionTLS12},
		MaxIdleConns:          config.MaxConcurrentRequests,
		MaxIdleConnsPerHost:   config.MaxConcurrentRequests,
		MaxConnsPerHost:       config.MaxConcurrentRequests,
		IdleConnTimeout:       90 * time.Second,
		ResponseHeaderTimeout: 0,
		ForceAttemptHTTP2:     true,
	}
	reverseProxy := &httputil.ReverseProxy{
		Transport:     transport,
		FlushInterval: -1,
		Rewrite: func(request *httputil.ProxyRequest) {
			request.SetURL(config.Target)
			request.Out.Host = config.Target.Host
			request.Out.Header = inferenceHeaders(request.In.Header)
			if config.UpstreamToken != "" {
				request.Out.Header.Set("Authorization", "Bearer "+config.UpstreamToken)
			}
		},
		ModifyResponse: func(response *http.Response) error {
			if response.StatusCode >= http.StatusMultipleChoices && response.StatusCode < http.StatusBadRequest {
				return errors.New("upstream redirects are not allowed")
			}
			response.Header.Del("Set-Cookie")
			response.Header.Del("Location")
			return nil
		},
		ErrorHandler: func(writer http.ResponseWriter, request *http.Request, err error) {
			config.Logger.Printf("inference upstream request failed: path=%s error=%v", request.URL.Path, err)
			writeAPIError(writer, http.StatusBadGateway, "inference gateway unavailable")
		},
	}

	semaphore := make(chan struct{}, config.MaxConcurrentRequests)
	return http.HandlerFunc(func(writer http.ResponseWriter, request *http.Request) {
		if !isLoopbackRemote(request.RemoteAddr) || !isLoopbackHost(request.Host) {
			writeAPIError(writer, http.StatusForbidden, "loopback clients only")
			return
		}
		if request.Header.Get("Origin") != "" {
			writeAPIError(writer, http.StatusForbidden, "browser-origin requests are not supported")
			return
		}
		if !hasLocalToken(request.Header, config.LocalToken) {
			writer.Header().Set("WWW-Authenticate", "Bearer")
			writeAPIError(writer, http.StatusUnauthorized, "valid local bearer token required")
			return
		}
		if request.URL.Opaque != "" || request.URL.RawPath != "" {
			writeAPIError(writer, http.StatusNotFound, "inference route not allowed")
			return
		}
		if !allowedQuery(request.URL.Path, request.URL.RawQuery) {
			writeAPIError(writer, http.StatusBadRequest, "query parameters are not allowed on this inference route")
			return
		}
		if request.Header.Get("Upgrade") != "" || hasConnectionUpgrade(request.Header.Get("Connection")) {
			writeAPIError(writer, http.StatusBadRequest, "protocol upgrades are not supported")
			return
		}
		if !allowedMethod(request.Method, request.URL.Path) {
			if allowedInferencePath(request.URL.Path) {
				writeAPIError(writer, http.StatusMethodNotAllowed, "method not allowed for inference route")
				return
			}
			writeAPIError(writer, http.StatusNotFound, "inference route not allowed")
			return
		}
		select {
		case semaphore <- struct{}{}:
			defer func() { <-semaphore }()
		case <-request.Context().Done():
			return
		default:
			writeAPIError(writer, http.StatusTooManyRequests, "inference request limit reached")
			return
		}

		if request.Method == http.MethodGet {
			if request.ContentLength != 0 || len(request.TransferEncoding) > 0 {
				writeAPIError(writer, http.StatusBadRequest, "GET request bodies are not supported")
				return
			}
		} else if err := readBoundedBody(writer, request, config.MaxRequestBytes); err != nil {
			var maxBytesError *http.MaxBytesError
			if errors.As(err, &maxBytesError) {
				writeAPIError(writer, http.StatusRequestEntityTooLarge, "inference request body exceeds configured limit")
				return
			}
			writeAPIError(writer, http.StatusBadRequest, "could not read inference request body")
			return
		}

		reverseProxy.ServeHTTP(writer, request)
	}), nil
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
			_ = request.Body.Close()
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
	_ = json.NewEncoder(writer).Encode(apiErrorEnvelope{
		Error: apiError{
			Message: message,
			Type:    "inference_link_error",
		},
	})
}

type apiErrorEnvelope struct {
	Error apiError `json:"error"`
}

type apiError struct {
	Message string `json:"message"`
	Type    string `json:"type"`
}
