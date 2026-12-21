package gateway

import (
	"errors"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

var (
	tailscaleIPv4Prefix = netip.MustParsePrefix("100.64.0.0/10")
	tailscaleIPv6Prefix = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
)

var (
	errTargetRequired    = errors.New("a tailnet Agentgateway URL is required")
	errTargetScheme      = errors.New("target must use http or https")
	errTargetCredentials = errors.New("target must not contain embedded credentials")
	errTargetPath        = errors.New("target must be the gateway origin without a path, query, or fragment")
	errTargetNotTailnet  = errors.New("target host must be a Tailscale MagicDNS name ending in .ts.net or a Tailscale IP address")
	errTargetInvalidPort = errors.New("target port must be between 1 and 65535")
	errListenNotLoopback = errors.New("local API must bind to an explicit loopback IP address")
	errListenInvalidPort = errors.New("local API port must be between 0 and 65535")
)

// ParseTarget accepts only one fixed Tailscale destination. Request data can
// never supply or override the target host.
func ParseTarget(raw string) (*url.URL, error) {
	if raw == "" {
		return nil, errTargetRequired
	}
	target, err := url.Parse(raw)
	if err != nil {
		return nil, errTargetRequired
	}
	if err := validateTargetURL(target); err != nil {
		return nil, err
	}
	target.Path = ""
	target.RawPath = ""
	return target, nil
}

func validateTargetURL(target *url.URL) error {
	if err := validateTargetScheme(target); err != nil {
		return err
	}
	if err := validateTargetAuthority(target); err != nil {
		return err
	}
	if err := validateTargetPort(target.Port()); err != nil {
		return err
	}
	if !isTailnetHost(target.Hostname()) {
		return errTargetNotTailnet
	}
	return nil
}

func validateTargetScheme(target *url.URL) error {
	if target.Scheme != "http" && target.Scheme != "https" {
		return errTargetScheme
	}
	return nil
}

func validateTargetAuthority(target *url.URL) error {
	if target.Opaque != "" || target.Host == "" {
		return errTargetRequired
	}
	if target.User != nil {
		return errTargetCredentials
	}
	if target.Path != "" && target.Path != "/" || target.RawQuery != "" || target.Fragment != "" {
		return errTargetPath
	}
	return nil
}

func validateTargetPort(rawPort string) error {
	if rawPort == "" {
		return nil
	}
	port, err := strconv.Atoi(rawPort)
	if err != nil || port < 1 || port > 65535 {
		return errTargetInvalidPort
	}
	return nil
}

// ValidateLoopbackListenAddress rejects wildcard, LAN, and public listeners.
func ValidateLoopbackListenAddress(address string) error {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return errListenNotLoopback
	}
	ip, err := netip.ParseAddr(host)
	if err != nil || !ip.IsLoopback() {
		return errListenNotLoopback
	}
	portNumber, err := strconv.Atoi(port)
	if err != nil || portNumber < 0 || portNumber > 65535 {
		return errListenInvalidPort
	}
	return nil
}

func isTailnetHost(host string) bool {
	host = strings.ToLower(host)
	if host == "" {
		return false
	}
	if validMagicDNSName(host) {
		return true
	}
	address, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	address = address.Unmap()
	if address.Is4() {
		return tailscaleIPv4Prefix.Contains(address)
	}
	return tailscaleIPv6Prefix.Contains(address)
}

func validMagicDNSName(host string) bool {
	if !strings.HasSuffix(host, ".ts.net") || strings.HasSuffix(host, ".") {
		return false
	}
	labels := strings.Split(host, ".")
	if len(labels) < 3 {
		return false
	}
	for _, label := range labels {
		if !validMagicDNSLabel(label) {
			return false
		}
	}
	return true
}

func validMagicDNSLabel(label string) bool {
	if label == "" || len(label) > 63 {
		return false
	}
	if label[0] == '-' || label[len(label)-1] == '-' {
		return false
	}
	for _, char := range label {
		if !isMagicDNSLabelCharacter(char) {
			return false
		}
	}
	return true
}

func isMagicDNSLabelCharacter(char rune) bool {
	return (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char == '-'
}
