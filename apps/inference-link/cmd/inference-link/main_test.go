package main

import (
	"strings"
	"testing"
)

func TestValidTailnetTag(t *testing.T) {
	t.Parallel()

	tests := []struct {
		tag   string
		valid bool
	}{
		{tag: "tag:inference-client", valid: true},
		{tag: "tag:model-gateway-1", valid: true},
		{tag: "tag:model_gateway_1", valid: false},
		{tag: "inference-client", valid: false},
		{tag: "tag:InferenceClient", valid: false},
		{tag: "tag:bad tag", valid: false},
		{tag: "", valid: false},
	}
	for _, test := range tests {
		t.Run(test.tag, func(t *testing.T) {
			t.Parallel()
			if got := validTailnetTag(test.tag); got != test.valid {
				t.Fatalf("validTailnetTag(%q) = %t, want %t", test.tag, got, test.valid)
			}
		})
	}
}

func TestDefaultHostnameIsStableSafeAndBounded(t *testing.T) {
	t.Parallel()

	got := defaultHostname()
	if len(got) > 63 {
		t.Fatalf("hostname length = %d, want at most 63", len(got))
	}
	if !strings.HasPrefix(got, "inference-link") {
		t.Fatalf("hostname = %q, too short", got)
	}
	for _, char := range got {
		if !((char >= 'a' && char <= 'z') || (char >= '0' && char <= '9') || char == '-') {
			t.Fatalf("hostname %q contains invalid character %q", got, char)
		}
	}
	if got[len(got)-1] == '-' {
		t.Fatalf("hostname %q has a trailing hyphen", got)
	}
}
