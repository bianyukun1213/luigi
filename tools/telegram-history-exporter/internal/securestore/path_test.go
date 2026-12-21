package securestore

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolveSessionPathInsidePrivateSessionDirectory(t *testing.T) {
	root := filepath.Join(t.TempDir(), "sessions")
	target := filepath.Join(root, "profiles", "exporter.session")
	got, err := ResolveSessionPath(target, root)
	if err != nil {
		t.Fatalf("ResolveSessionPath: %v", err)
	}
	if got != target {
		t.Fatalf("resolved path = %q, want %q", got, target)
	}
}

func TestResolveSessionPathRejectsOutsidePrivateSessionDirectory(t *testing.T) {
	root := filepath.Join(t.TempDir(), "sessions")
	outside := filepath.Join(t.TempDir(), "exporter.session")
	_, err := ResolveSessionPath(outside, root)
	if err == nil || !strings.Contains(err.Error(), "private session directory") {
		t.Fatalf("error = %v, want private session directory rejection", err)
	}

	sibling := root + "-other"
	_, err = ResolveSessionPath(filepath.Join(sibling, "exporter.session"), root)
	if err == nil || !strings.Contains(err.Error(), "private session directory") {
		t.Fatalf("similar-prefix error = %v, want private session directory rejection", err)
	}
}

func TestResolveSessionPathRejectsRepository(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, ".git"), 0o700); err != nil {
		t.Fatalf("create .git: %v", err)
	}
	allowed := filepath.Join(t.TempDir(), "sessions")
	_, err := ResolveSessionPath(filepath.Join(root, "nested", "exporter.session"), allowed)
	if err == nil || !strings.Contains(err.Error(), "outside the repository") {
		t.Fatalf("error = %v, want repository rejection", err)
	}
}

func TestResolveSessionPathRejectsLuigiDataDirectory(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "luigi.db"), []byte("fake database"), 0o600); err != nil {
		t.Fatalf("create luigi.db: %v", err)
	}
	allowed := filepath.Join(t.TempDir(), "sessions")
	_, err := ResolveSessionPath(filepath.Join(root, "logs", "exporter.session"), allowed)
	if err == nil || !strings.Contains(err.Error(), "luigi data directory") {
		t.Fatalf("error = %v, want data directory rejection", err)
	}
}

func TestResolveSessionPathRejectsExistingDirectory(t *testing.T) {
	root := filepath.Join(t.TempDir(), "sessions")
	if err := os.MkdirAll(filepath.Join(root, "named"), 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	_, err := ResolveSessionPath(filepath.Join(root, "named"), root)
	if err == nil || !strings.Contains(err.Error(), "directory") {
		t.Fatalf("error = %v, want directory rejection", err)
	}
	if _, err := ResolveSessionPath(root, root); err == nil || !strings.Contains(err.Error(), "directory") {
		t.Fatalf("error = %v, want root directory rejection", err)
	}
}

func TestResolveSessionPathRejectsSymlinkIntoRepository(t *testing.T) {
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	if err := os.MkdirAll(filepath.Join(repo, ".git"), 0o700); err != nil {
		t.Fatalf("create repo: %v", err)
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(repo, link); err != nil {
		t.Skipf("symlinks are not available: %v", err)
	}
	allowed := filepath.Join(t.TempDir(), "sessions")
	_, err := ResolveSessionPath(filepath.Join(link, "exporter.session"), allowed)
	if err == nil || !strings.Contains(err.Error(), "outside the repository") {
		t.Fatalf("error = %v, want repository rejection through symlink", err)
	}
}
