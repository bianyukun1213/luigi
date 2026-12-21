// Package cli implements the telegram-history-exporter command surface.
package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"

	"github.com/gotd/td/session"
	"github.com/gotd/td/telegram"
	"github.com/gotd/td/telegram/auth/qrlogin"
	"github.com/gotd/td/tg"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/exporter"
	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/securestore"
)

// SecretPrompter reads a sensitive value without echoing it. Interactive
// reports whether a real terminal is available for prompting.
type SecretPrompter interface {
	ReadSecret(prompt string) (string, error)
	Interactive() bool
}

// App is the testable exporter command-line application.
type App struct {
	Stdout        io.Writer
	Stderr        io.Writer
	Getenv        func(string) string
	Prompt        SecretPrompter
	ClientOptions telegram.Options

	redactor *redactor
}

// NewApp constructs the command application.
func NewApp(
	stdout, stderr io.Writer,
	getenv func(string) string,
	prompt SecretPrompter,
	clientOptions telegram.Options,
) *App {
	if getenv == nil {
		getenv = os.Getenv
	}
	return &App{
		Stdout:        stdout,
		Stderr:        stderr,
		Getenv:        getenv,
		Prompt:        prompt,
		ClientOptions: clientOptions,
		redactor:      &redactor{},
	}
}

const rootUsage = `Usage: telegram-history-exporter <command> [options]

Commands:
  login     Authorize a Telegram exporter account
  logout    Revoke a saved login and remove its encrypted session file
  help      Show this help

Environment:
  TELEGRAM_API_ID              Telegram application id (required)
  TELEGRAM_API_HASH            Telegram application hash (required)
  TELEGRAM_SESSION_PASSPHRASE  Passphrase for --session (otherwise prompted)
  TELEGRAM_2FA_PASSWORD        Optional two-factor password (otherwise prompted)

Run "telegram-history-exporter login --help" or
"telegram-history-exporter logout --help" for command options.
`

const loginUsage = `Usage: telegram-history-exporter login [--method qr|phone] [--session PATH]

  --method qr|phone  Authorization method (default: qr)
  --session PATH     Create or reopen an encrypted named session. The path
                     must be outside the repository and the luigi data
                     directory. Without --session the authorization stays in
                     memory only.

Phone login prompts for the phone number and login code; QR login displays a
code to scan in Telegram. Two-factor prompts appear only when Telegram asks.
For non-interactive use, TELEGRAM_PHONE, TELEGRAM_LOGIN_CODE and
TELEGRAM_2FA_PASSWORD can supply these values from the environment.

Credentials and passphrases are accepted only from prompts or environment
variables, never command arguments.
`

const logoutUsage = `Usage: telegram-history-exporter logout --session PATH

  --session PATH  The encrypted named session to revoke and remove.

Logout asks Telegram to revoke the saved authorization, then removes the local
session file. If Telegram cannot be reached or rejects the request, the local
file is still removed and a warning is printed.

The passphrase comes from TELEGRAM_SESSION_PASSPHRASE or a no-echo prompt.
`

// Run executes one command and returns its process exit code.
func (a *App) Run(ctx context.Context, args []string) int {
	if a.redactor == nil {
		a.redactor = &redactor{}
	}
	a.redactor.reset()
	a.seedRedactor()

	if len(args) == 0 {
		fmt.Fprint(a.Stderr, rootUsage)
		return 2
	}
	switch args[0] {
	case "help", "-h", "--help":
		fmt.Fprint(a.Stdout, rootUsage)
		return 0
	case "login":
		return a.runLogin(ctx, args[1:])
	case "logout":
		return a.runLogout(ctx, args[1:])
	default:
		a.errorf("unknown command %q", args[0])
		fmt.Fprint(a.Stderr, rootUsage)
		return 2
	}
}

func (a *App) runLogin(ctx context.Context, args []string) int {
	if rejected := a.rejectCredentialFlags(args); rejected {
		return 2
	}
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	methodFlag := fs.String("method", string(exporter.MethodQR), "qr or phone")
	sessionFlag := fs.String("session", "", "encrypted session path")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Fprint(a.Stdout, loginUsage)
			return 0
		}
		a.errorf("invalid login options: %v", err)
		fmt.Fprint(a.Stderr, loginUsage)
		return 2
	}
	if fs.NArg() != 0 {
		a.errorf("login does not accept positional arguments")
		return 2
	}
	method := exporter.Method(strings.TrimSpace(*methodFlag))
	if method != exporter.MethodQR && method != exporter.MethodPhone {
		a.errorf("--method must be qr or phone")
		return 2
	}
	if a.checkContext(ctx) {
		return 1
	}

	apiID, apiHash, err := a.applicationCredentials()
	if err != nil {
		a.printError(err)
		return 1
	}

	var (
		storage     session.Storage = &session.StorageMemory{}
		sessionPath string
	)
	if *sessionFlag != "" {
		resolved, err := securestore.ResolveSessionPath(*sessionFlag)
		if err != nil {
			a.printError(err)
			return 1
		}
		sessionPath = resolved
		_, statErr := os.Stat(sessionPath)
		exists := statErr == nil
		if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
			a.errorf("inspect session path: %v", statErr)
			return 1
		}
		passphrase, err := a.sessionPassphrase(!exists)
		if err != nil {
			a.printError(err)
			return 1
		}
		encrypted, err := securestore.New(sessionPath, []byte(passphrase))
		if err != nil {
			a.printError(err)
			return 1
		}
		if exists {
			if _, err := encrypted.LoadSession(ctx); err != nil {
				a.printSessionOpenError(err)
				return 1
			}
		}
		storage = encrypted
	}

	result, err := exporter.Login(ctx, exporter.LoginRequest{
		APIID:          apiID,
		APIHash:        apiHash,
		Method:         method,
		SessionStorage: storage,
		ClientOptions:  a.ClientOptions,
		Credentials:    &cliCredentials{app: a},
		ShowQR:         a.showQR,
	}, nil)
	if err != nil {
		if a.printSessionOpenError(err) {
			return 1
		}
		a.printError(err)
		return 1
	}

	name := formatUser(result.User)
	if sessionPath == "" {
		fmt.Fprintf(a.Stdout, "Logged in to Telegram as %s. The session is in memory only and ends with this process.\n", name)
	} else if result.Reused {
		fmt.Fprintf(a.Stdout, "Reopened the encrypted Telegram session for %s.\n", name)
	} else {
		fmt.Fprintf(a.Stdout, "Logged in to Telegram as %s. Encrypted session saved to %s.\n", name, sessionPath)
	}
	return 0
}

func (a *App) runLogout(ctx context.Context, args []string) int {
	if rejected := a.rejectCredentialFlags(args); rejected {
		return 2
	}
	fs := flag.NewFlagSet("logout", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	sessionFlag := fs.String("session", "", "encrypted session path")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Fprint(a.Stdout, logoutUsage)
			return 0
		}
		a.errorf("invalid logout options: %v", err)
		fmt.Fprint(a.Stderr, logoutUsage)
		return 2
	}
	if fs.NArg() != 0 {
		a.errorf("logout does not accept positional arguments")
		return 2
	}
	if *sessionFlag == "" {
		a.errorf("logout requires --session PATH")
		return 2
	}
	if a.checkContext(ctx) {
		return 1
	}

	apiID, apiHash, err := a.applicationCredentials()
	if err != nil {
		a.printError(err)
		return 1
	}
	sessionPath, err := securestore.ResolveSessionPath(*sessionFlag)
	if err != nil {
		a.printError(err)
		return 1
	}
	if _, err := os.Stat(sessionPath); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			a.errorf("no saved Telegram session at %s", sessionPath)
		} else {
			a.errorf("inspect saved Telegram session: %v", err)
		}
		return 1
	}
	passphrase, err := a.sessionPassphrase(false)
	if err != nil {
		a.printError(err)
		return 1
	}
	storage, err := securestore.New(sessionPath, []byte(passphrase))
	if err != nil {
		a.printError(err)
		return 1
	}
	if _, err := storage.LoadSession(ctx); err != nil {
		a.printSessionOpenError(err)
		return 1
	}

	result, err := exporter.Logout(ctx, exporter.LogoutRequest{
		APIID:          apiID,
		APIHash:        apiHash,
		SessionStorage: storage,
		ClientOptions:  a.ClientOptions,
	})
	if err == nil {
		fmt.Fprintf(a.Stdout, "Revoked the Telegram login and removed local session state at %s.\n", sessionPath)
		return 0
	}

	var remote *exporter.RemoteLogoutError
	if errors.As(err, &remote) {
		detail := a.redact(remote.Err.Error())
		if result.LocalStateRemoved {
			fmt.Fprintf(a.Stderr, "warning: Telegram did not confirm revocation: %s\nRemoved local session state at %s.\n", detail, sessionPath)
		} else {
			fmt.Fprintf(a.Stderr, "error: Telegram did not confirm revocation: %s\nLocal session state at %s could not be removed.\n", detail, sessionPath)
		}
		return 1
	}
	a.printError(err)
	return 1
}

func (a *App) showQR(_ context.Context, token qrlogin.Token) error {
	// Telegram rotates login tokens while we wait. Replace the previous code
	// instead of stacking expired QR images above the current one.
	fmt.Fprint(a.Stdout, "\x1b[2J\x1b[H")
	fmt.Fprintln(a.Stdout, "Scan this QR code with Telegram (Settings > Devices > Scan QR):")
	if err := renderQR(a.Stdout, token.URL()); err != nil {
		return err
	}
	fmt.Fprintln(a.Stdout, "Waiting for Telegram authorization...")
	return nil
}

func (a *App) applicationCredentials() (int, string, error) {
	rawID := strings.TrimSpace(a.Getenv(exporter.EnvAPIID))
	a.redactor.add(rawID)
	if rawID == "" {
		return 0, "", fmt.Errorf("%s is not set", exporter.EnvAPIID)
	}
	apiID, err := strconv.Atoi(rawID)
	if err != nil || apiID <= 0 {
		return 0, "", fmt.Errorf("%s must be a positive integer", exporter.EnvAPIID)
	}
	apiHash := strings.TrimSpace(a.Getenv(exporter.EnvAPIHash))
	a.redactor.add(apiHash)
	if apiHash == "" {
		return 0, "", fmt.Errorf("%s is not set", exporter.EnvAPIHash)
	}
	return apiID, apiHash, nil
}

func (a *App) sessionPassphrase(confirm bool) (string, error) {
	if value := a.Getenv(exporter.EnvSessionPassphrase); value != "" {
		a.redactor.add(value)
		return value, nil
	}
	if a.Prompt == nil || !a.Prompt.Interactive() {
		return "", fmt.Errorf("%s is not set and no interactive terminal is available", exporter.EnvSessionPassphrase)
	}
	first, err := a.Prompt.ReadSecret("Session passphrase: ")
	if err != nil {
		return "", fmt.Errorf("read session passphrase: %w", err)
	}
	a.redactor.add(first)
	if first == "" {
		return "", errors.New("session passphrase cannot be empty")
	}
	if confirm {
		second, err := a.Prompt.ReadSecret("Confirm session passphrase: ")
		if err != nil {
			return "", fmt.Errorf("read session passphrase confirmation: %w", err)
		}
		a.redactor.add(second)
		if first != second {
			return "", errors.New("session passphrases do not match")
		}
	}
	return first, nil
}

type cliCredentials struct {
	app *App
}

func (c *cliCredentials) Phone(context.Context) (string, error) {
	if value := strings.TrimSpace(c.app.Getenv(exporter.EnvPhone)); value != "" {
		c.app.redactor.add(value)
		return value, nil
	}
	value, err := c.app.readCredential(exporter.EnvPhone, "Phone number (input hidden): ")
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(value) == "" {
		return "", errors.New("phone number cannot be empty")
	}
	return strings.TrimSpace(value), nil
}

func (c *cliCredentials) Code(context.Context, *tg.AuthSentCode) (string, error) {
	if value := strings.TrimSpace(c.app.Getenv(exporter.EnvLoginCode)); value != "" {
		c.app.redactor.add(value)
		return value, nil
	}
	value, err := c.app.readCredential(exporter.EnvLoginCode, "Login code: ")
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(value) == "" {
		return "", errors.New("login code cannot be empty")
	}
	return strings.TrimSpace(value), nil
}

func (c *cliCredentials) Password(context.Context) (string, error) {
	if value := c.app.Getenv(exporter.EnvTwoFactorPassword); value != "" {
		c.app.redactor.add(value)
		return value, nil
	}
	value, err := c.app.readCredential(exporter.EnvTwoFactorPassword, "Two-factor password: ")
	if err != nil {
		return "", err
	}
	if value == "" {
		return "", errors.New("two-factor password cannot be empty")
	}
	return value, nil
}

func (a *App) readCredential(envName, prompt string) (string, error) {
	if a.Prompt == nil || !a.Prompt.Interactive() {
		return "", fmt.Errorf("%s is not set and no interactive terminal is available", envName)
	}
	value, err := a.Prompt.ReadSecret(prompt)
	if err != nil {
		return "", fmt.Errorf("read %s: %w", strings.ToLower(strings.ReplaceAll(envName, "_", " ")), err)
	}
	a.redactor.add(value)
	return value, nil
}

func (a *App) rejectCredentialFlags(args []string) bool {
	for _, arg := range args {
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		name := strings.TrimLeft(arg, "-")
		if index := strings.IndexByte(name, '='); index >= 0 {
			name = name[:index]
		}
		name = strings.ToLower(name)
		if strings.Contains(name, "pass") || strings.Contains(name, "hash") ||
			strings.Contains(name, "phone") || strings.Contains(name, "code") ||
			strings.Contains(name, "password") || name == "api-id" || name == "token" {
			a.errorf("credentials and passphrases are accepted only from prompts or environment variables, never command arguments")
			return true
		}
	}
	return false
}

func (a *App) printSessionOpenError(err error) bool {
	var detail string
	switch {
	case errors.Is(err, securestore.ErrInvalidPassphrase):
		detail = "the session passphrase is incorrect or the session file has been damaged; the saved state was left unchanged"
	case errors.Is(err, securestore.ErrUnsupportedVersion):
		detail = "the session file uses an unsupported format version"
	case errors.Is(err, securestore.ErrUnsupportedKDF):
		detail = "the session file uses an unsupported key derivation"
	case errors.Is(err, securestore.ErrCorrupt):
		detail = "the session file is malformed"
	default:
		return false
	}
	a.errorf("cannot open saved session: %s", detail)
	return true
}

func (a *App) checkContext(ctx context.Context) bool {
	if err := ctx.Err(); err != nil {
		a.errorf("cancelled: %v", err)
		return true
	}
	return false
}

func (a *App) printError(err error) {
	a.errorf("%s", err.Error())
}

func (a *App) errorf(format string, args ...any) {
	fmt.Fprintf(a.Stderr, "error: %s\n", a.redact(fmt.Sprintf(format, args...)))
}

func (a *App) redact(value string) string {
	if a.redactor == nil {
		return value
	}
	return a.redactor.clean(value)
}

func (a *App) seedRedactor() {
	for _, name := range []string{
		exporter.EnvAPIID,
		exporter.EnvAPIHash,
		exporter.EnvSessionPassphrase,
		exporter.EnvTwoFactorPassword,
		exporter.EnvPhone,
		exporter.EnvLoginCode,
	} {
		value := a.Getenv(name)
		if value == "" {
			continue
		}
		a.redactor.add(value)
		if trimmed := strings.TrimSpace(value); trimmed != value {
			a.redactor.add(trimmed)
		}
	}
}

func formatUser(user *tg.User) string {
	if user == nil {
		return "Telegram user"
	}
	name := strings.TrimSpace(strings.TrimSpace(user.FirstName) + " " + strings.TrimSpace(user.LastName))
	if name == "" {
		name = fmt.Sprintf("Telegram user %d", user.ID)
	}
	if user.Username != "" {
		return fmt.Sprintf("%s (@%s)", name, user.Username)
	}
	return name
}

type redactor struct {
	mu      sync.Mutex
	secrets []string
}

func (r *redactor) reset() {
	r.mu.Lock()
	r.secrets = nil
	r.mu.Unlock()
}

func (r *redactor) add(secret string) {
	if secret == "" {
		return
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, existing := range r.secrets {
		if existing == secret {
			return
		}
	}
	r.secrets = append(r.secrets, secret)
	sort.SliceStable(r.secrets, func(i, j int) bool {
		return len(r.secrets[i]) > len(r.secrets[j])
	})
}

func (r *redactor) clean(value string) string {
	r.mu.Lock()
	secrets := append([]string(nil), r.secrets...)
	r.mu.Unlock()
	for _, secret := range secrets {
		value = strings.ReplaceAll(value, secret, "[redacted]")
	}
	return value
}
