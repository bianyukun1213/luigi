package securestore

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/gotd/td/session"
)

const testPassphrase = "correct horse battery staple test passphrase"

func newTestStorage(t *testing.T) (*Storage, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "state", "exporter.session")
	storage, err := New(path, []byte(testPassphrase))
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return storage, path
}

func TestStorageRoundTripEncryptsAtRest(t *testing.T) {
	ctx := context.Background()
	storage, path := newTestStorage(t)
	plaintext := []byte(`{"Version":1,"Data":{"AuthKey":"synthetic-session-auth-material","UserID":1000}}`)

	if err := storage.StoreSession(ctx, plaintext); err != nil {
		t.Fatalf("StoreSession: %v", err)
	}
	first, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read encrypted file: %v", err)
	}
	if bytes.Contains(first, []byte("synthetic-session-auth-material")) {
		t.Fatal("plaintext session material appears in the encrypted file")
	}
	if bytes.Contains(first, []byte(testPassphrase)) {
		t.Fatal("passphrase appears in the encrypted file")
	}
	var env envelope
	if err := json.Unmarshal(first, &env); err != nil {
		t.Fatalf("encrypted file is not a valid envelope: %v", err)
	}
	if env.Version != FormatVersion || env.KDF != kdfArgon2id || len(env.Ciphertext) == 0 {
		t.Fatalf("unexpected envelope: %+v", env.header)
	}
	if info, err := os.Stat(path); err != nil {
		t.Fatalf("stat encrypted file: %v", err)
	} else if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		t.Fatalf("session file permissions are %o, want owner-only", info.Mode().Perm())
	}
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil {
		t.Fatalf("read state directory: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != filepath.Base(path) {
		t.Fatalf("temporary files were left behind: %v", entries)
	}

	reopened, err := New(path, []byte(testPassphrase))
	if err != nil {
		t.Fatalf("reopen storage: %v", err)
	}
	got, err := reopened.LoadSession(ctx)
	if err != nil {
		t.Fatalf("LoadSession: %v", err)
	}
	if !bytes.Equal(got, plaintext) {
		t.Fatalf("round trip = %q, want %q", got, plaintext)
	}

	replacement := []byte(`{"Version":1,"Data":{"AuthKey":"second-synthetic-material"}}`)
	if err := reopened.StoreSession(ctx, replacement); err != nil {
		t.Fatalf("replace session: %v", err)
	}
	second, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read replacement: %v", err)
	}
	if bytes.Equal(first, second) {
		t.Fatal("rewriting the same state produced identical ciphertext")
	}
	got, err = reopened.LoadSession(ctx)
	if err != nil {
		t.Fatalf("load replacement: %v", err)
	}
	if !bytes.Equal(got, replacement) {
		t.Fatalf("replacement round trip = %q, want %q", got, replacement)
	}
}

func TestStorageRefusesWrongPassphraseWithoutChangingFile(t *testing.T) {
	ctx := context.Background()
	storage, path := newTestStorage(t)
	if err := storage.StoreSession(ctx, []byte(`{"Version":1,"Data":{"AuthKey":"keep-me"}}`)); err != nil {
		t.Fatalf("StoreSession: %v", err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state: %v", err)
	}

	wrong, err := New(path, []byte("wrong passphrase"))
	if err != nil {
		t.Fatalf("New wrong: %v", err)
	}
	if _, err := wrong.LoadSession(ctx); !errors.Is(err, ErrInvalidPassphrase) {
		t.Fatalf("wrong passphrase error = %v, want ErrInvalidPassphrase", err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state after refusal: %v", err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("a refused decryption modified the session file")
	}
	if _, err := storage.LoadSession(ctx); err != nil {
		t.Fatalf("original passphrase no longer opens the state: %v", err)
	}
}

func TestStorageRefusesTamperedCiphertextWithoutChangingFile(t *testing.T) {
	ctx := context.Background()
	storage, path := newTestStorage(t)
	if err := storage.StoreSession(ctx, []byte(`{"Version":1,"Data":{"AuthKey":"tamper-me"}}`)); err != nil {
		t.Fatalf("StoreSession: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state: %v", err)
	}
	var env envelope
	if err := json.Unmarshal(raw, &env); err != nil {
		t.Fatalf("decode envelope: %v", err)
	}
	env.Ciphertext[0] ^= 0xff
	tampered, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		t.Fatalf("encode tampered envelope: %v", err)
	}
	tampered = append(tampered, '\n')
	if err := os.WriteFile(path, tampered, 0o600); err != nil {
		t.Fatalf("write tampered state: %v", err)
	}

	if _, err := storage.LoadSession(ctx); !errors.Is(err, ErrInvalidPassphrase) {
		t.Fatalf("tampered ciphertext error = %v, want ErrInvalidPassphrase", err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read state: %v", err)
	}
	if !bytes.Equal(tampered, after) {
		t.Fatal("a failed decryption modified the session file")
	}
}

func TestStorageReportsMalformedAndUnsupportedEnvelopes(t *testing.T) {
	ctx := context.Background()
	tests := []struct {
		name string
		raw  string
		want error
	}{
		{name: "empty", raw: "", want: ErrCorrupt},
		{name: "not json", raw: "plain text", want: ErrCorrupt},
		{name: "wrong type", raw: `{"type":"other","version":1}`, want: ErrCorrupt},
		{name: "newer version", raw: `{"type":"telegram-history-exporter/session","version":2}`, want: ErrUnsupportedVersion},
		{name: "unknown kdf", raw: `{"type":"telegram-history-exporter/session","version":1,"kdf":"md5"}`, want: ErrUnsupportedKDF},
		{name: "unknown field", raw: `{"type":"telegram-history-exporter/session","version":1,"extra":true}`, want: ErrCorrupt},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			storage, path := newTestStorage(t)
			if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
				t.Fatalf("mkdir: %v", err)
			}
			if err := os.WriteFile(path, []byte(tc.raw), 0o600); err != nil {
				t.Fatalf("write: %v", err)
			}
			if _, err := storage.LoadSession(ctx); !errors.Is(err, tc.want) {
				t.Fatalf("LoadSession error = %v, want %v", err, tc.want)
			}
		})
	}
}

func TestStorageMissingAndRemoval(t *testing.T) {
	ctx := context.Background()
	storage, path := newTestStorage(t)
	if _, err := storage.LoadSession(ctx); !errors.Is(err, session.ErrNotFound) {
		t.Fatalf("missing LoadSession error = %v, want session.ErrNotFound", err)
	}
	if err := storage.StoreSession(ctx, nil); err != nil {
		t.Fatalf("removing a missing session: %v", err)
	}
	if err := storage.StoreSession(ctx, []byte(`{"Version":1,"Data":{}}`)); err != nil {
		t.Fatalf("StoreSession: %v", err)
	}
	if err := storage.StoreSession(ctx, nil); err != nil {
		t.Fatalf("remove saved session: %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stat after removal = %v, want not exist", err)
	}
	if _, err := storage.LoadSession(ctx); !errors.Is(err, session.ErrNotFound) {
		t.Fatalf("LoadSession after removal = %v, want session.ErrNotFound", err)
	}
}

func TestErrorsDoNotExposePassphraseOrPlaintext(t *testing.T) {
	storage, path := newTestStorage(t)
	if err := storage.StoreSession(context.Background(), []byte("plaintext-must-not-appear")); err != nil {
		t.Fatalf("StoreSession: %v", err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if err := os.WriteFile(path, append(raw[:len(raw)/2], "broken"...), 0o600); err != nil {
		t.Fatalf("corrupt file: %v", err)
	}
	_, err = storage.LoadSession(context.Background())
	if err == nil {
		t.Fatal("expected malformed state error")
	}
	message := err.Error()
	for _, secret := range []string{testPassphrase, "plaintext-must-not-appear"} {
		if strings.Contains(message, secret) {
			t.Fatalf("error %q leaks %q", message, secret)
		}
	}
}
