package cli

import (
	"bytes"
	"encoding/gob"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/exporter"
	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/telegramtest"
)

type e2eTransportConfig struct {
	DC          int
	Addresses   []e2eTransportAddress
	Keys        []e2eTransportKey
	SessionRoot string
}

type e2eTransportAddress struct {
	ID     int
	IP     string
	Port   int
	IPv6   bool
	Static bool
}

type e2eTransportKey struct {
	Modulus  []byte
	Exponent int
}

func TestBuiltCLIQRLoginReopenAndLogoutAgainstFakeServer(t *testing.T) {
	moduleRoot, err := filepath.Abs("../..")
	if err != nil {
		t.Fatalf("resolve module root: %v", err)
	}
	binary := filepath.Join(t.TempDir(), "telegram-history-exporter-e2e.exe")
	build := exec.Command("go", "build", "-tags", "testtransport", "-o", binary, ".")
	build.Dir = moduleRoot
	if output, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build testtransport CLI: %v\n%s", err, output)
	}

	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	options := srv.TelegramOptions()
	sessionRoot := t.TempDir()
	cfg := e2eTransportConfig{DC: options.DC, SessionRoot: sessionRoot}
	for _, address := range options.DCList.Options {
		cfg.Addresses = append(cfg.Addresses, e2eTransportAddress{
			ID:     address.ID,
			IP:     address.IPAddress,
			Port:   address.Port,
			IPv6:   address.Ipv6,
			Static: address.Static,
		})
	}
	for _, key := range options.PublicKeys {
		if key.RSA == nil {
			t.Fatal("fake server returned a zero RSA public key")
		}
		cfg.Keys = append(cfg.Keys, e2eTransportKey{
			Modulus:  key.RSA.N.Bytes(),
			Exponent: key.RSA.E,
		})
	}
	cfgPath := filepath.Join(t.TempDir(), "transport.gob")
	var encoded bytes.Buffer
	if err := gob.NewEncoder(&encoded).Encode(cfg); err != nil {
		t.Fatalf("encode test transport: %v", err)
	}
	if err := os.WriteFile(cfgPath, encoded.Bytes(), 0o600); err != nil {
		t.Fatalf("write test transport: %v", err)
	}

	const passphrase = "fake e2e session passphrase"
	env := append(os.Environ(),
		exporter.EnvAPIID+"="+strconv.Itoa(telegramtest.DefaultAPIID),
		exporter.EnvAPIHash+"="+telegramtest.DefaultAPIHash,
		exporter.EnvSessionPassphrase+"="+passphrase,
		"TELEGRAM_EXPORTER_TEST_TRANSPORT="+cfgPath,
	)
	sessionPath := filepath.Join(sessionRoot, "e2e.session")

	run := func(args ...string) (int, string, string) {
		t.Helper()
		cmd := exec.Command(binary, args...)
		cmd.Env = env
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		err := cmd.Run()
		code := 0
		if err != nil {
			var exitErr *exec.ExitError
			if !errors.As(err, &exitErr) {
				t.Fatalf("run built CLI %v: %v", args, err)
			}
			code = exitErr.ExitCode()
		}
		return code, stdout.String(), stderr.String()
	}

	code, stdout, stderr := run("login", "--method", "qr", "--session", sessionPath)
	if code != 0 {
		t.Fatalf("built CLI login exit = %d, want 0; stderr: %s", code, stderr)
	}
	if stderr != "" {
		t.Fatalf("built CLI login wrote stderr: %s", stderr)
	}
	if !strings.Contains(stdout, "Scan this QR code with Telegram") ||
		!strings.Contains(stdout, "Encrypted session saved to "+sessionPath) {
		t.Fatalf("unexpected built CLI login output")
	}
	if !srv.Authorized() {
		t.Fatal("built CLI login did not authorize the fake Telegram exporter account")
	}
	exportsAfterLogin := srv.Count("auth.exportLoginToken")
	if exportsAfterLogin < 2 {
		t.Fatalf("built CLI QR login export count = %d, want at least 2", exportsAfterLogin)
	}

	code, stdout, stderr = run("login", "--method", "qr", "--session", sessionPath)
	if code != 0 {
		t.Fatalf("built CLI reopen exit = %d, want 0; stderr: %s", code, stderr)
	}
	if stderr != "" {
		t.Fatalf("built CLI reopen wrote stderr: %s", stderr)
	}
	if !strings.Contains(stdout, "Reopened the encrypted Telegram session for Fake Exporter") {
		t.Fatal("built CLI reopen did not report the reopened session")
	}
	if got := srv.Count("auth.exportLoginToken"); got != exportsAfterLogin {
		t.Fatalf("built CLI reopen started a new QR login: exports %d -> %d", exportsAfterLogin, got)
	}

	exportDir := t.TempDir()
	exportPath := filepath.Join(exportDir, "history.zip")
	code, stdout, stderr = run("export", "--channel", "@synthetic_channel", "--output", exportPath, "--session", sessionPath)
	if code != 0 {
		t.Fatalf("built CLI export exit = %d, want 0; stderr: %s", code, stderr)
	}
	if stderr != "" {
		t.Fatalf("built CLI export wrote stderr: %s", stderr)
	}
	if !strings.Contains(stdout, "Exported 2 posts, 2 threads, 14 messages to "+exportPath+".") ||
		!strings.Contains(stdout, "Channel: Synthetic Channel (@synthetic_channel)") ||
		strings.Contains(stdout, "Excellent summary") {
		t.Fatalf("unexpected built CLI export output: %s", stdout)
	}
	if got := srv.Count("auth.exportLoginToken"); got != exportsAfterLogin {
		t.Fatalf("built CLI export started a new QR login: exports %d -> %d", exportsAfterLogin, got)
	}
	if got := srv.Count("auth.signIn"); got != 0 {
		t.Fatalf("built CLI export used a new phone login: signIn=%d", got)
	}
	_, manifest := readZipManifest(t, exportPath)
	assertMainManifest(t, manifest)
	exportRaw, err := os.ReadFile(exportPath)
	if err != nil {
		t.Fatalf("read built CLI export: %v", err)
	}
	if bytes.Contains(exportRaw, []byte(passphrase)) || bytes.Contains(exportRaw, []byte(telegramtest.DefaultAPIHash)) {
		t.Fatal("built CLI export leaked a secret fixture")
	}
	for _, secret := range []string{passphrase, telegramtest.DefaultAPIHash, "fake-qr-login-token"} {
		if strings.Contains(stdout+stderr, secret) {
			t.Fatal("built CLI export output leaked a secret fixture")
		}
	}

	code, stdout, stderr = run("logout", "--session", sessionPath)
	if code != 0 {
		t.Fatalf("built CLI logout exit = %d, want 0; stderr: %s", code, stderr)
	}
	if stderr != "" {
		t.Fatalf("built CLI logout wrote stderr: %s", stderr)
	}
	if !strings.Contains(stdout, "Revoked the Telegram login and removed local session state") {
		t.Fatal("built CLI logout did not report success")
	}
	if srv.Authorized() || srv.Count("auth.logOut") != 1 {
		t.Fatalf("built CLI logout did not revoke: authorized=%v logOut=%d", srv.Authorized(), srv.Count("auth.logOut"))
	}
	if _, err := os.Stat(sessionPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("built CLI logout left session file behind: %v", err)
	}

	// A one-off export without --session logs in with QR in process memory and
	// leaves only the requested ZIP on disk. This run also carries the avatar
	// fixture so the built binary exercises avatar files end to end.
	srv.SetHistory(fixtureAvatarHistory())
	inMemoryDir := t.TempDir()
	inMemoryPath := filepath.Join(inMemoryDir, "memory.zip")
	code, stdout, stderr = run("export", "--channel", "t.me/synthetic_channel", "--output", inMemoryPath)
	if code != 0 {
		t.Fatalf("built CLI in-memory export exit = %d, want 0; stderr: %s", code, stderr)
	}
	if stderr != "" {
		t.Fatalf("built CLI in-memory export wrote stderr: %s", stderr)
	}
	if !strings.Contains(stdout, "Exported 2 posts, 2 threads, 14 messages to "+inMemoryPath+".") ||
		!strings.Contains(stdout, "Channel: Synthetic Channel (@synthetic_channel)") ||
		!strings.Contains(stdout, "Avatars: 6 available, 1 none, 1 unavailable.") {
		t.Fatalf("unexpected built CLI in-memory export output: %s", stdout)
	}
	entries, err := os.ReadDir(inMemoryDir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "memory.zip" {
		t.Fatalf("built CLI in-memory export left unexpected files: %v (err %v)", entries, err)
	}
	if _, err := os.Stat(sessionPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("built CLI in-memory export created a session file: %v", err)
	}
	memoryEntries, memoryManifest := readZipContents(t, inMemoryPath)
	if len(memoryManifest.Posts) != 2 || memoryManifest.ExportedAt <= 0 {
		t.Fatalf("unexpected built CLI in-memory manifest: posts=%d exportedAt=%d", len(memoryManifest.Posts), memoryManifest.ExportedAt)
	}
	if len(memoryEntries) != 6 {
		t.Fatalf("built CLI avatar bundle has %d entries, want manifest plus 5 distinct avatars", len(memoryEntries))
	}
	for _, author := range memoryManifest.Authors {
		if author.Avatar.State == "available" {
			if _, ok := memoryEntries[author.Avatar.Path]; !ok {
				t.Fatalf("built CLI archive lacks referenced avatar %s", author.Avatar.Path)
			}
		}
	}
	for _, secret := range []string{passphrase, telegramtest.DefaultAPIHash, "fake-qr-login-token"} {
		if strings.Contains(stdout+stderr, secret) {
			t.Fatal("built CLI output leaked a secret fixture")
		}
	}

	// Without --channel and without a terminal, the built binary must refuse
	// before logging in or creating any output.
	callsBefore := len(srv.Calls())
	missingDir := t.TempDir()
	missingPath := filepath.Join(missingDir, "bundle.zip")
	code, stdout, stderr = run("export", "--output", missingPath)
	if code != 2 {
		t.Fatalf("built CLI export without --channel and without a terminal exit = %d, want 2; stderr: %s", code, stderr)
	}
	if stdout != "" {
		t.Fatalf("built CLI non-interactive missing-channel refusal wrote stdout: %s", stdout)
	}
	if !strings.Contains(stderr, "--channel @username") || !strings.Contains(stderr, "interactive terminal") {
		t.Fatalf("built CLI non-interactive missing-channel refusal is unclear: %s", stderr)
	}
	if entries, err := os.ReadDir(missingDir); err != nil || len(entries) != 0 {
		t.Fatalf("built CLI non-interactive missing-channel refusal left output files: %v (err %v)", entries, err)
	}
	if len(srv.Calls()) != callsBefore {
		t.Fatalf("built CLI non-interactive missing-channel refusal reached Telegram: %v", srv.Calls()[callsBefore:])
	}
}
