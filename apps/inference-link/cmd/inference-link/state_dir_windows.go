//go:build windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
)

func resolveStateDirectory() (string, error) {
	localAppData := os.Getenv("LOCALAPPDATA")
	if localAppData == "" {
		var err error
		localAppData, err = os.UserConfigDir()
		if err != nil {
			return "", fmt.Errorf("find per-user app data directory: %w", err)
		}
	}
	return filepath.Join(localAppData, "DapperCode", "InferenceLink", "tsnet"), nil
}

func prepareStateDirectory(path string) error {
	// The directory inherits the signed-in user's ACL from LOCALAPPDATA.
	return os.MkdirAll(path, 0o700)
}
