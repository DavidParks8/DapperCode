package gateway

import "testing"

func TestParseTargetAcceptsTailnetDestinations(t *testing.T) {
	t.Parallel()

	tests := []string{
		"https://gateway.example.ts.net:4000",
		"http://100.100.10.20:4000",
		"https://[fd7a:115c:a1e0::20]:443",
	}
	for _, input := range tests {
		t.Run(input, func(t *testing.T) {
			t.Parallel()
			if _, err := ParseTarget(input); err != nil {
				t.Fatalf("ParseTarget(%q) error = %v", input, err)
			}
		})
	}
}

func TestParseTargetRejectsNonTailnetOrAmbiguousDestinations(t *testing.T) {
	t.Parallel()

	tests := []struct {
		name  string
		input string
	}{
		{name: "empty", input: ""},
		{name: "public hostname", input: "https://example.com:4000"},
		{name: "malformed MagicDNS label", input: "https://gateway..example.ts.net:4000"},
		{name: "trailing root dot", input: "https://gateway.example.ts.net.:4000"},
		{name: "localhost", input: "http://localhost:4000"},
		{name: "loopback address", input: "http://127.0.0.1:4000"},
		{name: "non-tailnet shared address", input: "http://100.1.2.3:4000"},
		{name: "unsupported scheme", input: "ftp://gateway.example.ts.net:4000"},
		{name: "embedded credentials", input: "https://user:secret@gateway.example.ts.net:4000"},
		{name: "path prefix", input: "https://gateway.example.ts.net:4000/v1"},
		{name: "query", input: "https://gateway.example.ts.net:4000?target=other"},
		{name: "fragment", input: "https://gateway.example.ts.net:4000#fragment"},
		{name: "invalid port", input: "https://gateway.example.ts.net:70000"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			if _, err := ParseTarget(test.input); err == nil {
				t.Fatalf("ParseTarget(%q) unexpectedly succeeded", test.input)
			}
		})
	}
}

func TestValidateLoopbackListenAddress(t *testing.T) {
	t.Parallel()

	tests := []struct {
		address string
		valid   bool
	}{
		{address: "127.0.0.1:12345", valid: true},
		{address: "[::1]:12345", valid: true},
		{address: "127.0.0.1:0", valid: true},
		{address: "0.0.0.0:12345", valid: false},
		{address: ":12345", valid: false},
		{address: "localhost:12345", valid: false},
		{address: "192.168.1.5:12345", valid: false},
		{address: "127.0.0.1:70000", valid: false},
	}
	for _, test := range tests {
		t.Run(test.address, func(t *testing.T) {
			t.Parallel()
			err := ValidateLoopbackListenAddress(test.address)
			if (err == nil) != test.valid {
				t.Fatalf("ValidateLoopbackListenAddress(%q) error = %v, valid = %t", test.address, err, test.valid)
			}
		})
	}
}
