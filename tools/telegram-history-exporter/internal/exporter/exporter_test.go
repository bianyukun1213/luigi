package exporter_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/gotd/td/session"
	"github.com/gotd/td/telegram/auth/qrlogin"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/exporter"
	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/securestore"
	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/telegramtest"
)

type testCredentials struct {
	phone, code, password string
	mu                    sync.Mutex
	phoneCalls            int
	codeCalls             int
	passwordCalls         int
}

func (c *testCredentials) Phone(context.Context) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.phoneCalls++
	return c.phone, nil
}

func (c *testCredentials) Code(context.Context, *tg.AuthSentCode) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.codeCalls++
	return c.code, nil
}

func (c *testCredentials) Password(context.Context) (string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.passwordCalls++
	return c.password, nil
}

func testContext(t *testing.T) context.Context {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	t.Cleanup(cancel)
	return ctx
}

func phoneRequest(t *testing.T, srv *telegramtest.Server, creds exporter.Credentials) exporter.LoginRequest {
	t.Helper()
	return exporter.LoginRequest{
		APIID:         telegramtest.DefaultAPIID,
		APIHash:       telegramtest.DefaultAPIHash,
		Method:        exporter.MethodPhone,
		Credentials:   creds,
		ClientOptions: srv.TelegramOptions(),
	}
}

func TestPhoneLoginWithOptionalTwoFactor(t *testing.T) {
	ctx := testContext(t)
	srv := telegramtest.NewServer(t, telegramtest.Options{Password: "fake-2fa-password"})
	creds := &testCredentials{
		phone:    telegramtest.DefaultPhone,
		code:     telegramtest.DefaultCode,
		password: "fake-2fa-password",
	}
	req := phoneRequest(t, srv, creds)

	result, err := exporter.Login(ctx, req, nil)
	if err != nil {
		t.Fatalf("Login: %v", err)
	}
	if result.User == nil || result.User.ID != 424242 || result.Reused {
		t.Fatalf("unexpected login result: %+v", result)
	}
	if !srv.Authorized() {
		t.Fatal("Telegram exporter account is not authorized after login")
	}
	if got := srv.Count("auth.sendCode"); got != 1 {
		t.Fatalf("auth.sendCode calls = %d, want 1", got)
	}
	if got := srv.Count("auth.signIn"); got != 1 {
		t.Fatalf("auth.signIn calls = %d, want 1", got)
	}
	if got := srv.Count("auth.checkPassword"); got != 1 {
		t.Fatalf("auth.checkPassword calls = %d, want 1", got)
	}
	if creds.codeCalls != 1 || creds.passwordCalls != 1 {
		t.Fatalf("credential prompts = code:%d password:%d, want 1 each", creds.codeCalls, creds.passwordCalls)
	}
}

func TestPhoneLoginWithoutTwoFactor(t *testing.T) {
	ctx := testContext(t)
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	creds := &testCredentials{
		phone:    telegramtest.DefaultPhone,
		code:     telegramtest.DefaultCode,
		password: "unused",
	}

	result, err := exporter.Login(ctx, phoneRequest(t, srv, creds), nil)
	if err != nil {
		t.Fatalf("Login: %v", err)
	}
	if result.User == nil || result.Reused {
		t.Fatalf("unexpected login result: %+v", result)
	}
	if got := srv.Count("auth.checkPassword"); got != 0 {
		t.Fatalf("auth.checkPassword calls = %d, want 0", got)
	}
	if creds.passwordCalls != 0 {
		t.Fatalf("password prompt called %d times without 2FA", creds.passwordCalls)
	}
}

func TestQRLoginWithOptionalTwoFactor(t *testing.T) {
	ctx := testContext(t)
	srv := telegramtest.NewServer(t, telegramtest.Options{Password: "fake-2fa-password"})
	creds := &testCredentials{password: "fake-2fa-password"}
	var (
		mu     sync.Mutex
		tokens []qrlogin.Token
	)
	req := exporter.LoginRequest{
		APIID:         telegramtest.DefaultAPIID,
		APIHash:       telegramtest.DefaultAPIHash,
		Method:        exporter.MethodQR,
		Credentials:   creds,
		ClientOptions: srv.TelegramOptions(),
		ShowQR: func(_ context.Context, token qrlogin.Token) error {
			mu.Lock()
			tokens = append(tokens, token)
			mu.Unlock()
			return nil
		},
	}

	result, err := exporter.Login(ctx, req, nil)
	if err != nil {
		t.Fatalf("Login: %v", err)
	}
	mu.Lock()
	shown := len(tokens)
	mu.Unlock()
	if shown == 0 {
		t.Fatal("QR display callback was never called")
	}
	if result.User == nil || result.User.ID != 424242 || result.Reused {
		t.Fatalf("unexpected login result: %+v", result)
	}
	if !srv.Authorized() {
		t.Fatal("Telegram exporter account is not authorized after QR login")
	}
	if got := srv.Count("auth.exportLoginToken"); got < 2 {
		t.Fatalf("auth.exportLoginToken calls = %d, want token export and accepted import", got)
	}
	if got := srv.Count("auth.checkPassword"); got != 1 {
		t.Fatalf("auth.checkPassword calls = %d, want 1", got)
	}
	if creds.passwordCalls != 1 {
		t.Fatalf("password prompts = %d, want 1", creds.passwordCalls)
	}
}

func TestInMemoryLoginIsReusableInTheSameProcessWithoutDiskState(t *testing.T) {
	ctx := testContext(t)
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	memory := &session.StorageMemory{}
	req := phoneRequest(t, srv, &testCredentials{phone: telegramtest.DefaultPhone, code: telegramtest.DefaultCode})
	req.SessionStorage = memory

	first, err := exporter.Login(ctx, req, func(_ context.Context, authorized *exporter.Authorized) error {
		if authorized.Reused || authorized.Client == nil || authorized.User.ID != 424242 {
			t.Fatalf("unexpected first authorized handle: %+v", authorized)
		}
		user, err := authorized.Client.Self(ctx)
		if err != nil {
			return err
		}
		if user.ID != 424242 {
			t.Fatalf("reused client returned user %d, want 424242", user.ID)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("first Login: %v", err)
	}
	if first.Reused {
		t.Fatal("fresh in-memory login was marked as reused")
	}
	if raw, err := memory.Bytes(nil); err != nil || len(raw) == 0 {
		t.Fatalf("memory storage was not populated: len=%d err=%v", len(raw), err)
	}

	second, err := exporter.Login(ctx, req, func(_ context.Context, authorized *exporter.Authorized) error {
		if !authorized.Reused {
			t.Fatal("second in-memory login did not reuse authorization")
		}
		user, err := authorized.Client.Self(ctx)
		if err != nil {
			return err
		}
		if user.ID != 424242 {
			t.Fatalf("reused client returned user %d, want 424242", user.ID)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("second Login: %v", err)
	}
	if !second.Reused {
		t.Fatal("second in-memory login was not marked as reused")
	}
	if got := srv.Count("auth.signIn"); got != 1 {
		t.Fatalf("auth.signIn calls = %d, want 1 across both operations", got)
	}
	if got := srv.Count("auth.sendCode"); got != 1 {
		t.Fatalf("auth.sendCode calls = %d, want 1 across both operations", got)
	}
}

func TestNamedSessionReopensAndLogoutRevokesAndRemovesIt(t *testing.T) {
	ctx := testContext(t)
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	path := filepath.Join(t.TempDir(), "private", "exporter.session")
	storage, err := securestore.New(path, []byte("test session passphrase"))
	if err != nil {
		t.Fatalf("securestore.New: %v", err)
	}
	req := phoneRequest(t, srv, &testCredentials{phone: telegramtest.DefaultPhone, code: telegramtest.DefaultCode})
	req.SessionStorage = storage
	if _, err := exporter.Login(ctx, req, nil); err != nil {
		t.Fatalf("initial Login: %v", err)
	}
	encrypted, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read saved session: %v", err)
	}
	if len(encrypted) == 0 {
		t.Fatal("named session file is empty")
	}

	reopened, err := securestore.New(path, []byte("test session passphrase"))
	if err != nil {
		t.Fatalf("reopen securestore: %v", err)
	}
	reopenReq := req
	reopenReq.SessionStorage = reopened
	result, err := exporter.Login(ctx, reopenReq, func(_ context.Context, authorized *exporter.Authorized) error {
		if !authorized.Reused {
			t.Fatal("saved session was not recognized as already authorized")
		}
		return nil
	})
	if err != nil {
		t.Fatalf("reopen Login: %v", err)
	}
	if !result.Reused {
		t.Fatal("reopened login was not marked as reused")
	}
	if got := srv.Count("auth.signIn"); got != 1 {
		t.Fatalf("auth.signIn calls = %d, want 1 after reopen", got)
	}

	logoutResult, err := exporter.Logout(ctx, exporter.LogoutRequest{
		APIID:          req.APIID,
		APIHash:        req.APIHash,
		SessionStorage: reopened,
		ClientOptions:  req.ClientOptions,
	})
	if err != nil {
		t.Fatalf("Logout: %v", err)
	}
	if !logoutResult.RemoteRevoked || !logoutResult.LocalStateRemoved {
		t.Fatalf("unexpected logout result: %+v", logoutResult)
	}
	if srv.Authorized() {
		t.Fatal("Telegram exporter account is still authorized after logout")
	}
	if got := srv.Count("auth.logOut"); got != 1 {
		t.Fatalf("auth.logOut calls = %d, want 1", got)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("saved session still exists after logout: %v", err)
	}
}

func TestLogoutWarnsAndStillRemovesLocalStateWhenTelegramFails(t *testing.T) {
	ctx := testContext(t)
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	path := filepath.Join(t.TempDir(), "exporter.session")
	storage, err := securestore.New(path, []byte("test session passphrase"))
	if err != nil {
		t.Fatalf("securestore.New: %v", err)
	}
	req := phoneRequest(t, srv, &testCredentials{phone: telegramtest.DefaultPhone, code: telegramtest.DefaultCode})
	req.SessionStorage = storage
	if _, err := exporter.Login(ctx, req, nil); err != nil {
		t.Fatalf("Login: %v", err)
	}
	srv.SetLogoutError(tgerr.New(500, "INTERNAL"))

	result, err := exporter.Logout(ctx, exporter.LogoutRequest{
		APIID:          req.APIID,
		APIHash:        req.APIHash,
		SessionStorage: storage,
		ClientOptions:  req.ClientOptions,
	})
	var remote *exporter.RemoteLogoutError
	if !errors.As(err, &remote) {
		t.Fatalf("Logout error = %v, want *RemoteLogoutError", err)
	}
	if result.RemoteRevoked {
		t.Fatal("failed remote logout was reported as revoked")
	}
	if !result.LocalStateRemoved {
		t.Fatal("local state was not removed after remote failure")
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("saved session still exists after failed remote logout: %v", err)
	}
}

func TestWrongSessionPassphraseNeverStartsTelegramLogin(t *testing.T) {
	ctx := testContext(t)
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	path := filepath.Join(t.TempDir(), "exporter.session")
	right, err := securestore.New(path, []byte("right test passphrase"))
	if err != nil {
		t.Fatalf("securestore.New: %v", err)
	}
	req := phoneRequest(t, srv, &testCredentials{phone: telegramtest.DefaultPhone, code: telegramtest.DefaultCode})
	req.SessionStorage = right
	if _, err := exporter.Login(ctx, req, nil); err != nil {
		t.Fatalf("initial Login: %v", err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read saved session: %v", err)
	}
	signIns := srv.Count("auth.signIn")

	wrong, err := securestore.New(path, []byte("wrong test passphrase"))
	if err != nil {
		t.Fatalf("securestore.New wrong: %v", err)
	}
	wrongReq := req
	wrongReq.SessionStorage = wrong
	if _, err := exporter.Login(ctx, wrongReq, nil); !errors.Is(err, securestore.ErrInvalidPassphrase) {
		t.Fatalf("wrong-passphrase Login error = %v, want ErrInvalidPassphrase", err)
	}
	if got := srv.Count("auth.signIn"); got != signIns {
		t.Fatalf("wrong passphrase reached auth.signIn: before=%d after=%d", signIns, got)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read saved session after refusal: %v", err)
	}
	if string(before) != string(after) {
		t.Fatal("wrong-passphrase attempt changed the encrypted session file")
	}
}
