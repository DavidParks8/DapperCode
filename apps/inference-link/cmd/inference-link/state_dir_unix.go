//go:build !windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
)

func resolveStateDirectory() (string, error) {
	userConfig, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("find user config directory: %w", err)
	}
	return filepath.Join(userConfig, "dappercode", "inference-link", "tsnet"), nil
}

func prepareStateDirectory(path string) error {
	if err := os.MkdirAll(path, 0o700); err != nil {
		return err
	}
	// #nosec G302 -- The owner needs execute permission to traverse this private directory.
	return os.Chmod(path, 0o700)
}
