package securestore

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestResolveSessionPathOutsideRepository(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "profiles", "exporter.session")
	got, err := ResolveSessionPath(target)
	if err != nil {
		t.Fatalf("ResolveSessionPath: %v", err)
	}
	if got != target {
		t.Fatalf("resolved path = %q, want %q", got, target)
	}
}

func TestResolveSessionPathRejectsRepository(t *testing.T) {
	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, ".git"), 0o700); err != nil {
		t.Fatalf("create .git: %v", err)
	}
	_, err := ResolveSessionPath(filepath.Join(root, "nested", "exporter.session"))
	if err == nil || !strings.Contains(err.Error(), "outside the repository") {
		t.Fatalf("error = %v, want repository rejection", err)
	}
}

func TestResolveSessionPathRejectsLuigiDataDirectory(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "luigi.db"), []byte("fake database"), 0o600); err != nil {
		t.Fatalf("create luigi.db: %v", err)
	}
	_, err := ResolveSessionPath(filepath.Join(root, "logs", "exporter.session"))
	if err == nil || !strings.Contains(err.Error(), "luigi data directory") {
		t.Fatalf("error = %v, want data directory rejection", err)
	}
}

func TestResolveSessionPathRejectsExistingDirectory(t *testing.T) {
	root := t.TempDir()
	_, err := ResolveSessionPath(root)
	if err == nil || !strings.Contains(err.Error(), "directory") {
		t.Fatalf("error = %v, want directory rejection", err)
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
	_, err := ResolveSessionPath(filepath.Join(link, "exporter.session"))
	if err == nil || !strings.Contains(err.Error(), "outside the repository") {
		t.Fatalf("error = %v, want repository rejection through symlink", err)
	}
}
