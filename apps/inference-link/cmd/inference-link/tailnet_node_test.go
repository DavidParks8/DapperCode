package main

import (
	"context"
	"errors"
	"net"
	"net/netip"
	"strings"
	"testing"

	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
)

func TestTailnetPeerAddressUsesOnlyListedPeerIPs(t *testing.T) {
	t.Parallel()
	peer := &ipnstate.PeerStatus{
		DNSName: "gateway.example.ts.net.",
		TailscaleIPs: []netip.Addr{
			netip.MustParseAddr("192.0.2.1"),
			netip.MustParseAddr("100.100.10.20"),
			netip.MustParseAddr("fd7a:115c:a1e0::20"),
		},
	}
	status := &ipnstate.Status{
		BackendState: "Running",
		Peer:         map[key.NodePublic]*ipnstate.PeerStatus{{}: peer},
	}
	tests := []struct {
		address string
		want    string
	}{
		{address: "Gateway.Example.ts.net:443", want: "100.100.10.20:443"},
		{address: "100.100.10.20:4000", want: "100.100.10.20:4000"},
		{address: "[fd7a:115c:a1e0::20]:4000", want: "[fd7a:115c:a1e0::20]:4000"},
		{address: "unknown.example.ts.net:443"},
		{address: "100.100.10.21:443"},
		{address: "192.0.2.1:443"},
		{address: "gateway.example.ts.net:0"},
		{address: "gateway.example.ts.net"},
	}
	for _, test := range tests {
		t.Run(test.address, func(t *testing.T) {
			t.Parallel()
			address, err := tailnetPeerAddress(status, test.address)
			if test.want == "" {
				if err == nil || address.IsValid() {
					t.Fatalf("address = %v, err = %v; want rejection", address, err)
				}
				return
			}
			if err != nil || address.String() != test.want {
				t.Fatalf("address = %v, err = %v; want %s", address, err, test.want)
			}
		})
	}
}

func TestTailnetPeerAddressRejectsBeforeEnrollment(t *testing.T) {
	t.Parallel()
	status := &ipnstate.Status{BackendState: "NeedsLogin"}
	if _, err := tailnetPeerAddress(status, "gateway.example.ts.net:443"); err == nil || !strings.Contains(err.Error(), "not ready") {
		t.Fatalf("err = %v, want not ready", err)
	}
}

func TestDialTailnetPeerCallsUserspaceDialerOnlyForListedAddress(t *testing.T) {
	t.Parallel()
	peer := &ipnstate.PeerStatus{
		DNSName:      "gateway.example.ts.net.",
		TailscaleIPs: []netip.Addr{netip.MustParseAddr("100.100.10.20")},
	}
	status := &ipnstate.Status{
		BackendState: "Running",
		Peer:         map[key.NodePublic]*ipnstate.PeerStatus{{}: peer},
	}
	statusError := errors.New("test status unavailable")
	dialError := errors.New("test dial result")
	tests := []struct {
		name       string
		network    string
		address    string
		statusErr  error
		wantDial   string
		wantStatus bool
	}{
		{name: "known peer", network: "tcp", address: "gateway.example.ts.net:443", wantDial: "100.100.10.20:443", wantStatus: true},
		{name: "missing peer", network: "tcp", address: "missing.example.ts.net:443", wantStatus: true},
		{name: "status error", network: "tcp", address: "gateway.example.ts.net:443", statusErr: statusError, wantStatus: true},
		{name: "not TCP", network: "udp", address: "gateway.example.ts.net:443"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			readStatus := false
			var dialed string
			_, err := dialTailnetPeer(t.Context(), test.network, test.address,
				func(context.Context) (*ipnstate.Status, error) {
					readStatus = true
					return status, test.statusErr
				},
				func(_ context.Context, address netip.AddrPort) (net.Conn, error) {
					dialed = address.String()
					return nil, dialError
				})
			if readStatus != test.wantStatus || dialed != test.wantDial {
				t.Fatalf("read status = %t, dialed = %q; want status %t, dial %q", readStatus, dialed, test.wantStatus, test.wantDial)
			}
			if err == nil || errors.Is(err, dialError) != (test.wantDial != "") {
				t.Fatalf("unexpected dial result: %v", err)
			}
		})
	}
}
