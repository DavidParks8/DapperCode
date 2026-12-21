package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strconv"
	"strings"

	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/net/tsaddr"
	"tailscale.com/tsnet"
)

type strictTailnetNode struct {
	*tsnet.Server
}

func (node *strictTailnetNode) Dial(ctx context.Context, network, address string) (net.Conn, error) {
	return dialTailnetPeer(ctx, network, address, node.status, node.dialTCP)
}

func (node *strictTailnetNode) status(ctx context.Context) (*ipnstate.Status, error) {
	client, err := node.LocalClient()
	if err != nil {
		return nil, err
	}
	return client.Status(ctx)
}

func (node *strictTailnetNode) dialTCP(ctx context.Context, destination netip.AddrPort) (net.Conn, error) {
	// Use the pinned tsnet version's userspace TCP dialer directly. Server.Dial can fall
	// back to the host network, including when a peer disappears after a lookup.
	return node.Sys().Dialer.Get().NetstackDialTCP(ctx, destination)
}

func dialTailnetPeer(
	ctx context.Context,
	network, address string,
	readStatus func(context.Context) (*ipnstate.Status, error),
	dialTCP func(context.Context, netip.AddrPort) (net.Conn, error),
) (net.Conn, error) {
	if network != "tcp" {
		return nil, errors.New("the tailnet gateway requires TCP")
	}
	status, err := readStatus(ctx)
	if err != nil {
		return nil, fmt.Errorf("read embedded tailnet status: %w", err)
	}
	destination, err := tailnetPeerAddress(status, address)
	if err != nil {
		return nil, err
	}
	return dialTCP(ctx, destination)
}

func tailnetPeerAddress(status *ipnstate.Status, address string) (netip.AddrPort, error) {
	if status.BackendState != ipn.Running.String() {
		return netip.AddrPort{}, errors.New("embedded tailnet is not ready")
	}
	host, rawPort, err := net.SplitHostPort(address)
	if err != nil {
		return netip.AddrPort{}, fmt.Errorf("split gateway address: %w", err)
	}
	port, err := strconv.ParseUint(rawPort, 10, 16)
	if err != nil || port == 0 {
		return netip.AddrPort{}, errors.New("invalid tailnet gateway port")
	}
	for _, peer := range status.Peer {
		if ip := gatewayPeerIP(peer, host); ip.IsValid() {
			return netip.AddrPortFrom(ip, uint16(port)), nil
		}
	}
	return netip.AddrPort{}, errors.New("gateway is not a peer in the embedded tailnet")
}

func gatewayPeerIP(peer *ipnstate.PeerStatus, host string) netip.Addr {
	literal, literalErr := netip.ParseAddr(host)
	nameMatches := strings.EqualFold(host, strings.TrimSuffix(peer.DNSName, "."))
	for _, address := range peer.TailscaleIPs {
		address = address.Unmap()
		if tsaddr.IsTailscaleIP(address) && (nameMatches || literalErr == nil && address == literal.Unmap()) {
			return address
		}
	}
	return netip.Addr{}
}
