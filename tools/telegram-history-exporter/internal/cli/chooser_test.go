package cli

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/bundle"
	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/telegramtest"
)

func chooserPrompt(lines ...string) *fakePrompter {
	prompt := exportPrompt()
	prompt.lines = append([]string(nil), lines...)
	return prompt
}

func dialogAccessHashSentinels() []string {
	return []string{
		strconv.FormatInt(testChannelAccess, 10),
		strconv.FormatInt(testDiscussionAccess, 10),
		strconv.FormatInt(privateChannelAccess, 10),
		strconv.FormatInt(privateDiscussionAccess, 10),
		strconv.FormatInt(archivedBroadcastAccess, 10),
		strconv.FormatInt(archivedDiscussionAcc, 10),
		strconv.FormatInt(megagroupChannelAccess, 10),
		strconv.FormatInt(leftBroadcastAccess, 10),
		strconv.FormatInt(zetaBroadcastAccess, 10),
	}
}

// assertChooserPrivacy checks that neither the terminal conversation nor the
// bundle exposes non-broadcast dialogs or any access hash.
func assertChooserPrivacy(t *testing.T, result commandResult, rawManifest []byte) {
	t.Helper()
	output := result.stdout + result.stderr
	for _, title := range nonBroadcastDialogTitles {
		if strings.Contains(output, title) {
			t.Fatalf("chooser output leaked non-broadcast dialog title %q:\n%s", title, output)
		}
		if len(rawManifest) > 0 && bytes.Contains(rawManifest, []byte(title)) {
			t.Fatalf("bundle leaked non-broadcast dialog title %q", title)
		}
	}
	for _, hash := range dialogAccessHashSentinels() {
		if strings.Contains(output, hash) {
			t.Fatalf("chooser output leaked access hash sentinel %q:\n%s", hash, output)
		}
		if len(rawManifest) > 0 && bytes.Contains(rawManifest, []byte(hash)) {
			t.Fatalf("bundle leaked access hash sentinel %q", hash)
		}
	}
}

// assertReadOnlyRPCs asserts that every logical RPC observed by the fake
// server belongs to the authentication or read-only export path.
func assertReadOnlyRPCs(t *testing.T, srv *telegramtest.Server) {
	t.Helper()
	allowed := map[string]bool{
		"users.getUsers":                true,
		"auth.sendCode":                 true,
		"auth.signIn":                   true,
		"auth.exportLoginToken":         true,
		"auth.checkPassword":            true,
		"contacts.resolveUsername":      true,
		"messages.getDialogs":           true,
		"channels.getFullChannel":       true,
		"channels.getChannels":          true,
		"messages.getHistory":           true,
		"messages.getReplies":           true,
		"messages.getDiscussionMessage": true,
		"photos.getUserPhotos":          true,
		"upload.getFile":                true,
	}
	for _, call := range srv.Calls() {
		if !allowed[call] {
			t.Fatalf("unexpected Telegram RPC %q during read-only chooser export; calls: %v", call, srv.Calls())
		}
	}
	if got := srv.Count("channels.joinChannel"); got != 0 {
		t.Fatalf("channels.joinChannel calls = %d, want 0", got)
	}
}

func TestExportWithoutChannelNonInteractiveFailsBeforeAccountWork(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	srv.SetDialogs(fixtureDialogs())
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "bundle.zip")
	prompt := &fakePrompter{interactive: false}
	result := runExportCommand(t, srv, baseEnv(nil), prompt, t.TempDir(), nil, "export", "--output", outPath)
	if result.code != 2 {
		t.Fatalf("export without --channel in a non-interactive run exit = %d, want 2; stderr: %s", result.code, result.stderr)
	}
	if result.stdout != "" {
		t.Fatalf("non-interactive missing-channel error wrote stdout: %s", result.stdout)
	}
	for _, want := range []string{"--channel @username", "t.me/<username>", "interactive terminal"} {
		if !strings.Contains(result.stderr, want) {
			t.Fatalf("non-interactive missing-channel error lacks %q: %s", want, result.stderr)
		}
	}
	if len(srv.Calls()) != 0 {
		t.Fatalf("non-interactive missing-channel run reached Telegram: %v", srv.Calls())
	}
	if prompt.promptCount() != 0 || prompt.linePromptCount() != 0 {
		t.Fatalf("non-interactive missing-channel run prompted: secret=%d line=%d", prompt.promptCount(), prompt.linePromptCount())
	}
	assertOnlyFiles(t, outDir)
}

func TestExportChooserRejectsRawIDsAndInviteLinksBeforeLogin(t *testing.T) {
	for _, selector := range []string{
		"12345",
		"2000000010",
		"@12345",
		"https://t.me/+invite-hash",
		"t.me/joinchat/abcdef",
		"https://t.me/c/2000000010/1",
	} {
		t.Run(selector, func(t *testing.T) {
			srv := telegramtest.NewServer(t, telegramtest.Options{})
			srv.SetHistory(fixtureMainHistory())
			srv.SetDialogs(fixtureDialogs())
			outDir := t.TempDir()
			prompt := chooserPrompt("2")
			result := runExportCommand(t, srv, baseEnv(nil), prompt, t.TempDir(), nil,
				"export", "--channel", selector, "--output", filepath.Join(outDir, "bundle.zip"))
			if result.code != 2 {
				t.Fatalf("selector %q exit = %d, want 2; stderr: %s", selector, result.code, result.stderr)
			}
			if len(srv.Calls()) != 0 {
				t.Fatalf("selector %q reached Telegram: %v", selector, srv.Calls())
			}
			if prompt.linePromptCount() != 0 || prompt.promptCount() != 0 {
				t.Fatalf("selector %q prompted instead of rejecting: line=%d secret=%d", selector, prompt.linePromptCount(), prompt.promptCount())
			}
			assertOnlyFiles(t, outDir)
		})
	}
}

func TestExportChooserListsJoinedBroadcastChannelsAndSelectsPublic(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	srv.SetDialogs(fixtureDialogs())
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "public.zip")
	prompt := chooserPrompt("2")
	result := runExportCommand(t, srv, baseEnv(nil), prompt, t.TempDir(), nil,
		"export", "--output", outPath, "--method", "phone")
	if result.code != 0 {
		t.Fatalf("chooser export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if result.stderr != "" {
		t.Fatalf("successful chooser export wrote stderr: %s", result.stderr)
	}
	for _, want := range []string{
		"1. Zeta Ledger (@zeta_ledger)",
		"2. Synthetic Channel (@synthetic_channel)",
		"3. Synthetic Private (private)",
		"4. Archived Bulletin (private)",
	} {
		if !strings.Contains(result.stdout, want) {
			t.Fatalf("chooser list lacks %q:\n%s", want, result.stdout)
		}
	}
	wantSummary := "Exported 2 posts, 2 threads, 14 messages to " + outPath + ".\n" +
		"Channel: Synthetic Channel (@synthetic_channel)\n" +
		"Coverage: complete; posts 401..402; times 1797900000..1797901000.\n" +
		"Avatars: 0 available, 8 none, 0 unavailable.\n"
	if index := strings.Index(result.stdout, "Exported "); index < 0 || result.stdout[index:] != wantSummary {
		t.Fatalf("public chooser summary mismatch:\n--- got ---\n%s--- want ---\n%s", result.stdout, wantSummary)
	}
	if srv.Count("contacts.resolveUsername") != 0 {
		t.Fatalf("chooser-selected public channel called contacts.resolveUsername %d times, want 0", srv.Count("contacts.resolveUsername"))
	}
	if srv.Count("messages.getDialogs") < 2 {
		t.Fatalf("messages.getDialogs calls = %d, want main and archived lists", srv.Count("messages.getDialogs"))
	}
	if prompt.linePromptCount() != 1 {
		t.Fatalf("chooser prompts = %d, want one selection", prompt.linePromptCount())
	}
	assertOnlyFiles(t, outDir, "public.zip")
	raw, manifest := readZipManifest(t, outPath)
	assertMainManifest(t, manifest)
	assertChooserPrivacy(t, result, raw)
	assertReadOnlyRPCs(t, srv)
}

func TestExportChooserSelectsPrivateBroadcastChannelByNumber(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixturePrivateHistory())
	srv.SetDialogs(fixtureDialogs())
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "private.zip")
	prompt := chooserPrompt("3")
	result := runExportCommand(t, srv, baseEnv(nil), prompt, t.TempDir(), nil,
		"export", "--output", outPath, "--method", "phone")
	if result.code != 0 {
		t.Fatalf("private chooser export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if result.stderr != "" {
		t.Fatalf("successful private chooser export wrote stderr: %s", result.stderr)
	}
	if !strings.Contains(result.stdout, "3. Synthetic Private (private)") {
		t.Fatalf("chooser list does not mark the private channel:\n%s", result.stdout)
	}
	wantSummary := "Exported 1 posts, 1 threads, 2 messages to " + outPath + ".\n" +
		"Channel: " + privateChannelTitle + " (private)\n" +
		"Coverage: complete; posts 501..501; times 1797900000..1797900000.\n" +
		"Avatars: 0 available, 2 none, 0 unavailable.\n"
	index := strings.Index(result.stdout, "Exported ")
	if index < 0 || result.stdout[index:] != wantSummary {
		t.Fatalf("private chooser summary mismatch:\n--- got ---\n%s--- want ---\n%s", result.stdout, wantSummary)
	}
	if strings.Contains(result.stdout[index:], "@") {
		t.Fatalf("private channel summary invented an @ handle:\n%s", result.stdout[index:])
	}
	if srv.Count("contacts.resolveUsername") != 0 {
		t.Fatalf("chooser-selected private channel called contacts.resolveUsername %d times, want 0", srv.Count("contacts.resolveUsername"))
	}
	var fullChannelID, historyPeerID, repliesPeerID int64
	for _, record := range srv.Requests() {
		switch record.Method {
		case "channels.getFullChannel":
			fullChannelID = record.ChannelID
		case "messages.getHistory":
			historyPeerID = record.PeerChannelID
		case "messages.getReplies":
			repliesPeerID = record.PeerChannelID
		}
	}
	if fullChannelID != privateChannelID || historyPeerID != privateChannelID || repliesPeerID != privateDiscussionID {
		t.Fatalf("private export peers: full=%d history=%d replies=%d, want %d/%d/%d",
			fullChannelID, historyPeerID, repliesPeerID, privateChannelID, privateChannelID, privateDiscussionID)
	}
	assertOnlyFiles(t, outDir, "private.zip")
	raw, manifest := readZipManifest(t, outPath)
	wantChannel := bundle.Peer{Peer: bundle.ChannelRef(privateChannelID), Title: privateChannelTitle}
	if manifest.Channel != wantChannel {
		t.Fatalf("manifest channel = %+v, want %+v", manifest.Channel, wantChannel)
	}
	wantDiscussion := &bundle.Discussion{Peer: bundle.SupergroupRef(privateDiscussionID), Title: privateDiscussionTitle}
	if manifest.Discussion == nil || *manifest.Discussion != *wantDiscussion {
		t.Fatalf("manifest discussion = %+v, want %+v", manifest.Discussion, wantDiscussion)
	}
	if len(manifest.Posts) != 1 || manifest.Posts[0].ID != 501 {
		t.Fatalf("private posts = %+v, want [501]", manifest.Posts)
	}
	if len(manifest.Threads) != 1 || manifest.Threads[0].PostID != 501 || manifest.Threads[0].RootMessageID != 170 || len(manifest.Threads[0].Messages) != 2 {
		t.Fatalf("private threads = %+v, want one 2-message thread rooted at 170", manifest.Threads)
	}
	if got := manifest.Threads[0].Messages[0].SenderRef; got != bundle.ChannelRef(privateChannelID) {
		t.Fatalf("private root sender = %q", got)
	}
	assertChooserPrivacy(t, result, raw)
	assertReadOnlyRPCs(t, srv)
}

func TestExportChooserSelectedChannelFollowsAvatarAndSummaryPipeline(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureAvatarHistory())
	srv.SetDialogs(fixtureDialogs())
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "avatars.zip")
	result := runExportCommand(t, srv, baseEnv(nil), chooserPrompt("2"), t.TempDir(), nil,
		"export", "--output", outPath, "--method", "phone")
	if result.code != 0 {
		t.Fatalf("chooser avatar export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if result.stderr != "" {
		t.Fatalf("successful chooser avatar export wrote stderr: %s", result.stderr)
	}
	wantSummary := "Exported 2 posts, 2 threads, 14 messages to " + outPath + ".\n" +
		"Channel: Synthetic Channel (@synthetic_channel)\n" +
		"Coverage: complete; posts 401..402; times 1797900000..1797901000.\n" +
		"Avatars: 6 available, 1 none, 1 unavailable.\n"
	if index := strings.Index(result.stdout, "Exported "); index < 0 || result.stdout[index:] != wantSummary {
		t.Fatalf("chooser avatar summary mismatch:\n--- got ---\n%s--- want ---\n%s", result.stdout, wantSummary)
	}
	entries, manifest := readZipContents(t, outPath)
	if manifest.Channel.Peer != bundle.ChannelRef(testChannelID) || len(manifest.Posts) != 2 {
		t.Fatalf("chooser avatar export selected unexpected channel: %+v posts=%d", manifest.Channel, len(manifest.Posts))
	}
	if len(entries) != 6 {
		t.Fatalf("chooser avatar bundle has %d entries, want manifest plus 5 distinct avatars", len(entries))
	}
	for _, author := range manifest.Authors {
		if author.Avatar.State != bundle.AvatarStateAvailable {
			continue
		}
		if _, ok := entries[author.Avatar.Path]; !ok {
			t.Fatalf("chooser avatar bundle lacks referenced avatar %s", author.Avatar.Path)
		}
	}
	assertOnlyFiles(t, outDir, "avatars.zip")
	if srv.Count("contacts.resolveUsername") != 0 {
		t.Fatalf("chooser-selected avatar export called contacts.resolveUsername %d times, want 0", srv.Count("contacts.resolveUsername"))
	}
	if srv.Count("photos.getUserPhotos") == 0 || srv.Count("upload.getFile") == 0 {
		t.Fatalf("chooser-selected export did not run the avatar pipeline: photos=%d upload=%d",
			srv.Count("photos.getUserPhotos"), srv.Count("upload.getFile"))
	}
	assertChooserPrivacy(t, result, entries["manifest.json"])
	assertReadOnlyRPCs(t, srv)
}

func TestExportChooserSearchFiltersThenSelectsMatchingNumber(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixturePrivateHistory())
	srv.SetDialogs(fixtureDialogs())
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "filtered.zip")
	prompt := chooserPrompt("SYNTHETIC", "2")
	result := runExportCommand(t, srv, baseEnv(nil), prompt, t.TempDir(), nil,
		"export", "--output", outPath, "--method", "phone")
	if result.code != 0 {
		t.Fatalf("filtered chooser export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if result.stderr != "" {
		t.Fatalf("successful filtered chooser export wrote stderr: %s", result.stderr)
	}
	// The unfiltered list has 1. Zeta Ledger, 2. Synthetic Channel,
	// 3. Synthetic Private, 4. Archived Bulletin. After filtering by SYNTHETIC
	// the displayed list is 1. Synthetic Channel, 2. Synthetic Private; number
	// 2 must therefore select the private channel.
	if !strings.Contains(result.stdout, "2. Synthetic Channel (@synthetic_channel)") ||
		!strings.Contains(result.stdout, "1. Synthetic Channel (@synthetic_channel)") {
		t.Fatalf("filtered list did not renumber matches:\n%s", result.stdout)
	}
	if !strings.Contains(result.stdout, "2. Synthetic Private (private)") {
		t.Fatalf("filtered list does not show the private match at number 2:\n%s", result.stdout)
	}
	raw, manifest := readZipManifest(t, outPath)
	if manifest.Channel.Peer != bundle.ChannelRef(privateChannelID) || manifest.Channel.Title != privateChannelTitle || manifest.Channel.Username != "" {
		t.Fatalf("filtered selection exported channel %+v, want private channel %d", manifest.Channel, privateChannelID)
	}
	if len(manifest.Posts) != 1 || manifest.Posts[0].ID != 501 {
		t.Fatalf("filtered selection exported posts %+v, want [501]", manifest.Posts)
	}
	assertChooserPrivacy(t, result, raw)
	assertReadOnlyRPCs(t, srv)
}

func TestExportChooserInvalidInputRepromptsAndCanStillSelect(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	srv.SetDialogs(fixtureDialogs())
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "reprompt.zip")
	prompt := chooserPrompt("no-such-channel", "99", "0", "-1", "", "2")
	result := runExportCommand(t, srv, baseEnv(nil), prompt, t.TempDir(), nil,
		"export", "--output", outPath, "--method", "phone")
	if result.code != 0 {
		t.Fatalf("chooser export after invalid input exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if !strings.Contains(result.stdout, "No joined broadcast channels match that search.") {
		t.Fatalf("no-match search did not explain itself:\n%s", result.stdout)
	}
	if !strings.Contains(result.stdout, "Invalid selection: enter a number between 1 and 4") {
		t.Fatalf("invalid number did not re-prompt with the displayed range:\n%s", result.stdout)
	}
	if prompt.linePromptCount() != 6 {
		t.Fatalf("chooser read %d lines, want 6 (four invalid inputs, one clear, one selection)", prompt.linePromptCount())
	}
	if srv.Count("messages.getHistory") == 0 {
		t.Fatal("chooser did not continue to export after invalid input")
	}
	raw, manifest := readZipManifest(t, outPath)
	if manifest.Channel.Peer != bundle.ChannelRef(testChannelID) {
		t.Fatalf("selection after invalid input exported channel %+v, want public channel", manifest.Channel)
	}
	assertChooserPrivacy(t, result, raw)
	assertReadOnlyRPCs(t, srv)
}

func TestExportChooserCancellationLeavesNoOutput(t *testing.T) {
	cases := []struct {
		name          string
		lines         []string
		cancelOnLine  bool
		wantErrSubstr string
	}{
		{name: "q", lines: []string{"q"}, wantErrSubstr: "cancelled"},
		{name: "quit", lines: []string{"QUIT"}, wantErrSubstr: "cancelled"},
		{name: "eof", lines: nil, wantErrSubstr: "cancelled"},
		{name: "context cancellation", lines: []string{"1"}, cancelOnLine: true, wantErrSubstr: "context canceled"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := telegramtest.NewServer(t, telegramtest.Options{})
			srv.SetHistory(fixtureMainHistory())
			srv.SetDialogs(fixtureDialogs())
			outDir := t.TempDir()
			outPath := filepath.Join(outDir, "bundle.zip")
			prompt := chooserPrompt(tc.lines...)
			ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
			defer cancel()
			if tc.cancelOnLine {
				prompt.lineHook = cancel
			}
			var stdout, stderr bytes.Buffer
			app := NewApp(&stdout, &stderr, func(name string) string { return baseEnv(nil)[name] }, prompt, srv.TelegramOptions())
			app.SessionRoot = t.TempDir()
			app.Now = fixedNow
			code := app.Run(ctx, []string{"export", "--output", outPath, "--method", "phone"})
			result := commandResult{code: code, stdout: stdout.String(), stderr: stderr.String(), prompt: prompt}
			if result.code != 1 {
				t.Fatalf("cancelled chooser export exit = %d, want 1; stderr: %s", result.code, result.stderr)
			}
			if !strings.Contains(result.stderr, tc.wantErrSubstr) {
				t.Fatalf("cancelled chooser export stderr lacks %q: %s", tc.wantErrSubstr, result.stderr)
			}
			if strings.Contains(result.stdout, "Exported ") {
				t.Fatalf("cancelled chooser export reported success:\n%s", result.stdout)
			}
			for _, want := range []string{"1. Zeta Ledger (@zeta_ledger)", "4. Archived Bulletin (private)"} {
				if !strings.Contains(result.stdout, want) {
					t.Fatalf("chooser did not list %q before cancellation:\n%s", want, result.stdout)
				}
			}
			if srv.Count("messages.getDialogs") == 0 {
				t.Fatal("chooser never fetched the joined-channel list")
			}
			if srv.Count("channels.getFullChannel") != 0 || srv.Count("messages.getHistory") != 0 {
				t.Fatalf("cancelled chooser started export: full=%d history=%d",
					srv.Count("channels.getFullChannel"), srv.Count("messages.getHistory"))
			}
			assertOnlyFiles(t, outDir)
			assertChooserPrivacy(t, result, nil)
			assertReadOnlyRPCs(t, srv)
		})
	}
}

func TestExportChooserPaginatesAcrossFoldersAndSelectsArchivedChannel(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureArchivedHistory())
	cfg := fixtureDialogs()
	cfg.PageSize = 3
	srv.SetDialogs(cfg)
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "archived.zip")
	prompt := chooserPrompt("4")
	recorder := &sleepRecorder{}
	result := runExportCommand(t, srv, baseEnv(nil), prompt, t.TempDir(), func(app *App) {
		app.Sleep = recorder.sleep
	}, "export", "--output", outPath, "--method", "phone")
	if result.code != 0 {
		t.Fatalf("paged chooser export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if result.stderr != "" {
		t.Fatalf("successful paged chooser export wrote stderr: %s", result.stderr)
	}
	for _, want := range []string{
		"1. Zeta Ledger (@zeta_ledger)",
		"2. Synthetic Channel (@synthetic_channel)",
		"3. Synthetic Private (private)",
		"4. Archived Bulletin (private)",
	} {
		if !strings.Contains(result.stdout, want) {
			t.Fatalf("paged chooser list lacks %q:\n%s", want, result.stdout)
		}
	}
	raw, manifest := readZipManifest(t, outPath)
	if manifest.Channel.Peer != bundle.ChannelRef(archivedBroadcastID) || manifest.Channel.Title != archivedBroadcastTitle || manifest.Channel.Username != "" {
		t.Fatalf("archived selection exported channel %+v, want private archived channel %d", manifest.Channel, archivedBroadcastID)
	}
	if len(manifest.Posts) != 1 || manifest.Posts[0].ID != 601 || len(manifest.Threads) != 1 || manifest.Threads[0].RootMessageID != 270 {
		t.Fatalf("archived selection exported unexpected history: posts=%+v threads=%+v", manifest.Posts, manifest.Threads)
	}
	dialogRequests := make([]telegramtest.RequestRecord, 0)
	for _, record := range srv.Requests() {
		if record.Method == "messages.getDialogs" {
			dialogRequests = append(dialogRequests, record)
		}
	}
	if len(dialogRequests) < 6 {
		t.Fatalf("messages.getDialogs requests = %d, want main pages and archived list pages", len(dialogRequests))
	}
	for _, record := range dialogRequests {
		if record.Limit != 100 {
			t.Fatalf("messages.getDialogs limit = %d, want 100", record.Limit)
		}
	}
	main := make([]telegramtest.RequestRecord, 0)
	archived := make([]telegramtest.RequestRecord, 0)
	for _, record := range dialogRequests {
		if record.FolderID == 0 {
			main = append(main, record)
		} else if record.FolderID == 1 {
			archived = append(archived, record)
		} else {
			t.Fatalf("unexpected folder id %d in dialog request", record.FolderID)
		}
	}
	if len(main) != 4 {
		t.Fatalf("main folder requests = %d, want 4 (three pages plus the empty confirmation page)", len(main))
	}
	if main[0].OffsetPeerKind != "empty" || main[0].OffsetID != 0 || main[0].OffsetDate != 0 {
		t.Fatalf("first main dialog request cursor = %+v, want an empty first page cursor", main[0])
	}
	if main[1].OffsetPeerKind != "channel" || main[1].OffsetPeerChannelID != zetaBroadcastID || main[1].OffsetID != 7003 || main[1].OffsetDate != 1797000003 {
		t.Fatalf("second main dialog request cursor = %+v, want zeta peer/top message", main[1])
	}
	if main[2].OffsetPeerKind != "user" || main[2].OffsetPeerUserID != 510000099 || main[2].OffsetID != 7030 || main[2].OffsetDate != 1797000030 {
		t.Fatalf("third main dialog request cursor = %+v, want user peer/top message", main[2])
	}
	if main[3].OffsetPeerKind != "channel" || main[3].OffsetPeerChannelID != privateChannelID || main[3].OffsetID != 7050 || main[3].OffsetDate != 1797000050 {
		t.Fatalf("fourth main dialog request cursor = %+v, want private channel peer/top message", main[3])
	}
	if len(archived) != 2 {
		t.Fatalf("archived folder requests = %d, want a page and the empty confirmation page", len(archived))
	}
	if archived[0].OffsetPeerKind != "empty" {
		t.Fatalf("first archived dialog request cursor = %+v, want an empty cursor", archived[0])
	}
	if archived[1].OffsetPeerKind != "channel" || archived[1].OffsetPeerChannelID != archivedBroadcastID || archived[1].OffsetID != 7070 || archived[1].OffsetDate != 1797000070 {
		t.Fatalf("second archived dialog request cursor = %+v, want archived channel peer/top message", archived[1])
	}
	assertChooserPrivacy(t, result, raw)
	assertReadOnlyRPCs(t, srv)
}

func TestExportChooserDeduplicatesChannelsAcrossFolders(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	cfg := fixtureDialogs()
	cfg.Dialogs = append(cfg.Dialogs, telegramtest.DialogEntry{
		Peer:           cfg.Dialogs[8].Peer,
		TopMessageID:   7071,
		TopMessageDate: 1797000071,
	})
	srv.SetDialogs(cfg)
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "bundle.zip")
	prompt := chooserPrompt("q")
	result := runExportCommand(t, srv, baseEnv(nil), prompt, t.TempDir(), nil,
		"export", "--output", outPath, "--method", "phone")
	if result.code != 1 {
		t.Fatalf("cancelled dedup chooser exit = %d, want 1", result.code)
	}
	if got := strings.Count(result.stdout, "Archived Bulletin"); got != 1 {
		t.Fatalf("Archived Bulletin appears %d times in the chooser list, want once:\n%s", got, result.stdout)
	}
	for _, want := range []string{"1. Zeta Ledger", "2. Synthetic Channel", "3. Synthetic Private", "4. Archived Bulletin (private)"} {
		if !strings.Contains(result.stdout, want) {
			t.Fatalf("deduplicated chooser list lacks %q:\n%s", want, result.stdout)
		}
	}
	if strings.Contains(result.stdout, "5. ") {
		t.Fatalf("deduplicated chooser list has an unexpected fifth entry:\n%s", result.stdout)
	}
	assertOnlyFiles(t, outDir)
	assertChooserPrivacy(t, result, nil)
	assertReadOnlyRPCs(t, srv)
}

func TestExportChooserHandlesCompleteMessagesDialogsResponse(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	cfg := fixtureDialogs()
	cfg.Full = true
	srv.SetDialogs(cfg)
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "complete-list.zip")
	result := runExportCommand(t, srv, baseEnv(nil), chooserPrompt("2"), t.TempDir(), nil,
		"export", "--output", outPath, "--method", "phone")
	if result.code != 0 {
		t.Fatalf("complete messages.dialogs export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if srv.Count("messages.getDialogs") != 2 {
		t.Fatalf("messages.getDialogs calls = %d, want one for each complete-list folder request", srv.Count("messages.getDialogs"))
	}
	raw, manifest := readZipManifest(t, outPath)
	if manifest.Channel.Peer != bundle.ChannelRef(testChannelID) || len(manifest.Posts) != 2 {
		t.Fatalf("complete dialog response selected unexpected channel: %+v posts=%d", manifest.Channel, len(manifest.Posts))
	}
	assertChooserPrivacy(t, result, raw)
	assertReadOnlyRPCs(t, srv)
}

func TestExportChooserContinuesPastPageWithOnlyNonBroadcastDialogs(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	channel := fixtureBroadcast(testChannelID, "Synthetic Channel", "synthetic_channel", testChannelAccess)
	private := fixtureBroadcast(privateChannelID, privateChannelTitle, "", privateChannelAccess)
	users := []tg.UserClass{
		fixtureUser(510000201, "Page", "One", "page_one", false),
		fixtureUser(510000202, "Page", "Two", "page_two", false),
		fixtureUser(510000203, "Page", "Three", "page_three", false),
		fixtureUser(510000204, "Page", "Four", "page_four", false),
	}
	srv.SetDialogs(telegramtest.DialogConfig{
		Dialogs: []telegramtest.DialogEntry{
			{Peer: &tg.PeerUser{UserID: 510000201}, TopMessageID: 7101, TopMessageDate: 1797000101},
			{Peer: &tg.PeerUser{UserID: 510000202}, TopMessageID: 7102, TopMessageDate: 1797000102},
			{Peer: &tg.PeerUser{UserID: 510000203}, TopMessageID: 7103, TopMessageDate: 1797000103},
			{Peer: &tg.PeerUser{UserID: 510000204}, TopMessageID: 7104, TopMessageDate: 1797000104},
			{Peer: &tg.PeerChannel{ChannelID: testChannelID}, TopMessageID: 7201, TopMessageDate: 1797000201},
			{Peer: &tg.PeerChannel{ChannelID: privateChannelID}, TopMessageID: 7202, TopMessageDate: 1797000202},
		},
		Chats:    []tg.ChatClass{channel, private},
		Users:    users,
		PageSize: 3,
	})
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "after-users.zip")
	result := runExportCommand(t, srv, baseEnv(nil), chooserPrompt("1"), t.TempDir(), nil,
		"export", "--output", outPath, "--method", "phone")
	if result.code != 0 {
		t.Fatalf("chooser export after a user-only page exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	for _, want := range []string{"1. Synthetic Channel (@synthetic_channel)", "2. Synthetic Private (private)"} {
		if !strings.Contains(result.stdout, want) {
			t.Fatalf("chooser list after user-only page lacks %q:\n%s", want, result.stdout)
		}
	}
	if srv.Count("messages.getDialogs") != 4 {
		t.Fatalf("messages.getDialogs calls = %d, want three main-folder pages plus the empty archived request", srv.Count("messages.getDialogs"))
	}
	raw, manifest := readZipManifest(t, outPath)
	if manifest.Channel.Peer != bundle.ChannelRef(testChannelID) || len(manifest.Posts) != 2 {
		t.Fatalf("user-only page stopped enumeration early: channel=%+v posts=%d", manifest.Channel, len(manifest.Posts))
	}
	assertChooserPrivacy(t, result, raw)
	assertReadOnlyRPCs(t, srv)
}

func TestExportChooserGetDialogsFloodWaitHonoredThenSucceeds(t *testing.T) {
	t.Run("honors wait then succeeds", func(t *testing.T) {
		srv := telegramtest.NewServer(t, telegramtest.Options{})
		srv.SetHistory(fixtureMainHistory())
		srv.SetDialogs(fixtureDialogs())
		srv.AddFaults("messages.getDialogs", tgerr.New(420, "FLOOD_WAIT_4"))
		recorder := &sleepRecorder{}
		outDir := t.TempDir()
		outPath := filepath.Join(outDir, "flood.zip")
		result := runExportCommand(t, srv, baseEnv(nil), chooserPrompt("2"), t.TempDir(), func(app *App) {
			app.Sleep = recorder.sleep
		}, "export", "--output", outPath, "--method", "phone")
		if result.code != 0 {
			t.Fatalf("FloodWait chooser export exit = %d, want 0; stderr: %s", result.code, result.stderr)
		}
		if len(recorder.durations) != 1 || recorder.durations[0] != 4*time.Second {
			t.Fatalf("FloodWait sleeps = %v, want exactly [4s]", recorder.durations)
		}
		if srv.Count("messages.getDialogs") != 5 {
			t.Fatalf("messages.getDialogs attempts = %d, want the failed attempt plus main/archive pages and their empty confirmation pages", srv.Count("messages.getDialogs"))
		}
		raw, manifest := readZipManifest(t, outPath)
		if manifest.Channel.Peer != bundle.ChannelRef(testChannelID) || len(manifest.Posts) != 2 {
			t.Fatalf("FloodWait retry lost export data: channel=%+v posts=%d", manifest.Channel, len(manifest.Posts))
		}
		assertChooserPrivacy(t, result, raw)
		assertReadOnlyRPCs(t, srv)
	})

	t.Run("bounded exhaustion fails without output", func(t *testing.T) {
		srv := telegramtest.NewServer(t, telegramtest.Options{})
		srv.SetHistory(fixtureMainHistory())
		srv.SetDialogs(fixtureDialogs())
		srv.SetPersistentFault("messages.getDialogs", tgerr.New(420, "FLOOD_WAIT_3"))
		recorder := &sleepRecorder{}
		outDir := t.TempDir()
		outPath := filepath.Join(outDir, "flood.zip")
		result := runExportCommand(t, srv, baseEnv(nil), chooserPrompt("1"), t.TempDir(), func(app *App) {
			app.Sleep = recorder.sleep
			app.MaxFloodWaitRetries = 2
		}, "export", "--output", outPath, "--method", "phone")
		if result.code != 1 {
			t.Fatalf("exhausted getDialogs FloodWait exit = %d, want 1; stderr: %s", result.code, result.stderr)
		}
		if result.stdout != "" {
			t.Fatalf("failed getDialogs wrote stdout: %s", result.stdout)
		}
		if !strings.Contains(result.stderr, "rate limit") || !strings.Contains(result.stderr, "FloodWait") {
			t.Fatalf("exhausted getDialogs error is not clear: %s", result.stderr)
		}
		if len(recorder.durations) != 2 || recorder.durations[0] != 3*time.Second || recorder.durations[1] != 3*time.Second {
			t.Fatalf("getDialogs retry waits = %v, want two 3s waits", recorder.durations)
		}
		if got := srv.Count("messages.getDialogs"); got != 3 {
			t.Fatalf("messages.getDialogs attempts = %d, want 3 (initial plus two retries)", got)
		}
		if srv.Count("channels.getFullChannel") != 0 || srv.Count("messages.getHistory") != 0 {
			t.Fatal("exhausted dialog listing started an export")
		}
		assertOnlyFiles(t, outDir)
		assertChooserPrivacy(t, result, nil)
		assertReadOnlyRPCs(t, srv)
	})
}

func TestExportChooserGetDialogsPermissionAndTransportErrorsFailWithoutOutput(t *testing.T) {
	cases := []struct {
		name string
		err  *tgerr.Error
	}{
		{name: "permission", err: tgerr.New(403, "CHANNEL_PRIVATE")},
		{name: "transport", err: tgerr.New(500, "INTERNAL")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			srv := telegramtest.NewServer(t, telegramtest.Options{})
			srv.SetHistory(fixtureMainHistory())
			srv.SetDialogs(fixtureDialogs())
			srv.SetPersistentFault("messages.getDialogs", tc.err)
			outDir := t.TempDir()
			outPath := filepath.Join(outDir, "bundle.zip")
			prompt := chooserPrompt("1")
			result := runExportCommand(t, srv, baseEnv(nil), prompt, t.TempDir(), nil,
				"export", "--output", outPath, "--method", "phone")
			if result.code != 1 {
				t.Fatalf("failed getDialogs export exit = %d, want 1; stderr: %s", result.code, result.stderr)
			}
			if result.stdout != "" {
				t.Fatalf("failed getDialogs wrote stdout: %s", result.stdout)
			}
			if !strings.Contains(result.stderr, "error:") || !strings.Contains(result.stderr, "joined-channel") {
				t.Fatalf("failed getDialogs error is not clear: %s", result.stderr)
			}
			if prompt.linePromptCount() != 0 {
				t.Fatalf("failed dialog listing prompted %d times, want none", prompt.linePromptCount())
			}
			if srv.Count("channels.getFullChannel") != 0 || srv.Count("messages.getHistory") != 0 {
				t.Fatal("failed dialog listing started an export")
			}
			assertOnlyFiles(t, outDir)
			assertChooserPrivacy(t, result, nil)
			assertReadOnlyRPCs(t, srv)
		})
	}
}

func TestExportWithChannelSkipsChooserEntirely(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	srv.SetDialogs(fixtureDialogs())
	// If the explicit-selector path fetched dialogs this persistent fault would
	// break the export.
	srv.SetPersistentFault("messages.getDialogs", tgerr.New(500, "INTERNAL"))
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "explicit.zip")
	result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath)...)
	if result.code != 0 {
		t.Fatalf("explicit --channel export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if srv.Count("messages.getDialogs") != 0 {
		t.Fatalf("explicit --channel export called messages.getDialogs %d times, want 0", srv.Count("messages.getDialogs"))
	}
	if result.stderr != "" {
		t.Fatalf("explicit --channel export wrote stderr: %s", result.stderr)
	}
	assertOnlyFiles(t, outDir, "explicit.zip")
	if _, err := os.Stat(outPath); err != nil {
		t.Fatalf("explicit export output missing: %v", err)
	}
	assertReadOnlyRPCs(t, srv)
}

func TestExportWithChannelDoesNotRequireInteractiveTerminal(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	srv.SetDialogs(fixtureDialogs())
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "noninteractive-explicit.zip")
	prompt := &fakePrompter{interactive: false}
	result := runExportCommand(t, srv, baseEnv(nil), prompt, t.TempDir(), nil,
		"export", "--channel", "@synthetic_channel", "--output", outPath, "--method", "qr")
	if result.code != 0 {
		t.Fatalf("non-interactive explicit --channel export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	wantSummary := "Exported 2 posts, 2 threads, 14 messages to " + outPath + ".\n" +
		"Channel: Synthetic Channel (@synthetic_channel)\n" +
		"Coverage: complete; posts 401..402; times 1797900000..1797901000.\n" +
		"Avatars: 0 available, 8 none, 0 unavailable.\n"
	if index := strings.Index(result.stdout, "Exported "); index < 0 || result.stdout[index:] != wantSummary {
		t.Fatalf("unexpected explicit QR export summary:\n--- got ---\n%s--- want ---\n%s", result.stdout, wantSummary)
	}
	if srv.Count("messages.getDialogs") != 0 {
		t.Fatalf("explicit --channel export called messages.getDialogs %d times, want 0", srv.Count("messages.getDialogs"))
	}
	if prompt.promptCount() != 0 || prompt.linePromptCount() != 0 {
		t.Fatalf("explicit --channel export prompted: secret=%d line=%d", prompt.promptCount(), prompt.linePromptCount())
	}
	assertOnlyFiles(t, outDir, "noninteractive-explicit.zip")
}
