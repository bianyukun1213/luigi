// Package cli implements the telegram-history-exporter command surface.
package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/gotd/td/session"
	"github.com/gotd/td/telegram"
	"github.com/gotd/td/telegram/auth/qrlogin"
	"github.com/gotd/td/tg"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/bundle"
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
	SessionRoot   string
	// Now, Sleep and MaxFloodWaitRetries are injectable for deterministic
	// export tests. Zero values use the real clock, a real timer and the
	// exporter's default bounded FloodWait retry count.
	Now                 func() time.Time
	Sleep               func(ctx context.Context, d time.Duration) error
	MaxFloodWaitRetries int
	// Limits optionally tightens the bundle budgets; zero fields use the v1
	// contract defaults.
	Limits bundle.Limits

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
  export    Export a complete broadcast-channel history bundle
  logout    Revoke a saved login and remove its encrypted session file
  help      Show this help

Environment:
  TELEGRAM_API_ID              Telegram application id (required)
  TELEGRAM_API_HASH            Telegram application hash (required)
  TELEGRAM_SESSION_PASSPHRASE  Passphrase for --session (otherwise prompted)

Run "telegram-history-exporter login --help" or
"telegram-history-exporter export --help" or
"telegram-history-exporter logout --help" for command options.
`

const loginUsage = `Usage: telegram-history-exporter login [--method qr|phone] [--session PATH]

  --method qr|phone  Authorization method (default: qr)
  --session PATH     Create or reopen an encrypted named session. The path
                     must be inside the exporter's private session directory
                     under the OS user cache directory. Without --session
                     the authorization stays in memory only.

Phone login prompts for the phone number and login code; QR login displays a
code to scan in Telegram. Two-factor prompts appear only when Telegram asks.

Application credentials and the session passphrase come from environment
variables; phone, code and two-factor inputs come from a no-echo prompt. No
credential is accepted as a command argument.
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
	case "export":
		return a.runExport(ctx, args[1:])
	case "logout":
		return a.runLogout(ctx, args[1:])
	default:
		a.errorf("unknown command %q", args[0])
		fmt.Fprint(a.Stderr, rootUsage)
		return 2
	}
}

func (a *App) runLogin(ctx context.Context, args []string) int {
	fs := flag.NewFlagSet("login", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	methodFlag := fs.String("method", string(exporter.MethodQR), "qr or phone")
	sessionFlag := fs.String("session", "", "encrypted session path")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Fprint(a.Stdout, loginUsage)
			return 0
		}
		a.printOptionError("login", err)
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

	storage, sessionPath, err := a.prepareSessionStorage(ctx, *sessionFlag)
	if err != nil {
		if a.printSessionOpenError(err) {
			return 1
		}
		a.printError(err)
		return 1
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

// prepareSessionStorage returns in-memory storage when no session path is
// requested, or an encrypted named-session store. An existing file is
// decrypted up front so a wrong passphrase fails before any account work; a
// missing file is created by gotd after a successful login using the same
// passphrase confirmation flow as the login command.
func (a *App) prepareSessionStorage(ctx context.Context, rawPath string) (session.Storage, string, error) {
	if rawPath == "" {
		return &session.StorageMemory{}, "", nil
	}
	root, err := a.exporterSessionRoot()
	if err != nil {
		return nil, "", err
	}
	resolved, err := securestore.ResolveSessionPath(rawPath, root)
	if err != nil {
		return nil, "", err
	}
	_, statErr := os.Stat(resolved)
	exists := statErr == nil
	if statErr != nil && !errors.Is(statErr, os.ErrNotExist) {
		return nil, "", fmt.Errorf("inspect session path: %w", statErr)
	}
	passphrase, err := a.sessionPassphrase(!exists)
	if err != nil {
		return nil, "", err
	}
	encrypted, err := securestore.New(resolved, []byte(passphrase))
	if err != nil {
		return nil, "", err
	}
	if exists {
		if _, err := encrypted.LoadSession(ctx); err != nil {
			return nil, "", err
		}
	}
	return encrypted, resolved, nil
}

func (a *App) runLogout(ctx context.Context, args []string) int {
	fs := flag.NewFlagSet("logout", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	sessionFlag := fs.String("session", "", "encrypted session path")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Fprint(a.Stdout, logoutUsage)
			return 0
		}
		a.printOptionError("logout", err)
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
	root, err := a.exporterSessionRoot()
	if err != nil {
		a.printError(err)
		return 1
	}
	sessionPath, err := securestore.ResolveSessionPath(*sessionFlag, root)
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

func (a *App) exporterSessionRoot() (string, error) {
	if a.SessionRoot != "" {
		return a.SessionRoot, nil
	}
	return securestore.DefaultSessionRoot()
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
	value, err := c.app.readCredential("phone number", "Phone number (input hidden): ")
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(value) == "" {
		return "", errors.New("phone number cannot be empty")
	}
	return strings.TrimSpace(value), nil
}

func (c *cliCredentials) Code(context.Context, *tg.AuthSentCode) (string, error) {
	value, err := c.app.readCredential("login code", "Login code: ")
	if err != nil {
		return "", err
	}
	if strings.TrimSpace(value) == "" {
		return "", errors.New("login code cannot be empty")
	}
	return strings.TrimSpace(value), nil
}

func (c *cliCredentials) Password(context.Context) (string, error) {
	value, err := c.app.readCredential("two-factor password", "Two-factor password: ")
	if err != nil {
		return "", err
	}
	if value == "" {
		return "", errors.New("two-factor password cannot be empty")
	}
	return value, nil
}

func (a *App) readCredential(description, prompt string) (string, error) {
	if a.Prompt == nil || !a.Prompt.Interactive() {
		return "", fmt.Errorf("no interactive terminal is available to read the %s", description)
	}
	value, err := a.Prompt.ReadSecret(prompt)
	if err != nil {
		return "", fmt.Errorf("read %s: %w", description, err)
	}
	a.redactor.add(value)
	return value, nil
}

func (a *App) printOptionError(command string, err error) {
	if strings.Contains(err.Error(), "flag provided but not defined") {
		a.errorf("unknown option for %s; credentials and passphrases are accepted only from prompts or environment variables, never command arguments", command)
		return
	}
	a.errorf("invalid %s options: %v", command, err)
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
