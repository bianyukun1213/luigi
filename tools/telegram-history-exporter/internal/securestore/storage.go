// Package securestore provides the exporter's passphrase-encrypted gotd
// session storage and path checks that keep session files out of luigi state.
package securestore

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sync"

	"github.com/gotd/td/session"
	"golang.org/x/crypto/argon2"
)

const (
	// FormatVersion is the envelope version written by this package.
	FormatVersion = 1

	envelopeType = "telegram-history-exporter/session"
	kdfArgon2id  = "argon2id"

	saltSize  = 16
	keySize   = 32
	nonceSize = 12

	// The parameters are part of every envelope, so later releases can raise
	// the cost without making existing sessions unreadable.
	defaultArgonTime    uint32 = 3
	defaultArgonMemory  uint32 = 64 * 1024 // KiB
	defaultArgonThreads uint8  = 2
)

var (
	// ErrInvalidPassphrase means the ciphertext failed authenticated
	// decryption. A wrong passphrase and a modified ciphertext are
	// indistinguishable by design.
	ErrInvalidPassphrase = errors.New("session decryption failed: incorrect passphrase or damaged session file")
	// ErrCorrupt means the file is not a valid encrypted session envelope.
	ErrCorrupt = errors.New("encrypted session file is malformed")
	// ErrUnsupportedVersion means the envelope was written by a newer format.
	ErrUnsupportedVersion = errors.New("encrypted session format version is not supported")
	// ErrUnsupportedKDF means the envelope names an unknown key derivation.
	ErrUnsupportedKDF = errors.New("encrypted session key derivation is not supported")
)

type header struct {
	Type      string `json:"type"`
	Version   int    `json:"version"`
	KDF       string `json:"kdf"`
	Time      uint32 `json:"time"`
	MemoryKiB uint32 `json:"memoryKiB"`
	Threads   uint8  `json:"threads"`
	Salt      []byte `json:"salt"`
}

type envelope struct {
	header
	Nonce      []byte `json:"nonce"`
	Ciphertext []byte `json:"ciphertext"`
}

// Storage is a gotd session.Storage that encrypts every saved state with a
// passphrase-derived key. Writes replace the file atomically.
type Storage struct {
	path       string
	passphrase []byte
	mu         sync.Mutex
}

// New creates an encrypted session store at path. The caller remains
// responsible for validating path with ResolveSessionPath.
func New(path string, passphrase []byte) (*Storage, error) {
	if path == "" {
		return nil, errors.New("session path is empty")
	}
	if len(passphrase) == 0 {
		return nil, errors.New("session passphrase is empty")
	}
	return &Storage{
		path:       path,
		passphrase: append([]byte(nil), passphrase...),
	}, nil
}

// LoadSession implements gotd's session.Storage. A missing file is reported as
// session.ErrNotFound so gotd can start a fresh authorization.
func (s *Storage) LoadSession(ctx context.Context) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	raw, err := os.ReadFile(s.path)
	if errors.Is(err, os.ErrNotExist) {
		return nil, session.ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("read encrypted session: %w", err)
	}
	if len(raw) == 0 {
		return nil, ErrCorrupt
	}

	plain, err := s.decrypt(raw)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return plain, nil
}

// StoreSession implements gotd's session.Storage. gotd passes nil to erase a
// logged-out session, which removes the local file.
func (s *Storage) StoreSession(ctx context.Context, data []byte) error {
	if err := ctx.Err(); err != nil {
		return err
	}

	s.mu.Lock()
	defer s.mu.Unlock()

	if len(data) == 0 {
		err := os.Remove(s.path)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("remove encrypted session: %w", err)
		}
		return nil
	}

	raw, err := s.encrypt(data)
	if err != nil {
		return err
	}
	if err := writeFileAtomic(s.path, raw); err != nil {
		return err
	}
	return nil
}

func (s *Storage) encrypt(plaintext []byte) ([]byte, error) {
	salt := make([]byte, saltSize)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return nil, fmt.Errorf("generate session salt: %w", err)
	}
	nonce := make([]byte, nonceSize)
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, fmt.Errorf("generate session nonce: %w", err)
	}

	h := header{
		Type:      envelopeType,
		Version:   FormatVersion,
		KDF:       kdfArgon2id,
		Time:      defaultArgonTime,
		MemoryKiB: defaultArgonMemory,
		Threads:   defaultArgonThreads,
		Salt:      salt,
	}
	env := envelope{header: h, Nonce: nonce}

	block, err := s.cipher(h)
	if err != nil {
		return nil, err
	}
	aad, err := json.Marshal(h)
	if err != nil {
		return nil, fmt.Errorf("encode session header: %w", err)
	}
	env.Ciphertext = block.Seal(nil, nonce, plaintext, aad)

	raw, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("encode encrypted session: %w", err)
	}
	return append(raw, '\n'), nil
}

func (s *Storage) decrypt(raw []byte) ([]byte, error) {
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	var env envelope
	if err := decoder.Decode(&env); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrCorrupt, err)
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		return nil, ErrCorrupt
	}

	if env.Type != envelopeType {
		return nil, ErrCorrupt
	}
	if env.Version != FormatVersion {
		if env.Version > FormatVersion {
			return nil, ErrUnsupportedVersion
		}
		return nil, ErrCorrupt
	}
	if env.KDF != kdfArgon2id {
		return nil, ErrUnsupportedKDF
	}
	if env.Time == 0 || env.Time > 10 ||
		env.MemoryKiB < 8*1024 || env.MemoryKiB > 1024*1024 ||
		env.Threads == 0 || env.Threads > 16 {
		return nil, ErrCorrupt
	}
	if len(env.Salt) != saltSize || len(env.Nonce) != nonceSize || len(env.Ciphertext) < 16 {
		return nil, ErrCorrupt
	}

	block, err := s.cipher(env.header)
	if err != nil {
		return nil, err
	}
	aad, err := json.Marshal(env.header)
	if err != nil {
		return nil, fmt.Errorf("encode session header: %w", err)
	}
	plain, err := block.Open(nil, env.Nonce, env.Ciphertext, aad)
	if err != nil {
		return nil, ErrInvalidPassphrase
	}
	return plain, nil
}

func (s *Storage) cipher(h header) (cipher.AEAD, error) {
	key := argon2.IDKey(s.passphrase, h.Salt, h.Time, h.MemoryKiB, h.Threads, keySize)
	defer clear(key)

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("create session cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("create session authenticator: %w", err)
	}
	return aead, nil
}

func writeFileAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create session directory: %w", err)
	}

	temp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("create encrypted session temporary file: %w", err)
	}
	tempPath := temp.Name()
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tempPath)
		}
	}()

	if err := temp.Chmod(0o600); err != nil {
		_ = temp.Close()
		return fmt.Errorf("protect encrypted session temporary file: %w", err)
	}
	if _, err := temp.Write(data); err != nil {
		_ = temp.Close()
		return fmt.Errorf("write encrypted session: %w", err)
	}
	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		return fmt.Errorf("flush encrypted session: %w", err)
	}
	if err := temp.Close(); err != nil {
		return fmt.Errorf("close encrypted session: %w", err)
	}
	if err := os.Rename(tempPath, path); err != nil {
		return fmt.Errorf("publish encrypted session: %w", err)
	}
	keep = true
	return nil
}
