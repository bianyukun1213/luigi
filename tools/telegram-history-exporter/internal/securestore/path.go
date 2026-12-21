package securestore

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
)

// ResolveSessionPath validates and resolves a named session path. Session
// files must stay outside Git worktrees (including the luigi repository) and
// outside luigi data directories, which contain luigi.db.
func ResolveSessionPath(raw string) (string, error) {
	if raw == "" {
		return "", errors.New("session path is empty")
	}
	abs, err := filepath.Abs(raw)
	if err != nil {
		return "", fmt.Errorf("resolve session path: %w", err)
	}
	resolved, err := resolveExistingPrefix(abs)
	if err != nil {
		return "", fmt.Errorf("resolve session path: %w", err)
	}
	if info, err := os.Stat(resolved); err == nil && info.IsDir() {
		return "", errors.New("session path names a directory")
	} else if err != nil && !errors.Is(err, os.ErrNotExist) {
		return "", fmt.Errorf("inspect session path: %w", err)
	}

	for dir := resolved; ; dir = filepath.Dir(dir) {
		if pathExists(filepath.Join(dir, ".git")) {
			return "", errors.New("session path must be outside the repository")
		}
		if pathExists(filepath.Join(dir, "luigi.db")) {
			return "", errors.New("session path must be outside the luigi data directory")
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
	}
	return resolved, nil
}

func pathExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// resolveExistingPrefix resolves symlinks in the longest existing prefix and
// appends the not-yet-existing remainder. This catches a session path whose
// directory link points into the repository.
func resolveExistingPrefix(abs string) (string, error) {
	current := abs
	var remainder []string
	for {
		if _, err := os.Lstat(current); err == nil {
			target, err := filepath.EvalSymlinks(current)
			if err != nil {
				return "", err
			}
			for i := len(remainder) - 1; i >= 0; i-- {
				target = filepath.Join(target, remainder[i])
			}
			return target, nil
		} else if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}

		parent := filepath.Dir(current)
		if parent == current {
			return abs, nil
		}
		remainder = append(remainder, filepath.Base(current))
		current = parent
	}
}
