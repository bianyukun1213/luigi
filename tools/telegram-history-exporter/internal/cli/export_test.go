package cli

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/bundle"
	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/exporter"
	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/telegramtest"
)

func readZipManifest(t *testing.T, path string) ([]byte, *bundle.Manifest) {
	t.Helper()
	verified, err := bundle.VerifyArchive(path, bundle.Limits{})
	if err != nil {
		t.Fatalf("VerifyArchive(%s): %v", path, err)
	}
	reader, err := zip.OpenReader(path)
	if err != nil {
		t.Fatalf("open exported archive: %v", err)
	}
	defer func() { _ = reader.Close() }()
	if len(reader.File) != 1 {
		t.Fatalf("archive has %d entries, want only manifest.json", len(reader.File))
	}
	entry := reader.File[0]
	if entry.Name != "manifest.json" || entry.FileInfo().IsDir() {
		t.Fatalf("unexpected archive entry %q", entry.Name)
	}
	if entry.Method != zip.Store {
		t.Fatalf("manifest entry method = %d, want stored", entry.Method)
	}
	if !entry.Modified.Equal(time.Date(1980, 1, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("archive timestamp = %v, want fixed 1980-01-01", entry.Modified)
	}
	stream, err := entry.Open()
	if err != nil {
		t.Fatalf("open manifest entry: %v", err)
	}
	raw, err := io.ReadAll(stream)
	if err != nil {
		t.Fatalf("read manifest entry: %v", err)
	}
	if err := stream.Close(); err != nil {
		t.Fatalf("close manifest entry: %v", err)
	}
	manifest, err := bundle.DecodeManifest(raw)
	if err != nil {
		t.Fatalf("decode exported manifest: %v", err)
	}
	if err := bundle.Validate(manifest); err != nil {
		t.Fatalf("exported manifest invalid: %v", err)
	}
	if verified.Channel.Peer != manifest.Channel.Peer || verified.ExportedAt != manifest.ExportedAt {
		t.Fatal("verified manifest differs from the readable archive manifest")
	}
	return raw, manifest
}

func listDirNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read directory %s: %v", dir, err)
	}
	names := make([]string, 0, len(entries))
	for _, entry := range entries {
		names = append(names, entry.Name())
	}
	sort.Strings(names)
	return names
}

func assertOnlyFiles(t *testing.T, dir string, want ...string) {
	t.Helper()
	sort.Strings(want)
	if got := listDirNames(t, dir); len(got) != len(want) || strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("directory %s contains %v, want %v", dir, got, want)
	}
}

func TestExportPublicChannelByUsernameAndLink(t *testing.T) {
	selectors := []string{
		"@Synthetic_Channel",
		"https://t.me/Synthetic_Channel/?utm_source=test#frag",
		"http://t.me/synthetic_channel",
		"t.me/Synthetic_Channel/",
	}
	for i, selector := range selectors {
		t.Run(selector, func(t *testing.T) {
			srv := telegramtest.NewServer(t, telegramtest.Options{})
			srv.SetHistory(fixtureMainHistory())
			outDir := t.TempDir()
			outPath := filepath.Join(outDir, "history.zip")
			args := []string{"export", "--channel", selector, "--output", outPath, "--method", "phone"}
			result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, args...)
			if result.code != 0 {
				t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
			}
			if result.stderr != "" {
				t.Fatalf("successful export wrote to stderr: %s", result.stderr)
			}
			wantSummary := "Exported 2 posts, 2 threads, 14 messages to " + outPath + ".\n" +
				"Channel: Synthetic Channel (@synthetic_channel)\n" +
				"Coverage: complete; posts 401..402; times 1797900000..1797901000.\n" +
				"Avatars: 0 available, 8 none, 0 unavailable.\n"
			if result.stdout != wantSummary {
				t.Fatalf("unexpected success output:\n--- got ---\n%s--- want ---\n%s", result.stdout, wantSummary)
			}
			assertOnlyFiles(t, outDir, "history.zip")
			requests := srv.Requests()
			if len(requests) == 0 || requests[0].Method != "contacts.resolveUsername" || requests[0].Username != "synthetic_channel" {
				t.Fatalf("first request was not a normalized username resolution: %+v", requests)
			}
			// Threads 401 and 402 take two reply pages each (one data page and
			// one empty confirmation page because getReplies omits the root);
			// root-only post 404 takes one empty page.
			if srv.Count("messages.getReplies") != 5 {
				t.Fatalf("messages.getReplies calls = %d, want 5 (posts 401, 402, 404)", srv.Count("messages.getReplies"))
			}
			for _, record := range requests {
				if record.Method == "messages.getHistory" && record.PeerChannelID != testChannelID {
					t.Fatalf("getHistory was called on peer %d, want only the selected channel %d", record.PeerChannelID, testChannelID)
				}
				if record.Method == "messages.getReplies" && record.PeerChannelID != testDiscussionID {
					t.Fatalf("getReplies was called on peer %d, want the linked discussion %d", record.PeerChannelID, testDiscussionID)
				}
			}
			raw, manifest := readZipManifest(t, outPath)
			for _, secret := range commandSecrets(strconv.FormatInt(testChannelAccess, 10), strconv.FormatInt(testDiscussionAccess, 10), "Excellent summary", "Synthetic release notes", "Second direct comment") {
				if strings.Contains(result.stdout+result.stderr, secret) {
					t.Fatalf("export output leaked %q", secret)
				}
			}
			for _, forbidden := range []string{strconv.FormatInt(testChannelAccess, 10), strconv.FormatInt(testDiscussionAccess, 10), telegramtest.DefaultAPIHash, fakeSessionPassphrase} {
				if bytes.Contains(raw, []byte(forbidden)) {
					t.Fatalf("manifest leaked sensitive value %q", forbidden)
				}
			}
			if manifest.ExportedAt != fixedNow().Unix() {
				t.Fatalf("exportedAt = %d, want fixed clock %d", manifest.ExportedAt, fixedNow().Unix())
			}
			if i == 0 {
				assertMainManifest(t, manifest)
			} else {
				if len(manifest.Posts) != 2 || len(manifest.Threads) != 2 || len(manifest.Authors) != 8 {
					t.Fatalf("selector %q produced a different manifest shape", selector)
				}
			}
		})
	}
}

func assertMainManifest(t *testing.T, manifest *bundle.Manifest) {
	t.Helper()
	if manifest.Format != "telegram-history-bundle" || manifest.Version != 2 {
		t.Fatalf("unexpected format/version: %s %d", manifest.Format, manifest.Version)
	}
	if manifest.ExportedAt <= 0 {
		t.Fatalf("exportedAt = %d, want a positive Unix timestamp", manifest.ExportedAt)
	}
	if manifest.Exporter != (bundle.Exporter{Name: "telegram-history-exporter", Version: "0.1.0"}) {
		t.Fatalf("unexpected exporter: %+v", manifest.Exporter)
	}
	if manifest.ExporterAccount != (bundle.Peer{Peer: "user:" + strconv.FormatInt(testExporterID, 10), Title: "Fake Exporter", Username: "fake_exporter"}) {
		t.Fatalf("unexpected exporterAccount: %+v", manifest.ExporterAccount)
	}
	if manifest.Channel != (bundle.Peer{Peer: "channel:broadcast:" + strconv.FormatInt(testChannelID, 10), Title: "Synthetic Channel", Username: "synthetic_channel"}) {
		t.Fatalf("unexpected channel: %+v", manifest.Channel)
	}
	wantDiscussion := &bundle.Discussion{Peer: "channel:megagroup:" + strconv.FormatInt(testDiscussionID, 10), Title: "Synthetic Discussion", Username: "synthetic_discussion"}
	if manifest.Discussion == nil || *manifest.Discussion != *wantDiscussion {
		t.Fatalf("unexpected discussion: %+v", manifest.Discussion)
	}
	requested := manifest.Range.Requested
	if requested.Since != nil || requested.Until != nil || requested.MinPostID != nil || requested.MaxPostID != nil {
		t.Fatalf("unexpected requested range: %+v", requested)
	}
	coverage := manifest.Range.Coverage
	if !coverage.Complete || coverage.OldestPostID == nil || *coverage.OldestPostID != 401 ||
		coverage.NewestPostID == nil || *coverage.NewestPostID != 402 ||
		coverage.OldestPostAt == nil || *coverage.OldestPostAt != 1797900000 ||
		coverage.NewestPostAt == nil || *coverage.NewestPostAt != 1797901000 {
		t.Fatalf("unexpected coverage: %+v", coverage)
	}

	wantAuthors := map[string]struct {
		title    string
		username string
		isBot    *bool
	}{
		"channel:broadcast:2000000001": {"Synthetic Channel", "synthetic_channel", nil},
		"chat:2000000003":              {"Synthetic Basic Group", "", nil},
		"channel:megagroup:2000000002": {"Synthetic Discussion", "synthetic_discussion", nil},
		"user:510000001":               {"Ada Synthetic", "ada_synthetic", boolPtr(false)},
		"user:510000002":               {"Ben Synthetic", "ben_synthetic", boolPtr(false)},
		"user:510000003":               {"Cy Synthetic", "", boolPtr(false)},
		"user:510000004":               {"Dana Synthetic", "dana_synthetic", boolPtr(false)},
		"user:510000005":               {"Synthetic Notify Bot", "synthetic_notify_bot", boolPtr(true)},
	}
	if len(manifest.Authors) != len(wantAuthors) {
		t.Fatalf("authors count = %d, want %d: %+v", len(manifest.Authors), len(wantAuthors), manifest.Authors)
	}
	for ref, want := range wantAuthors {
		author, ok := manifest.Authors[ref]
		if !ok {
			t.Fatalf("author %s is missing", ref)
		}
		if author.Title != want.title || author.Username != want.username {
			t.Fatalf("author %s = %+v, want title %q username %q", ref, author, want.title, want.username)
		}
		if (author.IsBot == nil) != (want.isBot == nil) || (author.IsBot != nil && *author.IsBot != *want.isBot) {
			t.Fatalf("author %s isBot = %v, want %v", ref, author.IsBot, want.isBot)
		}
		wantAvatar := bundle.Avatar{State: "none"}
		if author.Avatar != wantAvatar {
			t.Fatalf("author %s avatar = %+v, want none for a sender without a photo", ref, author.Avatar)
		}
	}

	if len(manifest.Posts) != 2 || manifest.Posts[0].ID != 401 || manifest.Posts[1].ID != 402 {
		t.Fatalf("unexpected posts: %+v", manifest.Posts)
	}
	post401 := manifest.Posts[0]
	if post401.Date != 1797900000 || post401.Text == "" || post401.Caption != "" || post401.Media != nil || post401.EditedAt != nil {
		t.Fatalf("unexpected post 401: %+v", post401)
	}
	if len(post401.Entities) != 3 || post401.Entities[0] != (bundle.Entity{Type: "bold", Offset: 3, Length: 23}) ||
		post401.Entities[1] != (bundle.Entity{Type: "url", Offset: 46, Length: 30}) ||
		post401.Entities[2] != (bundle.Entity{Type: "text_link", Offset: 85, Length: 15, URL: "https://example.test/launch?from=post"}) {
		t.Fatalf("unexpected post 401 entities: %+v", post401.Entities)
	}
	post402 := manifest.Posts[1]
	if post402.Date != 1797901000 || post402.Text != "" || post402.Caption == "" || post402.Media == nil || post402.Media.Type != "video" {
		t.Fatalf("unexpected post 402: %+v", post402)
	}
	if len(post402.Entities) != 0 || len(post402.CaptionEntities) != 2 || post402.CaptionEntities[1] != (bundle.Entity{Type: "url", Offset: 34, Length: 29}) {
		t.Fatalf("unexpected post 402 caption entities: %+v", post402.CaptionEntities)
	}

	if len(manifest.Threads) != 2 || manifest.Threads[0].PostID != 401 || manifest.Threads[1].PostID != 402 {
		t.Fatalf("unexpected threads: %+v", manifest.Threads)
	}
	thread401 := manifest.Threads[0]
	if thread401.RootMessageID != 70 || thread401.PostID == thread401.RootMessageID {
		t.Fatalf("unexpected first thread identity: %+v", thread401)
	}
	if len(thread401.Messages) != 10 {
		t.Fatalf("thread 401 messages = %d, want 10: %+v", len(thread401.Messages), thread401.Messages)
	}
	for i, message := range thread401.Messages {
		if message.ID != int64(70+i) {
			t.Fatalf("thread 401 message %d id = %d, want %d", i, message.ID, 70+i)
		}
		if message.ThreadRootMessageID != 70 {
			t.Fatalf("thread 401 message %d root = %d, want 70", i, message.ThreadRootMessageID)
		}
	}
	root := thread401.Messages[0]
	if root.ReplyToMessageID != nil || root.SenderRef != "channel:broadcast:2000000001" || root.Date != 1797900001 {
		t.Fatalf("unexpected automatic-forward root: %+v", root)
	}
	if len(root.Entities) != 3 || root.Entities[2].Type != "text_link" || root.Entities[2].URL != "https://example.test/launch?from=post" {
		t.Fatalf("root content/entities lost: %+v", root.Entities)
	}
	m71 := thread401.Messages[1]
	if m71.SenderRef != "user:510000001" || m71.ReplyToMessageID == nil || *m71.ReplyToMessageID != 70 {
		t.Fatalf("unexpected direct comment 71: %+v", m71)
	}
	if m71.Entities[2].URL != "https://example.test/details/71" || m71.Entities[2].Offset != 72 || m71.Entities[2].Length != 15 {
		t.Fatalf("unexpected text_link on comment 71: %+v", m71.Entities)
	}
	m72 := thread401.Messages[2]
	if m72.SenderRef != "channel:broadcast:2000000001" || m72.EditedAt == nil || *m72.EditedAt != 1797900250 {
		t.Fatalf("unexpected channel-authored edited comment 72: %+v", m72)
	}
	m73 := thread401.Messages[3]
	if m73.SenderRef != "user:510000003" || m73.Text != "" || m73.Caption != "" || m73.Media == nil || m73.Media.Type != "photo" {
		t.Fatalf("unexpected media-only comment 73: %+v", m73)
	}
	m74 := thread401.Messages[4]
	if m74.SenderRef != "channel:megagroup:2000000002" || m74.Caption == "" || m74.Text != "" || len(m74.CaptionEntities) != 1 || m74.Media == nil || m74.Media.Type != "photo" {
		t.Fatalf("unexpected supergroup caption comment 74: %+v", m74)
	}
	m75 := thread401.Messages[5]
	if m75.ReplyToMessageID == nil || *m75.ReplyToMessageID != 71 || m75.ThreadRootMessageID != 70 {
		t.Fatalf("unexpected nested reply 75: %+v", m75)
	}
	m77 := thread401.Messages[7]
	if m77.SenderRef != "user:510000005" || m77.Entities[0].Type != "url" {
		t.Fatalf("unexpected bot comment 77: %+v", m77)
	}
	m79 := thread401.Messages[9]
	if m79.SenderRef != "chat:2000000003" {
		t.Fatalf("unexpected basic group sender: %+v", m79)
	}

	thread402 := manifest.Threads[1]
	if thread402.PostID != 402 || thread402.RootMessageID != 80 || len(thread402.Messages) != 4 {
		t.Fatalf("unexpected thread 402: %+v", thread402)
	}
	ids := []int64{80, 81, 82, 83}
	for i, message := range thread402.Messages {
		if message.ID != ids[i] {
			t.Fatalf("thread 402 message %d id = %d, want %d", i, message.ID, ids[i])
		}
	}
	if thread402.Messages[0].SenderRef != "channel:broadcast:2000000001" || thread402.Messages[0].ReplyToMessageID != nil || thread402.Messages[0].Media == nil || thread402.Messages[0].Media.Type != "video" {
		t.Fatalf("unexpected root 80: %+v", thread402.Messages[0])
	}
	if thread402.Messages[1].ReplyToMessageID == nil || *thread402.Messages[1].ReplyToMessageID != 80 {
		t.Fatalf("unexpected direct comment 81: %+v", thread402.Messages[1])
	}
	if thread402.Messages[2].ReplyToMessageID == nil || *thread402.Messages[2].ReplyToMessageID != 81 {
		t.Fatalf("unexpected nested reply 82: %+v", thread402.Messages[2])
	}
	m83 := thread402.Messages[3]
	if m83.ReplyToMessageID == nil || *m83.ReplyToMessageID != 80 || len(m83.Entities) != 1 || m83.Entities[0] != (bundle.Entity{Type: "text_link", Offset: 12, Length: 15, URL: "https://example.test/guide/83"}) {
		t.Fatalf("unexpected emoji text_link comment 83: %+v", m83)
	}
}

func boolPtr(value bool) *bool { return &value }

func TestExportExcludesPostsWithoutThreadsAndForwardedCopies(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	outPath := filepath.Join(t.TempDir(), "bundle.zip")
	result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath)...)
	if result.code != 0 {
		t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	_, manifest := readZipManifest(t, outPath)
	ids := make([]int64, 0, len(manifest.Posts))
	for _, post := range manifest.Posts {
		ids = append(ids, post.ID)
	}
	if fmt.Sprint(ids) != "[401 402]" {
		t.Fatalf("exported posts = %v, want only [401 402]", ids)
	}
	for _, thread := range manifest.Threads {
		if thread.PostID == 403 || thread.PostID == 404 || thread.PostID == 405 || thread.PostID == 406 {
			t.Fatalf("post without a valid threaded root was exported: %+v", thread)
		}
		if thread.RootMessageID == 84 || thread.RootMessageID == 90 {
			t.Fatalf("root-only thread or user-forwarded copy became a root: %+v", thread)
		}
		for _, message := range thread.Messages {
			if message.ID == 90 || message.ID == 91 || message.ID == 92 || message.ID == 93 || message.ID == 94 || message.ID == 95 {
				t.Fatalf("unrelated or forwarded discussion message leaked into the bundle: %+v", message)
			}
			if message.SenderRef == "user:510000004" && message.ID != 76 && message.ID != 82 {
				t.Fatalf("unexpected Dana message: %+v", message)
			}
		}
	}
	// Post 403 must have produced an MSG_ID_INVALID discussion response, which
	// is treated as "no thread" and not as a fatal error.
	seen403 := false
	for _, record := range srv.Requests() {
		if record.Method == "messages.getDiscussionMessage" && record.MsgID == 403 {
			seen403 = true
		}
	}
	if !seen403 {
		t.Fatal("exporter never queried the discussion relation for post 403")
	}
}

func TestExportFullPagedHistoryAndThreadsCompleteAndOrdered(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	cfg := fixtureBaseHistory()
	ada := &tg.PeerUser{UserID: 510000001}
	ben := &tg.PeerUser{UserID: 510000002}

	const postCount = 45
	posts := make([]tg.MessageClass, 0, postCount)
	threadedPosts := []int{1005, 1020, 1044}
	for i := 0; i < postCount; i++ {
		id := 1000 + i
		post := fixturePost(id, 1800000000+i*10, fmt.Sprintf("Paged post %d", id))
		posts = append(posts, post)
	}
	for threadedIndex, postID := range threadedPosts {
		index := postID - 1000
		post := posts[index].(*tg.Message)
		rootID := 5000 + threadedIndex*1000
		root := fixtureRoot(post, rootID, testChannelID, testDiscussionID, post.Message)
		cfg.DiscussionRoots[postID] = rootID
		cfg.DiscussionStart[postID] = []tg.MessageClass{root}
		comments := make([]tg.MessageClass, 0)
		count := 1
		if postID == 1005 {
			count = 125
		} else if postID == 1020 {
			count = 12
		}
		for j := 1; j <= count; j++ {
			from := tg.PeerClass(ada)
			if j%2 == 0 {
				from = ben
			}
			comment := fixtureComment(rootID+j, post.Date+100+j, from, rootID, 0, fmt.Sprintf("Thread %d comment %d", rootID, j))
			comments = append(comments, comment)
		}
		cfg.Threads[rootID] = comments // Telegram may omit the root from getReplies.
	}
	cfg.ChannelMessages = posts
	cfg.HistoryPageSize = 7
	cfg.ThreadPageSize = 9
	srv.SetHistory(cfg)

	outPath := filepath.Join(t.TempDir(), "paged.zip")
	result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath)...)
	if result.code != 0 {
		t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	_, manifest := readZipManifest(t, outPath)
	wantCounts := map[int64]int{1005: 126, 1020: 13, 1044: 2}
	if len(manifest.Posts) != 3 || len(manifest.Threads) != 3 {
		t.Fatalf("posts=%d threads=%d, want 3 and 3", len(manifest.Posts), len(manifest.Threads))
	}
	expectedPostIDs := []int64{1005, 1020, 1044}
	for i, post := range manifest.Posts {
		if post.ID != expectedPostIDs[i] {
			t.Fatalf("post %d id = %d, want %d", i, post.ID, expectedPostIDs[i])
		}
	}
	for i, thread := range manifest.Threads {
		if thread.PostID != expectedPostIDs[i] {
			t.Fatalf("thread %d postId = %d, want %d", i, thread.PostID, expectedPostIDs[i])
		}
		if len(thread.Messages) != wantCounts[thread.PostID] {
			t.Fatalf("thread %d has %d messages, want %d", thread.PostID, len(thread.Messages), wantCounts[thread.PostID])
		}
		previous := int64(0)
		for j, message := range thread.Messages {
			if message.ID <= previous {
				t.Fatalf("thread %d message ids are not strictly ascending at %d", thread.PostID, j)
			}
			previous = message.ID
			if message.ThreadRootMessageID != thread.RootMessageID {
				t.Fatalf("thread %d message %d root = %d, want %d", thread.PostID, message.ID, message.ThreadRootMessageID, thread.RootMessageID)
			}
		}
		root := thread.Messages[0]
		if root.ID != thread.RootMessageID || root.ReplyToMessageID != nil || root.SenderRef != "channel:broadcast:2000000001" {
			t.Fatalf("thread %d root is not first/lowest or lacks its native identity: %+v", thread.PostID, root)
		}
		for j := 1; j < len(thread.Messages); j++ {
			message := thread.Messages[j]
			if message.ReplyToMessageID == nil || *message.ReplyToMessageID != thread.RootMessageID {
				t.Fatalf("thread %d message %d parent = %v, want root %d", thread.PostID, message.ID, message.ReplyToMessageID, thread.RootMessageID)
			}
		}
	}

	historyRequests := make([]telegramtest.RequestRecord, 0)
	replyRequests := make([]telegramtest.RequestRecord, 0)
	discussionCalls := 0
	for _, record := range srv.Requests() {
		switch record.Method {
		case "messages.getHistory":
			if record.Limit != 100 {
				t.Fatalf("getHistory limit = %d, want 100", record.Limit)
			}
			if record.PeerChannelID != testChannelID {
				t.Fatalf("getHistory peer = %d, want selected channel", record.PeerChannelID)
			}
			historyRequests = append(historyRequests, record)
		case "messages.getReplies":
			if record.Limit != 100 {
				t.Fatalf("getReplies limit = %d, want 100", record.Limit)
			}
			if record.PeerChannelID != testDiscussionID {
				t.Fatalf("getReplies peer = %d, want linked discussion", record.PeerChannelID)
			}
			replyRequests = append(replyRequests, record)
		case "messages.getDiscussionMessage":
			discussionCalls++
		}
	}
	if len(historyRequests) < 7 {
		t.Fatalf("getHistory requests = %d, want at least 7 for 45 posts with page size 7", len(historyRequests))
	}
	if discussionCalls != postCount {
		t.Fatalf("getDiscussionMessage calls = %d, want %d", discussionCalls, postCount)
	}
	if historyRequests[0].OffsetID != 0 {
		t.Fatalf("first history offset = %d, want 0", historyRequests[0].OffsetID)
	}
	previousOffset := 0
	for i := 1; i < len(historyRequests); i++ {
		record := historyRequests[i]
		if i == 1 {
			if record.OffsetID <= 0 {
				t.Fatalf("second history offset = %d, want a positive cursor", record.OffsetID)
			}
		} else if record.OffsetID <= 0 || record.OffsetID >= previousOffset {
			t.Fatalf("history offsets not strictly decreasing: %d then %d", previousOffset, record.OffsetID)
		}
		previousOffset = record.OffsetID
	}
	countRoot5000 := 0
	previousOffset = 0
	for _, record := range replyRequests {
		if record.MsgID != 5000 {
			continue
		}
		countRoot5000++
		if countRoot5000 == 1 {
			if record.OffsetID != 0 {
				t.Fatalf("thread 5000 first offset = %d, want 0", record.OffsetID)
			}
		} else if countRoot5000 == 2 {
			if record.OffsetID <= 0 {
				t.Fatalf("thread 5000 second offset = %d, want a positive cursor", record.OffsetID)
			}
		} else if record.OffsetID <= 0 || record.OffsetID >= previousOffset {
			t.Fatalf("thread 5000 offsets not strictly decreasing: %d then %d", previousOffset, record.OffsetID)
		}
		previousOffset = record.OffsetID
	}
	if countRoot5000 < 14 {
		t.Fatalf("thread 5000 getReplies requests = %d, want multiple pages covering 125 comments", countRoot5000)
	}
}

func buildThreadedRangeFixture() telegramtest.HistoryConfig {
	cfg := fixtureBaseHistory()
	postCount := 12
	posts := make([]tg.MessageClass, 0, postCount)
	ada := &tg.PeerUser{UserID: 510000001}
	for i := 0; i < postCount; i++ {
		id := 101 + i
		post := fixturePost(id, 10000+i*100, fmt.Sprintf("Range post %d", id))
		posts = append(posts, post)
		rootID := 8000 + i
		root := fixtureRoot(post, rootID, testChannelID, testDiscussionID, post.Message)
		commentDate := 500 // before every tested lower bound
		if i%2 == 1 {
			commentDate = 999999 // after every tested upper bound
		}
		comment := fixtureComment(9000+i, commentDate, ada, rootID, 0, fmt.Sprintf("Range comment %d", id))
		cfg.DiscussionRoots[id] = rootID
		cfg.DiscussionStart[id] = []tg.MessageClass{root}
		cfg.Threads[rootID] = []tg.MessageClass{root, comment}
	}
	cfg.ChannelMessages = posts
	cfg.HistoryPageSize = 4
	cfg.ThreadPageSize = 1
	return cfg
}

func selectedPostIDs(manifest *bundle.Manifest) []int64 {
	ids := make([]int64, 0, len(manifest.Posts))
	for _, post := range manifest.Posts {
		ids = append(ids, post.ID)
	}
	return ids
}

func TestExportRangeBoundsInclusiveIntersectionAndCompleteThreads(t *testing.T) {
	tests := []struct {
		name          string
		extra         []string
		wantIDs       []int64
		wantSince     int64
		wantUntil     int64
		wantMinPostID int64
		wantMaxPostID int64
		maxHistory    int
	}{
		{
			name:       "since inclusive",
			extra:      []string{"--since", "10300"},
			wantIDs:    []int64{104, 105, 106, 107, 108, 109, 110, 111, 112},
			wantSince:  10300,
			maxHistory: 3,
		},
		{
			name:      "until inclusive",
			extra:     []string{"--until", "10400"},
			wantIDs:   []int64{101, 102, 103, 104, 105},
			wantUntil: 10400,
		},
		{
			name:          "id bounds inclusive",
			extra:         []string{"--min-post-id", "105", "--max-post-id", "108"},
			wantIDs:       []int64{105, 106, 107, 108},
			wantMinPostID: 105,
			wantMaxPostID: 108,
		},
		{
			name:          "intersection",
			extra:         []string{"--since", "10200", "--until", "10800", "--min-post-id", "105", "--max-post-id", "110"},
			wantIDs:       []int64{105, 106, 107, 108, 109},
			wantSince:     10200,
			wantUntil:     10800,
			wantMinPostID: 105,
			wantMaxPostID: 110,
		},
		{
			name:      "empty range",
			extra:     []string{"--since", "999999"},
			wantIDs:   []int64{},
			wantSince: 999999,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := telegramtest.NewServer(t, telegramtest.Options{})
			srv.SetHistory(buildThreadedRangeFixture())
			outPath := filepath.Join(t.TempDir(), "range.zip")
			result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath, tc.extra...)...)
			if result.code != 0 {
				t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
			}
			_, manifest := readZipManifest(t, outPath)
			if got := fmt.Sprint(selectedPostIDs(manifest)); got != fmt.Sprint(tc.wantIDs) {
				t.Fatalf("selected posts = %s, want %v", got, tc.wantIDs)
			}
			requested := manifest.Range.Requested
			checkBound := func(name string, got *int64, want int64) {
				if want == 0 {
					if got != nil {
						t.Fatalf("requested.%s = %d, want null", name, *got)
					}
					return
				}
				if got == nil || *got != want {
					t.Fatalf("requested.%s = %v, want %d", name, got, want)
				}
			}
			checkBound("since", requested.Since, tc.wantSince)
			checkBound("until", requested.Until, tc.wantUntil)
			checkBound("minPostId", requested.MinPostID, tc.wantMinPostID)
			checkBound("maxPostId", requested.MaxPostID, tc.wantMaxPostID)

			if len(tc.wantIDs) == 0 {
				if len(manifest.Threads) != 0 || len(manifest.Authors) != 0 {
					t.Fatal("empty range exported threads or authors")
				}
				coverage := manifest.Range.Coverage
				if !coverage.Complete || coverage.OldestPostID != nil || coverage.NewestPostID != nil || coverage.OldestPostAt != nil || coverage.NewestPostAt != nil {
					t.Fatalf("empty range coverage must be null with complete=true: %+v", coverage)
				}
				if srv.Count("messages.getDiscussionMessage") != 0 || srv.Count("messages.getReplies") != 0 {
					t.Fatalf("empty range still queried threads: discussion=%d replies=%d", srv.Count("messages.getDiscussionMessage"), srv.Count("messages.getReplies"))
				}
			}
			// Every exported thread keeps its complete 2-message thread even
			// though comment timestamps are unrelated to the requested bounds.
			for _, thread := range manifest.Threads {
				if len(thread.Messages) != 2 {
					t.Fatalf("thread %d has %d messages, want complete root+comment", thread.PostID, len(thread.Messages))
				}
				if thread.Messages[1].Date > 500 && thread.Messages[1].Date < 999999 {
					t.Fatalf("comment %d lost its out-of-bounds date", thread.Messages[1].ID)
				}
			}
			first := srv.Requests()
			var firstHistory *telegramtest.RequestRecord
			historyCount := 0
			for i := range first {
				if first[i].Method == "messages.getHistory" {
					historyCount++
					if firstHistory == nil {
						firstHistory = &first[i]
					}
				}
			}
			if firstHistory == nil || historyCount == 0 {
				t.Fatal("no channel history request was made")
			}
			if tc.wantUntil != 0 && firstHistory.OffsetDate != int(tc.wantUntil)+1 {
				t.Fatalf("server until filter OffsetDate = %d, want %d", firstHistory.OffsetDate, tc.wantUntil+1)
			}
			if tc.wantMinPostID != 0 && firstHistory.MinID != int(tc.wantMinPostID)-1 {
				t.Fatalf("server lower id filter MinID = %d, want %d", firstHistory.MinID, tc.wantMinPostID-1)
			}
			if tc.wantMaxPostID != 0 && firstHistory.MaxID != int(tc.wantMaxPostID)+1 {
				t.Fatalf("server upper id filter MaxID = %d, want %d", firstHistory.MaxID, tc.wantMaxPostID+1)
			}
			if tc.maxHistory > 0 && historyCount > tc.maxHistory {
				t.Fatalf("bounded history used %d requests, want at most %d", historyCount, tc.maxHistory)
			}
		})
	}
}

func TestExportNoLinkedDiscussionProducesValidEmptyBundle(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	cfg := fixtureBaseHistory()
	cfg.FullChannel = fixtureFullChannel(testChannelID, 0)
	cfg.FullChats = []tg.ChatClass{cfg.ResolvedChats[0]}
	cfg.ChannelMessages = []tg.MessageClass{
		fixturePost(1, 1797900000, "Quiet channel post one"),
		fixturePost(2, 1797900100, "Quiet channel post two"),
	}
	srv.SetHistory(cfg)
	outPath := filepath.Join(t.TempDir(), "empty.zip")
	result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath)...)
	if result.code != 0 {
		t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	wantSummary := "Exported 0 posts, 0 threads, 0 messages to " + outPath + ".\n" +
		"Channel: Synthetic Channel (@synthetic_channel)\n" +
		"Coverage: complete; empty snapshot; posts null..null; times null..null.\n" +
		"Avatars: 0 available, 0 none, 0 unavailable.\n"
	if result.stdout != wantSummary {
		t.Fatalf("unexpected empty-snapshot summary:\n--- got ---\n%s--- want ---\n%s", result.stdout, wantSummary)
	}
	raw, manifest := readZipManifest(t, outPath)
	if manifest.Discussion != nil {
		t.Fatalf("discussion = %+v, want null", manifest.Discussion)
	}
	if len(manifest.Posts) != 0 || len(manifest.Threads) != 0 || len(manifest.Authors) != 0 {
		t.Fatalf("no-linked-group bundle must be empty: posts=%d threads=%d authors=%d", len(manifest.Posts), len(manifest.Threads), len(manifest.Authors))
	}
	coverage := manifest.Range.Coverage
	if !coverage.Complete || coverage.OldestPostID != nil || coverage.NewestPostID != nil || coverage.OldestPostAt != nil || coverage.NewestPostAt != nil {
		t.Fatalf("unexpected empty coverage: %+v", coverage)
	}
	for _, want := range []string{`"discussion": null`, `"authors": {}`, `"posts": []`, `"threads": []`} {
		if !bytes.Contains(raw, []byte(want)) {
			t.Fatalf("empty manifest JSON lacks %s:\n%s", want, raw)
		}
	}
	if srv.Count("messages.getDiscussionMessage") != 0 || srv.Count("messages.getReplies") != 0 {
		t.Fatalf("no-linked-group export queried threads: discussion=%d replies=%d",
			srv.Count("messages.getDiscussionMessage"), srv.Count("messages.getReplies"))
	}
	if srv.Count("messages.getHistory") == 0 {
		t.Fatal("no-linked-group export did not read channel history")
	}
}

func TestExportFloodWaitHonoredThenSucceedsAndBoundedExhaustionFails(t *testing.T) {
	t.Run("honors exact waits sequentially then succeeds", func(t *testing.T) {
		srv := telegramtest.NewServer(t, telegramtest.Options{})
		srv.SetHistory(fixtureMainHistory())
		srv.AddFaults("messages.getHistory", tgerr.New(420, "FLOOD_WAIT_3"))
		srv.AddFaults("messages.getDiscussionMessage", tgerr.New(420, "FLOOD_WAIT_1"))
		srv.AddFaults("messages.getReplies", tgerr.New(420, "FLOOD_WAIT_7"))
		recorder := &sleepRecorder{}
		outPath := filepath.Join(t.TempDir(), "flood.zip")
		result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), func(app *App) {
			app.Sleep = recorder.sleep
		}, exportArgs(outPath)...)
		if result.code != 0 {
			t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
		}
		wantWaits := []time.Duration{3 * time.Second, 1 * time.Second, 7 * time.Second}
		if fmt.Sprint(recorder.durations) != fmt.Sprint(wantWaits) {
			t.Fatalf("FloodWait durations = %v, want exactly %v", recorder.durations, wantWaits)
		}
		if srv.Count("messages.getHistory") < 3 {
			t.Fatalf("getHistory retry was not counted: %d", srv.Count("messages.getHistory"))
		}
		_, manifest := readZipManifest(t, outPath)
		if len(manifest.Posts) != 2 || len(manifest.Threads) != 2 {
			t.Fatalf("FloodWait retry lost data: posts=%d threads=%d", len(manifest.Posts), len(manifest.Threads))
		}
	})

	t.Run("bounded retries exhaust and fail without output", func(t *testing.T) {
		srv := telegramtest.NewServer(t, telegramtest.Options{})
		srv.SetHistory(fixtureMainHistory())
		srv.SetPersistentFault("messages.getHistory", tgerr.New(420, "FLOOD_WAIT_2"))
		recorder := &sleepRecorder{}
		outDir := t.TempDir()
		outPath := filepath.Join(outDir, "flood.zip")
		result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), func(app *App) {
			app.Sleep = recorder.sleep
			app.MaxFloodWaitRetries = 2
		}, exportArgs(outPath)...)
		if result.code != 1 {
			t.Fatalf("export exit = %d, want 1; stderr: %s", result.code, result.stderr)
		}
		if result.stdout != "" {
			t.Fatalf("failed export wrote to stdout: %s", result.stdout)
		}
		if !strings.Contains(result.stderr, "rate limit") || !strings.Contains(result.stderr, "FloodWait") {
			t.Fatalf("exhausted FloodWait error is not clear: %s", result.stderr)
		}
		if fmt.Sprint(recorder.durations) != fmt.Sprint([]time.Duration{2 * time.Second, 2 * time.Second}) {
			t.Fatalf("bounded retry waits = %v, want two 2s waits", recorder.durations)
		}
		if got := srv.Count("messages.getHistory"); got != 3 {
			t.Fatalf("getHistory attempts = %d, want 3 (initial + 2 retries)", got)
		}
		assertOnlyFiles(t, outDir)
		assertNoSecrets(t, result.stdout+result.stderr, commandSecrets()...)
	})
}

func TestExportPermissionAndTransportErrorsFailWithoutOutput(t *testing.T) {
	tests := []struct {
		name   string
		method string
		err    *tgerr.Error
	}{
		{"username permission", "contacts.resolveUsername", tgerr.New(403, "USERNAME_NOT_OCCUPIED")},
		{"history permission", "messages.getHistory", tgerr.New(403, "CHANNEL_PRIVATE")},
		{"discussion permission", "messages.getDiscussionMessage", tgerr.New(403, "CHANNEL_PRIVATE")},
		{"replies transport", "messages.getReplies", tgerr.New(500, "INTERNAL")},
		{"full channel transport", "channels.getFullChannel", tgerr.New(500, "INTERNAL")},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := telegramtest.NewServer(t, telegramtest.Options{})
			srv.SetHistory(fixtureMainHistory())
			srv.SetPersistentFault(tc.method, tc.err)
			outDir := t.TempDir()
			outPath := filepath.Join(outDir, "bundle.zip")
			result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath)...)
			if result.code != 1 {
				t.Fatalf("export exit = %d, want 1; stderr: %s", result.code, result.stderr)
			}
			if result.stdout != "" {
				t.Fatalf("failed export wrote stdout: %s", result.stdout)
			}
			if !strings.Contains(result.stderr, "error:") {
				t.Fatalf("failed export wrote no error: %s", result.stderr)
			}
			assertOnlyFiles(t, outDir)
			assertNoSecrets(t, result.stdout+result.stderr, commandSecrets(strconv.FormatInt(testChannelAccess, 10), strconv.FormatInt(testDiscussionAccess, 10))...)
		})
	}

	t.Run("failed forced overwrite preserves previous bundle", func(t *testing.T) {
		srv := telegramtest.NewServer(t, telegramtest.Options{})
		srv.SetHistory(fixtureMainHistory())
		srv.SetPersistentFault("messages.getHistory", tgerr.New(403, "CHANNEL_PRIVATE"))
		outDir := t.TempDir()
		outPath := filepath.Join(outDir, "bundle.zip")
		sentinel := []byte("previous good bundle bytes")
		if err := os.WriteFile(outPath, sentinel, 0o600); err != nil {
			t.Fatalf("write sentinel: %v", err)
		}
		result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath, "--force")...)
		if result.code != 1 {
			t.Fatalf("export exit = %d, want 1", result.code)
		}
		data, err := os.ReadFile(outPath)
		if err != nil {
			t.Fatalf("read preserved output: %v", err)
		}
		if !bytes.Equal(data, sentinel) {
			t.Fatal("failed --force export corrupted the previous good bundle")
		}
		assertOnlyFiles(t, outDir, "bundle.zip")
	})
}

func TestExportContextCancellationFailsPromptlyAndLeavesNoOutput(t *testing.T) {
	for _, force := range []bool{false, true} {
		t.Run(fmt.Sprintf("force=%v", force), func(t *testing.T) {
			srv := telegramtest.NewServer(t, telegramtest.Options{})
			srv.SetHistory(fixtureMainHistory())
			outDir := t.TempDir()
			outPath := filepath.Join(outDir, "bundle.zip")
			var sentinel []byte
			if force {
				sentinel = []byte("previous good bundle bytes")
				if err := os.WriteFile(outPath, sentinel, 0o600); err != nil {
					t.Fatalf("write sentinel: %v", err)
				}
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			var once sync.Once
			srv.SetOnRequest(func(method string) {
				if method == "messages.getHistory" {
					once.Do(cancel)
				}
			})
			var stdout, stderr bytes.Buffer
			app := NewApp(&stdout, &stderr, func(name string) string { return baseEnv(nil)[name] }, exportPrompt(), srv.TelegramOptions())
			app.SessionRoot = t.TempDir()
			app.Now = fixedNow
			args := exportArgs(outPath)
			if force {
				args = append(args, "--force")
			}
			started := time.Now()
			code := app.Run(ctx, args)
			elapsed := time.Since(started)
			if code != 1 {
				t.Fatalf("cancelled export exit = %d, want 1; stderr: %s", code, stderr.String())
			}
			if elapsed > 10*time.Second {
				t.Fatalf("cancelled export took %v, want prompt failure", elapsed)
			}
			if !strings.Contains(stderr.String(), "context canceled") {
				t.Fatalf("cancelled export error is not clear: %s", stderr.String())
			}
			if stdout.Len() != 0 {
				t.Fatalf("cancelled export wrote stdout: %s", stdout.String())
			}
			if force {
				data, err := os.ReadFile(outPath)
				if err != nil {
					t.Fatalf("read preserved output: %v", err)
				}
				if !bytes.Equal(data, sentinel) {
					t.Fatal("cancelled --force export changed the previous good bundle")
				}
				assertOnlyFiles(t, outDir, "bundle.zip")
			} else {
				assertOnlyFiles(t, outDir)
			}
		})
	}
}

func TestExportExistingOutputRequiresForceBeforeAccountWork(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "bundle.zip")
	sentinel := []byte("previous good bundle bytes")
	if err := os.WriteFile(outPath, sentinel, 0o600); err != nil {
		t.Fatalf("write sentinel: %v", err)
	}
	prompt := exportPrompt()
	result := runExportCommand(t, srv, baseEnv(nil), prompt, t.TempDir(), nil, exportArgs(outPath)...)
	if result.code != 1 {
		t.Fatalf("export exit = %d, want 1", result.code)
	}
	if !strings.Contains(result.stderr, "already exists") || !strings.Contains(result.stderr, "--force") {
		t.Fatalf("existing output error lacks --force guidance: %s", result.stderr)
	}
	if result.stdout != "" {
		t.Fatalf("refused export wrote stdout: %s", result.stdout)
	}
	if prompt.promptCount() != 0 {
		t.Fatalf("refused export prompted %d times before refusing", prompt.promptCount())
	}
	if srv.Count("contacts.resolveUsername") != 0 || srv.Count("auth.sendCode") != 0 {
		t.Fatalf("refused export reached Telegram: resolve=%d sendCode=%d",
			srv.Count("contacts.resolveUsername"), srv.Count("auth.sendCode"))
	}
	if data, _ := os.ReadFile(outPath); !bytes.Equal(data, sentinel) {
		t.Fatal("refused export changed the existing output")
	}
	assertOnlyFiles(t, outDir, "bundle.zip")

	replaced := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath, "--force")...)
	if replaced.code != 0 {
		t.Fatalf("forced export exit = %d, want 0; stderr: %s", replaced.code, replaced.stderr)
	}
	if replaced.stderr != "" {
		t.Fatalf("forced export wrote stderr: %s", replaced.stderr)
	}
	if data, _ := os.ReadFile(outPath); bytes.Equal(data, sentinel) {
		t.Fatal("--force did not replace the existing output")
	}
	_, manifest := readZipManifest(t, outPath)
	if len(manifest.Posts) != 2 {
		t.Fatalf("forced output has %d posts, want 2", len(manifest.Posts))
	}
	assertOnlyFiles(t, outDir, "bundle.zip")
}

func TestExportBudgetFailureSuggestsNarrowingAndPreservesExistingOutput(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureMainHistory())
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "bundle.zip")
	result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), func(app *App) {
		app.Limits = bundle.Limits{MaxManifestBytes: 512}
	}, exportArgs(outPath)...)
	if result.code != 1 {
		t.Fatalf("export exit = %d, want 1; stderr: %s", result.code, result.stderr)
	}
	if result.stdout != "" {
		t.Fatalf("budget failure wrote stdout: %s", result.stdout)
	}
	for _, want := range []string{"size budget", "narrow the post range", "--since/--until/--min-post-id/--max-post-id"} {
		if !strings.Contains(result.stderr, want) {
			t.Fatalf("budget error lacks %q: %s", want, result.stderr)
		}
	}
	assertOnlyFiles(t, outDir)

	sentinel := []byte("previous good bundle bytes")
	if err := os.WriteFile(outPath, sentinel, 0o600); err != nil {
		t.Fatalf("write sentinel: %v", err)
	}
	second := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), func(app *App) {
		app.Limits = bundle.Limits{MaxArchiveBytes: 64}
	}, exportArgs(outPath, "--force")...)
	if second.code != 1 {
		t.Fatalf("forced budget failure exit = %d, want 1", second.code)
	}
	if !strings.Contains(second.stderr, "narrow the post range") {
		t.Fatalf("archive budget error lacks guidance: %s", second.stderr)
	}
	if data, _ := os.ReadFile(outPath); !bytes.Equal(data, sentinel) {
		t.Fatal("budget failure corrupted the previous bundle")
	}
	assertOnlyFiles(t, outDir, "bundle.zip")
}

func TestExportUsageErrorsAndHelp(t *testing.T) {
	usageCases := [][]string{
		{"export", "--channel", "", "--output", "out.zip"},
		{"export", "--channel", "@synthetic_channel"},
		{"export", "--channel", "12345", "--output", "out.zip"},
		{"export", "--channel", "@12345", "--output", "out.zip"},
		{"export", "--channel", "https://t.me/+invite", "--output", "out.zip"},
		{"export", "--channel", "t.me/joinchat/abc", "--output", "out.zip"},
		{"export", "--channel", "https://t.me/c/123/4", "--output", "out.zip"},
		{"export", "--channel", "@synthetic_channel", "--output", "out.zip", "--method", "sms"},
		{"export", "--channel", "@synthetic_channel", "--output", "out.zip", "--since", "100", "--until", "50"},
		{"export", "--channel", "@synthetic_channel", "--output", "out.zip", "--min-post-id", "10", "--max-post-id", "5"},
		{"export", "--channel", "@synthetic_channel", "--output", "out.zip", "--since", "-1"},
		{"export", "--channel", "@synthetic_channel", "--output", "out.zip", "--until", "abc"},
		{"export", "--channel", "@synthetic_channel", "--output", "out.zip", "--min-post-id", "0"},
		{"export", "--channel", "@synthetic_channel", "--output", "out.zip", "--max-post-id", "-4"},
		{"export", "--channel", "@synthetic_channel", "--output", "out.zip", "extra"},
		{"export", "--channel", "@synthetic_channel", "--output", "out.zip", "--unknown"},
	}
	for _, args := range usageCases {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			srv := telegramtest.NewServer(t, telegramtest.Options{})
			srv.SetHistory(fixtureMainHistory())
			result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, args...)
			if result.code != 2 {
				t.Fatalf("args %v exit = %d, want 2; stderr: %s", args, result.code, result.stderr)
			}
			if result.stdout != "" {
				t.Fatalf("usage error wrote stdout: %s", result.stdout)
			}
			if !strings.Contains(result.stderr, "error:") {
				t.Fatalf("usage error lacks an error message: %s", result.stderr)
			}
			if srv.Count("contacts.resolveUsername") != 0 || srv.Count("auth.sendCode") != 0 {
				t.Fatalf("usage error reached Telegram: resolve=%d sendCode=%d",
					srv.Count("contacts.resolveUsername"), srv.Count("auth.sendCode"))
			}
		})
	}

	missingChannel := runExportCommand(t, nil, baseEnv(nil), &fakePrompter{interactive: false}, t.TempDir(), nil, "export", "--output", "out.zip")
	if missingChannel.code != 2 || !strings.Contains(missingChannel.stderr, "--channel @username") || !strings.Contains(missingChannel.stderr, "interactive terminal") {
		t.Fatalf("missing --channel result = %d %q", missingChannel.code, missingChannel.stderr)
	}
	missingOutput := runExportCommand(t, nil, baseEnv(nil), exportPrompt(), t.TempDir(), nil, "export", "--channel", "@synthetic_channel")
	if missingOutput.code != 2 || !strings.Contains(missingOutput.stderr, "--output PATH") {
		t.Fatalf("missing --output result = %d %q", missingOutput.code, missingOutput.stderr)
	}

	help := runExportCommand(t, nil, baseEnv(nil), exportPrompt(), t.TempDir(), nil, "export", "--help")
	if help.code != 0 || help.stderr != "" {
		t.Fatalf("export --help result = %d %q %q", help.code, help.stdout, help.stderr)
	}
	for _, want := range []string{"--channel SELECTOR", "--output PATH", "--session PATH", "--since UNIX", "--until UNIX", "--min-post-id N", "--max-post-id N", "--force", "--method qr|phone"} {
		if !strings.Contains(help.stdout, want) {
			t.Fatalf("export help lacks %q:\n%s", want, help.stdout)
		}
	}
	rootHelp := runExportCommand(t, nil, baseEnv(nil), exportPrompt(), t.TempDir(), nil, "help")
	if rootHelp.code != 0 || !strings.Contains(rootHelp.stdout, "export") || !strings.Contains(rootHelp.stdout, "export --help") {
		t.Fatalf("root help does not list export: %s", rootHelp.stdout)
	}
	assertNoSecrets(t, rootHelp.stdout+help.stdout, commandSecrets()...)
}

func TestExportNamedSessionReopenAndInMemoryLeavesNoFiles(t *testing.T) {
	t.Run("session path policy is enforced before network", func(t *testing.T) {
		srv := telegramtest.NewServer(t, telegramtest.Options{})
		srv.SetHistory(fixtureMainHistory())
		outPath := filepath.Join(t.TempDir(), "bundle.zip")
		// The session file lies outside the exporter session root.
		badSession := filepath.Join(t.TempDir(), "exporter.session")
		result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil,
			"export", "--channel", "@synthetic_channel", "--output", outPath, "--session", badSession, "--method", "phone")
		if result.code != 1 {
			t.Fatalf("forbidden-session export exit = %d, want 1; stderr: %s", result.code, result.stderr)
		}
		if !strings.Contains(result.stderr, "private session directory") {
			t.Fatalf("unexpected session path-policy error: %s", result.stderr)
		}
		if srv.Count("contacts.resolveUsername") != 0 || srv.Count("auth.sendCode") != 0 {
			t.Fatal("forbidden session path reached Telegram")
		}
		if _, err := os.Stat(outPath); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("forbidden-session export left an output: %v", err)
		}
		if _, err := os.Stat(badSession); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("forbidden session path was written: %v", err)
		}
		assertNoSecrets(t, result.stdout+result.stderr, commandSecrets()...)
	})

	t.Run("named session created then reopened", func(t *testing.T) {
		srv := telegramtest.NewServer(t, telegramtest.Options{})
		srv.SetHistory(fixtureMainHistory())
		sessionRoot := t.TempDir()
		sessionPath := filepath.Join(sessionRoot, "private", "exporter.session")
		env := baseEnv(map[string]string{exporter.EnvSessionPassphrase: fakeSessionPassphrase})
		outDir := t.TempDir()
		outPath := filepath.Join(outDir, "first.zip")
		firstPrompt := &fakePrompter{interactive: true, answers: []string{telegramtest.DefaultPhone, telegramtest.DefaultCode}}
		first := runExportCommand(t, srv, env, firstPrompt, sessionRoot, nil,
			"export", "--channel", "@synthetic_channel", "--output", outPath, "--session", sessionPath, "--method", "phone")
		if first.code != 0 {
			t.Fatalf("first export exit = %d, want 0; stderr: %s", first.code, first.stderr)
		}
		if firstPrompt.promptCount() != 2 {
			t.Fatalf("first export prompts = %d, want phone and code only", firstPrompt.promptCount())
		}
		if !srv.Authorized() || srv.Count("auth.signIn") != 1 {
			t.Fatalf("named-session export did not log in: authorized=%v signIn=%d", srv.Authorized(), srv.Count("auth.signIn"))
		}
		rawSession, err := os.ReadFile(sessionPath)
		if err != nil {
			t.Fatalf("read named session: %v", err)
		}
		if len(rawSession) == 0 || bytes.Contains(rawSession, []byte(`"AuthKey"`)) || bytes.Contains(rawSession, []byte(fakeSessionPassphrase)) {
			t.Fatal("named session is not encrypted at rest")
		}
		_, manifest := readZipManifest(t, outPath)
		if len(manifest.Posts) != 2 {
			t.Fatalf("first export posts = %d, want 2", len(manifest.Posts))
		}
		assertNoSecrets(t, first.stdout+first.stderr, commandSecrets()...)

		signIns := srv.Count("auth.signIn")
		sendCodes := srv.Count("auth.sendCode")
		qrExports := srv.Count("auth.exportLoginToken")
		secondOut := filepath.Join(outDir, "second.zip")
		secondPrompt := &fakePrompter{interactive: true}
		second := runExportCommand(t, srv, env, secondPrompt, sessionRoot, nil,
			"export", "--channel", "https://t.me/synthetic_channel", "--output", secondOut, "--session", sessionPath, "--method", "phone")
		if second.code != 0 {
			t.Fatalf("reopen export exit = %d, want 0; stderr: %s", second.code, second.stderr)
		}
		if secondPrompt.promptCount() != 0 {
			t.Fatalf("reopen export prompted %d times, want none", secondPrompt.promptCount())
		}
		if srv.Count("auth.signIn") != signIns || srv.Count("auth.sendCode") != sendCodes || srv.Count("auth.exportLoginToken") != qrExports {
			t.Fatalf("reopened session started a new login: signIn %d->%d sendCode %d->%d qr %d->%d",
				signIns, srv.Count("auth.signIn"), sendCodes, srv.Count("auth.sendCode"), qrExports, srv.Count("auth.exportLoginToken"))
		}
		_, secondManifest := readZipManifest(t, secondOut)
		if len(secondManifest.Posts) != 2 || secondManifest.ExportedAt != fixedNow().Unix() {
			t.Fatalf("unexpected reopened-session manifest: %+v", secondManifest)
		}
		assertNoSecrets(t, second.stdout+second.stderr, commandSecrets()...)

		beforeWrong, _ := os.ReadFile(sessionPath)
		signIns = srv.Count("auth.signIn")
		wrongOut := filepath.Join(outDir, "wrong.zip")
		wrong := runExportCommand(t, srv, baseEnv(map[string]string{exporter.EnvSessionPassphrase: fakeWrongPassphrase}), &fakePrompter{interactive: false}, sessionRoot, nil,
			"export", "--channel", "@synthetic_channel", "--output", wrongOut, "--session", sessionPath)
		if wrong.code != 1 {
			t.Fatalf("wrong-passphrase export exit = %d, want 1", wrong.code)
		}
		if !strings.Contains(wrong.stderr, "incorrect") || !strings.Contains(wrong.stderr, "left unchanged") {
			t.Fatalf("wrong-passphrase error is not clear: %s", wrong.stderr)
		}
		if _, err := os.Stat(wrongOut); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("wrong-passphrase export left an output: %v", err)
		}
		if srv.Count("auth.signIn") != signIns {
			t.Fatal("wrong passphrase reached Telegram login")
		}
		afterWrong, _ := os.ReadFile(sessionPath)
		if !bytes.Equal(beforeWrong, afterWrong) {
			t.Fatal("wrong passphrase modified the saved session")
		}
		assertNoSecrets(t, wrong.stdout+wrong.stderr, commandSecrets()...)
	})

	t.Run("in-memory export writes only the output", func(t *testing.T) {
		srv := telegramtest.NewServer(t, telegramtest.Options{})
		srv.SetHistory(fixtureMainHistory())
		workDir := t.TempDir()
		sessionRoot := t.TempDir()
		previousDir, err := os.Getwd()
		if err != nil {
			t.Fatalf("Getwd: %v", err)
		}
		if err := os.Chdir(workDir); err != nil {
			t.Fatalf("Chdir: %v", err)
		}
		t.Cleanup(func() { _ = os.Chdir(previousDir) })
		outPath := filepath.Join(workDir, "memory-only.zip")
		result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), sessionRoot, nil, exportArgs(outPath)...)
		if result.code != 0 {
			t.Fatalf("in-memory export exit = %d, want 0; stderr: %s", result.code, result.stderr)
		}
		if srv.Count("auth.signIn") != 1 || !srv.Authorized() {
			t.Fatalf("in-memory export did not use the in-process login: signIn=%d authorized=%v", srv.Count("auth.signIn"), srv.Authorized())
		}
		assertOnlyFiles(t, workDir, "memory-only.zip")
		assertOnlyFiles(t, sessionRoot)
		_, manifest := readZipManifest(t, outPath)
		if len(manifest.Posts) != 2 {
			t.Fatalf("in-memory export posts = %d, want 2", len(manifest.Posts))
		}
		assertNoSecrets(t, result.stdout+result.stderr, commandSecrets()...)
	})
}
