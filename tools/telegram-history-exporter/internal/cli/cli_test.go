package cli

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gotd/td/telegram"
	"github.com/gotd/td/tgerr"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/exporter"
	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/telegramtest"
)

const (
	fakeSessionPassphrase = "fake session passphrase for commands"
	fakeWrongPassphrase   = "wrong fake session passphrase"
	fakeTwoFactor         = "fake two factor password"
)

type fakePrompter struct {
	mu          sync.Mutex
	interactive bool
	answers     []string
	prompts     []string
	lines       []string
	linePrompts []string
	lineHook    func()
}

func (p *fakePrompter) Interactive() bool {
	return p.interactive
}

// ReadLine supplies scripted chooser input. A nil/empty line script yields
// io.EOF, matching a closed non-interactive stdin.
func (p *fakePrompter) ReadLine(ctx context.Context, prompt string) (string, error) {
	p.mu.Lock()
	hook := p.lineHook
	p.mu.Unlock()
	if hook != nil {
		hook()
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if !p.interactive {
		return "", errors.New("line prompt called without interactive input")
	}
	p.linePrompts = append(p.linePrompts, prompt)
	if len(p.lines) == 0 {
		return "", io.EOF
	}
	line := p.lines[0]
	p.lines = p.lines[1:]
	return line, nil
}

func (p *fakePrompter) linePromptCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.linePrompts)
}

func (p *fakePrompter) ReadSecret(prompt string) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.interactive {
		return "", errors.New("prompt called without interactive input")
	}
	p.prompts = append(p.prompts, prompt)
	if len(p.answers) == 0 {
		return "", errors.New("unexpected prompt: " + prompt)
	}
	answer := p.answers[0]
	p.answers = p.answers[1:]
	return answer, nil
}

func (p *fakePrompter) promptCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.prompts)
}

func baseEnv(extra map[string]string) map[string]string {
	env := map[string]string{
		exporter.EnvAPIID:   strconv.Itoa(telegramtest.DefaultAPIID),
		exporter.EnvAPIHash: telegramtest.DefaultAPIHash,
	}
	for key, value := range extra {
		env[key] = value
	}
	return env
}

type commandResult struct {
	code   int
	stdout string
	stderr string
	prompt *fakePrompter
}

func runCommand(
	t *testing.T,
	srv *telegramtest.Server,
	env map[string]string,
	prompt *fakePrompter,
	args ...string,
) commandResult {
	t.Helper()
	return runCommandInRoot(t, srv, env, prompt, t.TempDir(), args...)
}

func runCommandInRoot(
	t *testing.T,
	srv *telegramtest.Server,
	env map[string]string,
	prompt *fakePrompter,
	sessionRoot string,
	args ...string,
) commandResult {
	t.Helper()
	var stdout, stderr bytes.Buffer
	opts := telegram.Options{}
	if srv != nil {
		opts = srv.TelegramOptions()
	}
	app := NewApp(&stdout, &stderr, func(name string) string { return env[name] }, prompt, opts)
	app.SessionRoot = sessionRoot
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	code := app.Run(ctx, args)
	return commandResult{code: code, stdout: stdout.String(), stderr: stderr.String(), prompt: prompt}
}

func assertNoSecrets(t *testing.T, output string, secrets ...string) {
	t.Helper()
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		if strings.Contains(output, secret) {
			t.Errorf("output leaks a credential or secret: %q", secret)
		}
	}
}

func commandSecrets(extra ...string) []string {
	all := []string{
		strconv.Itoa(telegramtest.DefaultAPIID),
		telegramtest.DefaultAPIHash,
		telegramtest.DefaultPhone,
		telegramtest.DefaultCode,
		fakeTwoFactor,
		fakeSessionPassphrase,
		fakeWrongPassphrase,
	}
	return append(all, extra...)
}

func TestHelpListsCommandsWithoutExposingEnvironmentSecrets(t *testing.T) {
	env := baseEnv(map[string]string{
		exporter.EnvSessionPassphrase: fakeSessionPassphrase,
	})
	tests := []struct {
		name     string
		args     []string
		contains string
	}{
		{name: "root", args: []string{"help"}, contains: "Usage: telegram-history-exporter"},
		{name: "root long flag", args: []string{"--help"}, contains: "Usage: telegram-history-exporter"},
		{name: "login", args: []string{"login", "--help"}, contains: "--method qr|phone"},
		{name: "logout", args: []string{"logout", "--help"}, contains: "--session PATH"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			prompt := &fakePrompter{interactive: true}
			result := runCommand(t, nil, env, prompt, tc.args...)
			if result.code != 0 {
				t.Fatalf("exit code = %d, want 0; stderr: %s", result.code, result.stderr)
			}
			if !strings.Contains(result.stdout, tc.contains) {
				t.Fatalf("help output does not contain %q", tc.contains)
			}
			if result.stderr != "" {
				t.Fatalf("help wrote to stderr: %s", result.stderr)
			}
			assertNoSecrets(t, result.stdout+result.stderr, commandSecrets()...)
		})
	}
}

func TestPhoneLoginWithTwoFactorUsesPromptsAndWritesNoSessionFile(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{Password: fakeTwoFactor})
	prompt := &fakePrompter{
		interactive: true,
		answers:     []string{telegramtest.DefaultPhone, telegramtest.DefaultCode, fakeTwoFactor},
	}
	dir := t.TempDir()
	previous, err := os.Getwd()
	if err != nil {
		t.Fatalf("Getwd: %v", err)
	}
	if err := os.Chdir(dir); err != nil {
		t.Fatalf("Chdir: %v", err)
	}
	t.Cleanup(func() { _ = os.Chdir(previous) })
	before, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("snapshot working directory: %v", err)
	}

	result := runCommand(t, srv, baseEnv(nil), prompt, "login", "--method", "phone")
	after, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("snapshot working directory after login: %v", err)
	}
	if result.code != 0 {
		t.Fatalf("exit code = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if result.stderr != "" {
		t.Fatalf("successful login wrote to stderr: %s", result.stderr)
	}
	if !strings.Contains(result.stdout, "Fake Exporter (@fake_exporter)") ||
		!strings.Contains(result.stdout, "in memory only") {
		t.Fatalf("unexpected success output: %s", result.stdout)
	}
	if prompt.promptCount() != 3 {
		t.Fatalf("prompt count = %d, want phone, code and two-factor prompts", prompt.promptCount())
	}
	if len(before) != 0 || len(after) != 0 {
		t.Fatalf("in-memory login wrote files: before=%v after=%v", before, after)
	}
	if !srv.Authorized() || srv.Count("auth.signIn") != 1 || srv.Count("auth.checkPassword") != 1 {
		t.Fatalf("unexpected Telegram calls: signIn=%d checkPassword=%d authorized=%v",
			srv.Count("auth.signIn"), srv.Count("auth.checkPassword"), srv.Authorized())
	}
	assertNoSecrets(t, result.stdout+result.stderr, commandSecrets()...)
}

func TestQRLoginDisplaysTerminalCodeAndPromptsForTwoFactor(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{Password: fakeTwoFactor})
	env := baseEnv(nil)
	prompt := &fakePrompter{interactive: true, answers: []string{fakeTwoFactor}}

	result := runCommand(t, srv, env, prompt, "login", "--method", "qr")
	if result.code != 0 {
		t.Fatalf("exit code = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if result.stderr != "" {
		t.Fatalf("successful QR login wrote to stderr: %s", result.stderr)
	}
	if !strings.Contains(result.stdout, "Scan this QR code with Telegram") ||
		!strings.Contains(result.stdout, "Waiting for Telegram authorization") ||
		!strings.Contains(result.stdout, "Logged in to Telegram as Fake Exporter") {
		t.Fatalf("unexpected QR login output: %s", result.stdout)
	}
	if !strings.Contains(result.stdout, "\x1b[2J\x1b[H") {
		t.Fatal("QR login does not clear the previous rotated code")
	}
	if !strings.Contains(result.stdout, "\x1b[30;47m") ||
		(!strings.Contains(result.stdout, "█") && !strings.Contains(result.stdout, "▀") && !strings.Contains(result.stdout, "▄")) {
		t.Fatal("QR login did not render the code to the terminal")
	}
	if prompt.promptCount() != 1 {
		t.Fatalf("QR login prompted %d times, want one two-factor prompt", prompt.promptCount())
	}
	if !srv.Authorized() || srv.Count("auth.checkPassword") != 1 {
		t.Fatalf("QR login did not complete two-factor authentication: authorized=%v checkPassword=%d",
			srv.Authorized(), srv.Count("auth.checkPassword"))
	}
	assertNoSecrets(t, result.stdout+result.stderr, "fake-qr-login-token", "tg://login?token=")
	assertNoSecrets(t, result.stdout+result.stderr, commandSecrets()...)
}

func TestNamedSessionPromptRoundTripReopenAndWrongPassphrase(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	env := baseEnv(nil)
	sessionRoot := t.TempDir()
	sessionPath := filepath.Join(sessionRoot, "private", "exporter.session")

	firstPrompt := &fakePrompter{
		interactive: true,
		answers: []string{
			fakeSessionPassphrase,
			fakeSessionPassphrase,
			telegramtest.DefaultPhone,
			telegramtest.DefaultCode,
		},
	}
	first := runCommandInRoot(t, srv, env, firstPrompt, sessionRoot, "login", "--method", "phone", "--session", sessionPath)
	if first.code != 0 {
		t.Fatalf("first login exit code = %d, want 0; stderr: %s", first.code, first.stderr)
	}
	if !strings.Contains(first.stdout, "Encrypted session saved to "+sessionPath) {
		t.Fatalf("unexpected first login output: %s", first.stdout)
	}
	if firstPrompt.promptCount() != 4 {
		t.Fatalf("first login prompts = %d, want phone, code, passphrase and confirmation", firstPrompt.promptCount())
	}
	if !srv.Authorized() || srv.Count("auth.signIn") != 1 {
		t.Fatal("first login did not authorize the synthetic account")
	}
	raw, err := os.ReadFile(sessionPath)
	if err != nil {
		t.Fatalf("read encrypted session: %v", err)
	}
	if len(raw) == 0 || bytes.Contains(raw, []byte(`"AuthKey"`)) ||
		bytes.Contains(raw, []byte(`"PhoneNumber"`)) {
		t.Fatal("named session does not look encrypted at rest")
	}
	for _, secret := range commandSecrets() {
		if bytes.Contains(raw, []byte(secret)) {
			t.Fatalf("encrypted session file contains a secret: %q", secret)
		}
	}

	reopenPrompt := &fakePrompter{interactive: true, answers: []string{fakeSessionPassphrase}}
	reopen := runCommandInRoot(t, srv, env, reopenPrompt, sessionRoot, "login", "--method", "phone", "--session", sessionPath)
	if reopen.code != 0 {
		t.Fatalf("reopen exit code = %d, want 0; stderr: %s", reopen.code, reopen.stderr)
	}
	if !strings.Contains(reopen.stdout, "Reopened the encrypted Telegram session for Fake Exporter") {
		t.Fatalf("unexpected reopen output: %s", reopen.stdout)
	}
	if reopenPrompt.promptCount() != 1 {
		t.Fatalf("reopen prompts = %d, want only the passphrase", reopenPrompt.promptCount())
	}
	if srv.Count("auth.signIn") != 1 || srv.Count("auth.sendCode") != 1 {
		t.Fatalf("reopen started a new login: sendCode=%d signIn=%d",
			srv.Count("auth.sendCode"), srv.Count("auth.signIn"))
	}
	assertNoSecrets(t, reopen.stdout+reopen.stderr, commandSecrets()...)

	before, err := os.ReadFile(sessionPath)
	if err != nil {
		t.Fatalf("read session before wrong passphrase: %v", err)
	}
	wrongPrompt := &fakePrompter{interactive: true, answers: []string{fakeWrongPassphrase}}
	wrong := runCommandInRoot(t, srv, env, wrongPrompt, sessionRoot, "login", "--method", "phone", "--session", sessionPath)
	if wrong.code != 1 {
		t.Fatalf("wrong-passphrase exit code = %d, want 1", wrong.code)
	}
	if wrong.stdout != "" {
		t.Fatalf("wrong passphrase wrote to stdout: %s", wrong.stdout)
	}
	if !strings.Contains(wrong.stderr, "incorrect") || !strings.Contains(wrong.stderr, "left unchanged") {
		t.Fatalf("wrong-passphrase error is not clear: %s", wrong.stderr)
	}
	assertNoSecrets(t, wrong.stdout+wrong.stderr, commandSecrets()...)
	after, err := os.ReadFile(sessionPath)
	if err != nil {
		t.Fatalf("read session after wrong passphrase: %v", err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("wrong passphrase changed the saved session")
	}
	if srv.Count("auth.signIn") != 1 {
		t.Fatal("wrong passphrase reached Telegram login")
	}

	lastPrompt := &fakePrompter{interactive: true, answers: []string{fakeSessionPassphrase}}
	last := runCommandInRoot(t, srv, env, lastPrompt, sessionRoot, "login", "--method", "phone", "--session", sessionPath)
	if last.code != 0 || !strings.Contains(last.stdout, "Reopened") {
		t.Fatalf("correct passphrase no longer opens session: code=%d stdout=%s stderr=%s",
			last.code, last.stdout, last.stderr)
	}
}

func TestPassphraseConfirmationMismatchDoesNotCreateSession(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	sessionRoot := t.TempDir()
	sessionPath := filepath.Join(sessionRoot, "state", "exporter.session")
	prompt := &fakePrompter{
		interactive: true,
		answers: []string{
			fakeSessionPassphrase,
			"a different fake confirmation",
			telegramtest.DefaultPhone,
			telegramtest.DefaultCode,
		},
	}
	result := runCommandInRoot(t, srv, baseEnv(nil), prompt, sessionRoot, "login", "--method", "phone", "--session", sessionPath)
	if result.code != 1 {
		t.Fatalf("exit code = %d, want 1", result.code)
	}
	if !strings.Contains(result.stderr, "do not match") {
		t.Fatalf("unexpected mismatch error: %s", result.stderr)
	}
	if _, err := os.Stat(sessionPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("session file exists after mismatched confirmation: %v", err)
	}
	if srv.Count("auth.sendCode") != 0 || srv.Count("auth.signIn") != 0 {
		t.Fatal("mismatched confirmation reached Telegram login")
	}
	assertNoSecrets(t, result.stdout+result.stderr, commandSecrets("a different fake confirmation")...)
}

func TestSessionPathMustBeOutsideRepositoryAndLuigiData(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	tests := []struct {
		name     string
		prepare  func(t *testing.T, root string)
		relative string
		want     string
	}{
		{
			name:     "repository",
			prepare:  func(t *testing.T, root string) { mustMkdir(t, filepath.Join(root, ".git")) },
			relative: filepath.Join("nested", "exporter.session"),
			want:     "outside the repository",
		},
		{
			name: "luigi data directory",
			prepare: func(t *testing.T, root string) {
				if err := os.WriteFile(filepath.Join(root, "luigi.db"), []byte("fake"), 0o600); err != nil {
					t.Fatalf("write luigi.db: %v", err)
				}
			},
			relative: filepath.Join("nested", "exporter.session"),
			want:     "outside the luigi data directory",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			tc.prepare(t, root)
			prompt := &fakePrompter{interactive: true}
			result := runCommand(t, srv, baseEnv(nil), prompt,
				"login", "--method", "phone", "--session", filepath.Join(root, tc.relative))
			if result.code != 1 {
				t.Fatalf("exit code = %d, want 1", result.code)
			}
			if !strings.Contains(result.stderr, tc.want) {
				t.Fatalf("stderr = %q, want %q", result.stderr, tc.want)
			}
			if prompt.promptCount() != 0 {
				t.Fatalf("prompted %d times before validating the session path", prompt.promptCount())
			}
			if srv.Count("auth.sendCode") != 0 {
				t.Fatal("forbidden session path reached Telegram")
			}
		})
	}
}

func TestSessionPathMustBeInsideExporterPrivateDirectory(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	sessionPath := filepath.Join(t.TempDir(), "exporter.session")
	result := runCommand(t, srv, baseEnv(nil), &fakePrompter{interactive: true},
		"login", "--method", "phone", "--session", sessionPath)
	if result.code != 1 {
		t.Fatalf("exit code = %d, want 1", result.code)
	}
	if !strings.Contains(result.stderr, "private session directory") {
		t.Fatalf("unexpected path-policy error: %s", result.stderr)
	}
	if srv.Count("auth.sendCode") != 0 {
		t.Fatal("a path outside the exporter session directory reached Telegram")
	}
	assertNoSecrets(t, result.stdout+result.stderr, commandSecrets()...)
}

func TestLogoutCommandRevokesRemoteLoginAndRemovesFile(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	env := baseEnv(map[string]string{exporter.EnvSessionPassphrase: fakeSessionPassphrase})
	sessionRoot := t.TempDir()
	sessionPath := filepath.Join(sessionRoot, "state", "exporter.session")
	loginPrompt := &fakePrompter{
		interactive: true,
		answers:     []string{telegramtest.DefaultPhone, telegramtest.DefaultCode},
	}
	login := runCommandInRoot(t, srv, env, loginPrompt, sessionRoot, "login", "--method", "phone", "--session", sessionPath)
	if login.code != 0 {
		t.Fatalf("login exit code = %d, want 0; stderr: %s", login.code, login.stderr)
	}
	assertNoSecrets(t, login.stdout+login.stderr, commandSecrets()...)

	logoutPrompt := &fakePrompter{interactive: false}
	logout := runCommandInRoot(t, srv, env, logoutPrompt, sessionRoot, "logout", "--session", sessionPath)
	if logout.code != 0 {
		t.Fatalf("logout exit code = %d, want 0; stderr: %s", logout.code, logout.stderr)
	}
	if logout.stderr != "" {
		t.Fatalf("successful logout wrote to stderr: %s", logout.stderr)
	}
	if !strings.Contains(logout.stdout, "Revoked the Telegram login and removed local session state") {
		t.Fatalf("unexpected logout output: %s", logout.stdout)
	}
	if srv.Authorized() || srv.Count("auth.logOut") != 1 {
		t.Fatalf("remote logout was not performed: authorized=%v logOut=%d", srv.Authorized(), srv.Count("auth.logOut"))
	}
	if _, err := os.Stat(sessionPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("session file exists after logout: %v", err)
	}
	assertNoSecrets(t, logout.stdout+logout.stderr, commandSecrets()...)
}

func TestLogoutRemoteFailureWarnsAndRemovesLocalState(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	env := baseEnv(map[string]string{exporter.EnvSessionPassphrase: fakeSessionPassphrase})
	sessionRoot := t.TempDir()
	sessionPath := filepath.Join(sessionRoot, "exporter.session")
	loginPrompt := &fakePrompter{
		interactive: true,
		answers:     []string{telegramtest.DefaultPhone, telegramtest.DefaultCode},
	}
	if login := runCommandInRoot(t, srv, env, loginPrompt, sessionRoot, "login", "--method", "phone", "--session", sessionPath); login.code != 0 {
		t.Fatalf("login exit code = %d, want 0; stderr: %s", login.code, login.stderr)
	}
	srv.SetLogoutError(tgerr.New(500, "INTERNAL"))

	logout := runCommandInRoot(t, srv, env, &fakePrompter{interactive: false}, sessionRoot, "logout", "--session", sessionPath)
	if logout.code != 1 {
		t.Fatalf("logout exit code = %d, want 1", logout.code)
	}
	if !strings.Contains(logout.stderr, "warning: Telegram did not confirm revocation") ||
		!strings.Contains(logout.stderr, "Removed local session state at "+sessionPath) {
		t.Fatalf("logout did not warn clearly and report local removal: %s", logout.stderr)
	}
	if _, err := os.Stat(sessionPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("session file exists after failed remote logout: %v", err)
	}
	if srv.Count("auth.logOut") != 1 {
		t.Fatalf("auth.logOut calls = %d, want 1", srv.Count("auth.logOut"))
	}
	assertNoSecrets(t, logout.stdout+logout.stderr, commandSecrets()...)
}

func TestLogoutWrongPassphraseLeavesRemoteAndLocalStateUntouched(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	env := baseEnv(map[string]string{exporter.EnvSessionPassphrase: fakeSessionPassphrase})
	sessionRoot := t.TempDir()
	sessionPath := filepath.Join(sessionRoot, "exporter.session")
	loginPrompt := &fakePrompter{
		interactive: true,
		answers:     []string{telegramtest.DefaultPhone, telegramtest.DefaultCode},
	}
	if login := runCommandInRoot(t, srv, env, loginPrompt, sessionRoot, "login", "--method", "phone", "--session", sessionPath); login.code != 0 {
		t.Fatalf("login exit code = %d, want 0; stderr: %s", login.code, login.stderr)
	}
	before, err := os.ReadFile(sessionPath)
	if err != nil {
		t.Fatalf("read saved session: %v", err)
	}
	wrongEnv := baseEnv(map[string]string{exporter.EnvSessionPassphrase: fakeWrongPassphrase})
	logout := runCommandInRoot(t, srv, wrongEnv, &fakePrompter{interactive: false}, sessionRoot, "logout", "--session", sessionPath)
	if logout.code != 1 {
		t.Fatalf("logout exit code = %d, want 1", logout.code)
	}
	if !strings.Contains(logout.stderr, "incorrect") || !strings.Contains(logout.stderr, "left unchanged") {
		t.Fatalf("unexpected wrong-passphrase logout error: %s", logout.stderr)
	}
	if srv.Count("auth.logOut") != 0 || !srv.Authorized() {
		t.Fatal("wrong passphrase reached remote logout")
	}
	after, err := os.ReadFile(sessionPath)
	if err != nil {
		t.Fatalf("read session after wrong-passphrase logout: %v", err)
	}
	if !bytes.Equal(before, after) {
		t.Fatal("wrong-passphrase logout modified the session file")
	}
}

func TestLogoutRequiresExistingNamedSession(t *testing.T) {
	sessionRoot := t.TempDir()
	sessionPath := filepath.Join(sessionRoot, "missing.session")
	result := runCommandInRoot(t, nil, baseEnv(map[string]string{exporter.EnvSessionPassphrase: fakeSessionPassphrase}), &fakePrompter{interactive: false}, sessionRoot,
		"logout", "--session", sessionPath)
	if result.code != 1 {
		t.Fatalf("exit code = %d, want 1", result.code)
	}
	if !strings.Contains(result.stderr, "no saved Telegram session at "+sessionPath) {
		t.Fatalf("unexpected missing-session error: %s", result.stderr)
	}
	missingFlag := runCommand(t, nil, baseEnv(nil), &fakePrompter{interactive: false}, "logout")
	if missingFlag.code != 2 || !strings.Contains(missingFlag.stderr, "logout requires --session PATH") {
		t.Fatalf("missing --session result = code %d stderr %q", missingFlag.code, missingFlag.stderr)
	}
}

func TestCredentialFlagsAreRejectedWithoutEchoingTheirValues(t *testing.T) {
	const flagSecret = "a-fake-secret-that-must-not-be-echoed"
	tests := [][]string{
		{"login", "--method", "phone", "--passphrase", flagSecret},
		{"login", "--method", "phone", "--password=" + flagSecret},
		{"login", "--session-passphrase", flagSecret},
		{"login", "--api-hash", flagSecret},
		{"login", "--phone", flagSecret},
		{"login", "--code=" + flagSecret},
		{"logout", "--session", "unused.session", "--passphrase", flagSecret},
	}
	env := baseEnv(map[string]string{exporter.EnvSessionPassphrase: fakeSessionPassphrase})
	for i, args := range tests {
		t.Run("case-"+strconv.Itoa(i), func(t *testing.T) {
			result := runCommand(t, nil, env, &fakePrompter{interactive: true}, args...)
			if result.code != 2 {
				t.Fatalf("%v exit code = %d, want 2", args, result.code)
			}
			if !strings.Contains(result.stderr, "never command arguments") {
				t.Fatalf("unexpected credential-flag error: %s", result.stderr)
			}
			if strings.Contains(result.stdout+result.stderr, flagSecret) {
				t.Fatal("rejected credential value was echoed")
			}
		})
	}
}

func TestMissingOrInvalidApplicationCredentialsFailClearly(t *testing.T) {
	tests := []struct {
		name string
		env  map[string]string
		want string
	}{
		{
			name: "missing id",
			env:  map[string]string{exporter.EnvAPIHash: telegramtest.DefaultAPIHash},
			want: exporter.EnvAPIID + " is not set",
		},
		{
			name: "invalid id",
			env:  map[string]string{exporter.EnvAPIID: "not-a-number-12345678", exporter.EnvAPIHash: telegramtest.DefaultAPIHash},
			want: exporter.EnvAPIID + " must be a positive integer",
		},
		{
			name: "missing hash",
			env:  map[string]string{exporter.EnvAPIID: strconv.Itoa(telegramtest.DefaultAPIID)},
			want: exporter.EnvAPIHash + " is not set",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			result := runCommand(t, nil, tc.env, &fakePrompter{interactive: true}, "login", "--method", "phone")
			if result.code != 1 {
				t.Fatalf("exit code = %d, want 1", result.code)
			}
			if !strings.Contains(result.stderr, tc.want) {
				t.Fatalf("stderr = %q, want %q", result.stderr, tc.want)
			}
			assertNoSecrets(t, result.stdout+result.stderr, "not-a-number-12345678", telegramtest.DefaultAPIHash)
		})
	}
}

func TestPassphraseEnvironmentIsUsedWithoutPrompting(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	env := baseEnv(map[string]string{exporter.EnvSessionPassphrase: fakeSessionPassphrase})
	sessionRoot := t.TempDir()
	sessionPath := filepath.Join(sessionRoot, "exporter.session")
	prompt := &fakePrompter{
		interactive: true,
		answers:     []string{telegramtest.DefaultPhone, telegramtest.DefaultCode},
	}
	result := runCommandInRoot(t, srv, env, prompt, sessionRoot, "login", "--method", "phone", "--session", sessionPath)
	if result.code != 0 {
		t.Fatalf("exit code = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if prompt.promptCount() != 2 {
		t.Fatalf("prompts = %d, want only phone and code (passphrase came from environment)", prompt.promptCount())
	}
	assertNoSecrets(t, result.stdout+result.stderr, commandSecrets()...)
}

func TestNeverReadsGotdCLIStateOrSessionEnvironment(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	root := t.TempDir()
	tdDir := filepath.Join(root, ".td")
	mustMkdir(t, tdDir)
	sentinel := filepath.Join(tdDir, "session.json")
	sentinelContent := []byte("fake gotd/cli sentinel state that must stay untouched")
	if err := os.WriteFile(sentinel, sentinelContent, 0o600); err != nil {
		t.Fatalf("write gotd/cli sentinel: %v", err)
	}
	env := baseEnv(map[string]string{
		"HOME":         root,
		"USERPROFILE":  root,
		"SESSION_DIR":  tdDir,
		"SESSION_FILE": sentinel,
	})
	prompt := &fakePrompter{
		interactive: true,
		answers:     []string{telegramtest.DefaultPhone, telegramtest.DefaultCode},
	}
	result := runCommand(t, srv, env, prompt, "login", "--method", "phone")
	if result.code != 0 {
		t.Fatalf("exit code = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if !strings.Contains(result.stdout, "in memory only") {
		t.Fatalf("login did not use the exporter's own in-memory storage: %s", result.stdout)
	}
	if srv.Count("auth.signIn") != 1 {
		t.Fatal("login did not use the exporter's own Telegram client")
	}
	after, err := os.ReadFile(sentinel)
	if err != nil {
		t.Fatalf("read gotd/cli sentinel after login: %v", err)
	}
	if !bytes.Equal(after, sentinelContent) {
		t.Fatal("login changed the gotd/cli sentinel state")
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		t.Fatalf("read sentinel root: %v", err)
	}
	var names []string
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	if !reflect.DeepEqual(names, []string{".td"}) {
		t.Fatalf("login wrote unexpected files into the home directory: %v", names)
	}
	assertNoSecrets(t, result.stdout+result.stderr, string(sentinelContent))
}

func TestRedactorRemovesAllCredentialKinds(t *testing.T) {
	env := baseEnv(map[string]string{
		exporter.EnvSessionPassphrase: fakeSessionPassphrase,
	})
	var stdout, stderr bytes.Buffer
	app := NewApp(&stdout, &stderr, func(name string) string { return env[name] }, &fakePrompter{}, telegram.Options{})
	code := app.Run(context.Background(), []string{"help"})
	if code != 0 {
		t.Fatalf("help exit code = %d", code)
	}
	const promptedSecret = "a-fake-extra"
	for _, secret := range []string{
		fakeTwoFactor,
		telegramtest.DefaultPhone,
		telegramtest.DefaultCode,
		promptedSecret,
	} {
		app.redactor.add(secret)
	}
	known := []string{
		strconv.Itoa(telegramtest.DefaultAPIID),
		telegramtest.DefaultAPIHash,
		fakeSessionPassphrase,
		fakeTwoFactor,
		telegramtest.DefaultPhone,
		telegramtest.DefaultCode,
		promptedSecret,
	}
	message := strings.Join(known, " | ")
	cleaned := app.redact(message)
	assertNoSecrets(t, cleaned, known...)
	if !strings.Contains(cleaned, "[redacted]") {
		t.Fatalf("redactor did not mark removed values: %s", cleaned)
	}
}

func TestUnknownCommandAndInvalidOptionsUseExitCodeTwo(t *testing.T) {
	env := baseEnv(nil)
	tests := [][]string{
		{},
		{"nope"},
		{"login", "--method", "bogus"},
		{"login", "extra"},
		{"login", "--unknown"},
		{"logout", "extra"},
	}
	for _, args := range tests {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			result := runCommand(t, nil, env, &fakePrompter{interactive: true}, args...)
			if result.code != 2 {
				t.Fatalf("args %v exit code = %d, want 2; stderr: %s", args, result.code, result.stderr)
			}
		})
	}
}

func mustMkdir(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(path, 0o700); err != nil {
		t.Fatalf("mkdir %s: %v", path, err)
	}
}
