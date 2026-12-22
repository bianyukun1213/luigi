package cli

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/gotd/td/tg"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/telegramtest"
)

func TestExportFailsOnMissingOrAmbiguousChannelPeerClassification(t *testing.T) {
	for _, tc := range []struct {
		name      string
		broadcast bool
		megagroup bool
	}{
		{"missing classification", false, false},
		{"ambiguous classification", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := telegramtest.NewServer(t, telegramtest.Options{})
			cfg := fixtureBaseHistory()
			post := fixturePost(401, 1797900000, "Post with a channel-authored comment")
			root := fixtureRoot(post, 70, testChannelID, testDiscussionID, post.Message)
			sender := &tg.Channel{
				ID:         2000000099,
				AccessHash: 990001,
				Title:      "Unclassified Synthetic Sender",
				Broadcast:  tc.broadcast,
				Megagroup:  tc.megagroup,
				Date:       1700000000,
				Photo:      &tg.ChatPhotoEmpty{},
			}
			sender.SetFlags()
			comment := fixtureComment(71, 1797900100, &tg.PeerChannel{ChannelID: sender.ID}, 70, 0, "Channel-sent comment")
			cfg.ChannelMessages = []tg.MessageClass{post}
			cfg.DiscussionRoots = map[int]int{401: 70}
			cfg.DiscussionStart = map[int][]tg.MessageClass{401: {root}}
			cfg.Threads = map[int][]tg.MessageClass{70: {comment}}
			cfg.Chats = append(cfg.Chats, sender)
			srv.SetHistory(cfg)

			outPath := filepath.Join(t.TempDir(), "bundle.zip")
			result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath)...)
			if result.code != 1 {
				t.Fatalf("export exit = %d, want 1; stdout: %s; stderr: %s", result.code, result.stdout, result.stderr)
			}
			if !strings.Contains(result.stderr, "megagroup/broadcast classification") &&
				!strings.Contains(result.stderr, "megagroup/broadcast") {
				t.Fatalf("export error does not explain the missing classification: %s", result.stderr)
			}
			assertOnlyFiles(t, filepath.Dir(outPath))
		})
	}
}

func TestExportFailsOnAmbiguousLinkedDiscussionClassification(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	cfg := fixtureBaseHistory()
	discussion, ok := cfg.FullChats[1].(*tg.Channel)
	if !ok {
		t.Fatal("fixture discussion is not a channel")
	}
	ambiguous := *discussion
	ambiguous.Broadcast = true
	ambiguous.SetFlags()
	cfg.FullChats[1] = &ambiguous
	cfg.Chats[1] = &ambiguous
	srv.SetHistory(cfg)

	outPath := filepath.Join(t.TempDir(), "bundle.zip")
	result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath)...)
	if result.code != 1 {
		t.Fatalf("export exit = %d, want 1; stdout: %s; stderr: %s", result.code, result.stdout, result.stderr)
	}
	if !strings.Contains(result.stderr, "megagroup/broadcast classification") &&
		!strings.Contains(result.stderr, "megagroup/broadcast") {
		t.Fatalf("export error does not explain the ambiguous discussion classification: %s", result.stderr)
	}
	assertOnlyFiles(t, filepath.Dir(outPath))
}
