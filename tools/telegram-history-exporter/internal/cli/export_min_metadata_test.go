package cli

import (
	"bytes"
	"context"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/bundle"
	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/telegramtest"
)

func itoa64(value int64) string {
	return strconv.FormatInt(value, 10)
}

const (
	minMetaUserAdaID int64 = 510000101
	minMetaUserBenID int64 = 510000102
	minMetaUserCyID  int64 = 510000103
	minMetaUserEveID int64 = 510000104

	minMetaChannelID    int64 = 2000000101
	minMetaSupergroupID int64 = 2000000102

	minMetaChannelAccess    int64 = 881101
	minMetaSupergroupAccess int64 = 881102

	minMetaAdaStalePhotoID        int64 = 7501
	minMetaAdaFreshPhotoID        int64 = 7502
	minMetaBenStalePhotoID        int64 = 7511
	minMetaCyPhotoID              int64 = 7521
	minMetaEveStalePhotoID        int64 = 7531
	minMetaSelectedStalePhotoID   int64 = 7541
	minMetaDiscussionStalePhotoID int64 = 7542
	minMetaChannelStalePhotoID    int64 = 7543
	minMetaChannelFreshPhotoID    int64 = 7544
	minMetaSupergroupStalePhotoID int64 = 7545
)

var (
	minMetaAdaStaleBytes        = telegramtest.SyntheticAvatar("image/jpeg", "min-metadata-stale-ada")
	minMetaAdaFreshBytes        = telegramtest.SyntheticAvatar("image/jpeg", "min-metadata-fresh-ada")
	minMetaBenStaleBytes        = telegramtest.SyntheticAvatar("image/png", "min-metadata-stale-ben")
	minMetaCyBytes              = telegramtest.SyntheticAvatar("image/png", "min-metadata-apply-min-photo")
	minMetaEveStaleBytes        = telegramtest.SyntheticAvatar("image/gif", "min-metadata-stale-eve")
	minMetaSelectedStaleBytes   = telegramtest.SyntheticAvatar("image/jpeg", "min-metadata-stale-selected-channel")
	minMetaDiscussionStaleBytes = telegramtest.SyntheticAvatar("image/png", "min-metadata-stale-discussion")
	minMetaChannelStaleBytes    = telegramtest.SyntheticAvatar("image/webp", "min-metadata-stale-channel")
	minMetaChannelFreshBytes    = telegramtest.SyntheticAvatar("image/webp", "min-metadata-fresh-channel")
	minMetaSupergroupStaleBytes = telegramtest.SyntheticAvatar("image/gif", "min-metadata-stale-supergroup")
)

func metadataUserRow(id, accessHash int64, first, last, username string, photo tg.UserProfilePhotoClass, min, applyMinPhoto bool) *tg.User {
	user := &tg.User{
		ID:            id,
		AccessHash:    accessHash,
		FirstName:     first,
		LastName:      last,
		Username:      username,
		Photo:         photo,
		Min:           min,
		ApplyMinPhoto: applyMinPhoto,
	}
	user.SetFlags()
	return user
}

func metadataChannelRow(id, accessHash int64, title, username string, broadcast, megagroup, min bool, photo tg.ChatPhotoClass) *tg.Channel {
	channel := &tg.Channel{
		ID:         id,
		AccessHash: accessHash,
		Title:      title,
		Username:   username,
		Broadcast:  broadcast,
		Megagroup:  megagroup,
		Min:        min,
		Date:       1700000000,
		Photo:      photo,
	}
	channel.SetFlags()
	return channel
}

func metadataUserPeerFile(photoID, userID int64) telegramtest.AvatarFileKey {
	return telegramtest.AvatarFileKey{
		Kind:     telegramtest.AvatarLocationPeer,
		PhotoID:  photoID,
		PeerKind: "user",
		PeerID:   userID,
		Big:      true,
	}
}

func metadataChannelPeerFile(photoID, channelID int64) telegramtest.AvatarFileKey {
	return telegramtest.AvatarFileKey{
		Kind:     telegramtest.AvatarLocationPeer,
		PhotoID:  photoID,
		PeerKind: "channel",
		PeerID:   channelID,
		Big:      true,
	}
}

func metadataPhotoSizeFile(photoID int64, thumbSize string) telegramtest.AvatarFileKey {
	return telegramtest.AvatarFileKey{
		Kind:      telegramtest.AvatarLocationPhoto,
		PhotoID:   photoID,
		ThumbSize: thumbSize,
	}
}

func minMetadataBase() (telegramtest.HistoryConfig, *tg.Message, *tg.Message) {
	channel := fixtureBroadcast(testChannelID, "Synthetic Channel", "synthetic_channel", testChannelAccess)
	discussion := fixtureSupergroup(testDiscussionID, "Synthetic Discussion", "synthetic_discussion", testDiscussionAccess)
	post := fixturePost(401, 1797900000, "Min metadata post")
	root := fixtureRoot(post, 70, testChannelID, testDiscussionID, post.Message)
	cfg := telegramtest.HistoryConfig{
		ResolvedPeer:       &tg.PeerChannel{ChannelID: testChannelID},
		ResolvedChats:      []tg.ChatClass{channel},
		FullChannel:        fixtureFullChannel(testChannelID, testDiscussionID),
		FullChats:          []tg.ChatClass{channel, discussion},
		ChannelMessages:    []tg.MessageClass{post},
		DiscussionStart:    map[int][]tg.MessageClass{401: {root}},
		Threads:            map[int][]tg.MessageClass{70: {}},
		FreshUserErrors:    map[int64]*tgerr.Error{},
		FreshChannelErrors: map[int64]*tgerr.Error{},
		UserPhotos:         map[int64][]tg.PhotoClass{},
		UserPhotosResult:   map[int64]tg.PhotosPhotosClass{},
		UserPhotoErrors:    map[int64]*tgerr.Error{},
		PhotoFiles:         map[telegramtest.AvatarFileKey]telegramtest.AvatarMedia{},
	}
	return cfg, post, root
}

// minMetadataHistoryFixture returns history and replies metadata where every
// user/channel sender is present only as a minimal row. The refresh handlers
// return authoritative non-minimal rows with current or empty portraits.
func minMetadataHistoryFixture() telegramtest.HistoryConfig {
	cfg, _, _ := minMetadataBase()

	adaMin := metadataUserRow(minMetaUserAdaID, minMetaUserAdaID*7+3, "Ada", "Synthetic", "ada_synthetic",
		telegramtest.SyntheticUserPhoto(minMetaAdaStalePhotoID), true, false)
	benMin := metadataUserRow(minMetaUserBenID, minMetaUserBenID*7+3, "Ben", "Synthetic", "ben_synthetic",
		telegramtest.SyntheticUserPhoto(minMetaBenStalePhotoID), true, false)
	cyMin := metadataUserRow(minMetaUserCyID, minMetaUserCyID*7+3, "Cy", "Synthetic", "",
		telegramtest.SyntheticUserPhoto(minMetaCyPhotoID), true, true)
	eveMin := metadataUserRow(minMetaUserEveID, 0, "Eve", "Synthetic", "eve_synthetic",
		telegramtest.SyntheticUserPhoto(minMetaEveStalePhotoID), true, false)

	adaFresh := metadataUserRow(minMetaUserAdaID, minMetaUserAdaID*7+3, "Ada", "Refreshed", "ada_refreshed",
		telegramtest.SyntheticUserPhoto(minMetaAdaFreshPhotoID), false, false)
	benFresh := metadataUserRow(minMetaUserBenID, minMetaUserBenID*7+3, "Ben", "Refreshed", "ben_refreshed",
		&tg.UserProfilePhotoEmpty{}, false, false)

	staleSelected := metadataChannelRow(testChannelID, testChannelAccess, "Synthetic Channel", "synthetic_channel",
		true, false, true, telegramtest.SyntheticChatPhoto(minMetaSelectedStalePhotoID, false))
	staleDiscussion := metadataChannelRow(testDiscussionID, testDiscussionAccess, "Synthetic Discussion", "synthetic_discussion",
		false, true, true, telegramtest.SyntheticChatPhoto(minMetaDiscussionStalePhotoID, false))
	minChannel := metadataChannelRow(minMetaChannelID, minMetaChannelAccess, "Min Channel", "min_channel",
		true, false, true, telegramtest.SyntheticChatPhoto(minMetaChannelStalePhotoID, false))
	freshChannel := metadataChannelRow(minMetaChannelID, minMetaChannelAccess, "Min Channel Refreshed", "min_channel_refreshed",
		true, false, false, telegramtest.SyntheticChatPhoto(minMetaChannelFreshPhotoID, false))
	minSupergroup := metadataChannelRow(minMetaSupergroupID, minMetaSupergroupAccess, "Min Supergroup", "min_supergroup",
		false, true, true, telegramtest.SyntheticChatPhoto(minMetaSupergroupStalePhotoID, false))
	freshSupergroup := metadataChannelRow(minMetaSupergroupID, minMetaSupergroupAccess, "Min Supergroup Refreshed", "min_supergroup_refreshed",
		false, true, false, &tg.ChatPhotoEmpty{})

	cfg.Users = []tg.UserClass{adaMin, benMin, cyMin, eveMin}
	cfg.Chats = []tg.ChatClass{staleSelected, staleDiscussion, minChannel, minSupergroup}
	cfg.FreshUsers = []tg.UserClass{adaFresh, benFresh}
	cfg.FreshChannels = []tg.ChatClass{freshChannel, freshSupergroup}

	adaPhoto := telegramtest.SyntheticPhoto(minMetaAdaFreshPhotoID,
		telegramtest.SyntheticPhotoSize("a", 160, 160, len(minMetaAdaFreshBytes)))
	cfg.UserPhotos[minMetaUserAdaID] = []tg.PhotoClass{adaPhoto}
	cfg.PhotoFiles[metadataPhotoSizeFile(minMetaAdaFreshPhotoID, "a")] = telegramtest.AvatarMedia{Bytes: minMetaAdaFreshBytes}
	cfg.PhotoFiles[metadataUserPeerFile(minMetaAdaStalePhotoID, minMetaUserAdaID)] = telegramtest.AvatarMedia{Bytes: minMetaAdaStaleBytes}
	cfg.PhotoFiles[metadataUserPeerFile(minMetaBenStalePhotoID, minMetaUserBenID)] = telegramtest.AvatarMedia{Bytes: minMetaBenStaleBytes}

	cyPhoto := telegramtest.SyntheticPhoto(minMetaCyPhotoID,
		telegramtest.SyntheticPhotoSize("a", 160, 160, len(minMetaCyBytes)))
	cfg.UserPhotos[minMetaUserCyID] = []tg.PhotoClass{cyPhoto}
	cfg.PhotoFiles[metadataPhotoSizeFile(minMetaCyPhotoID, "a")] = telegramtest.AvatarMedia{Bytes: minMetaCyBytes}
	cfg.PhotoFiles[metadataUserPeerFile(minMetaEveStalePhotoID, minMetaUserEveID)] = telegramtest.AvatarMedia{Bytes: minMetaEveStaleBytes}

	cfg.PhotoFiles[metadataChannelPeerFile(minMetaSelectedStalePhotoID, testChannelID)] = telegramtest.AvatarMedia{Bytes: minMetaSelectedStaleBytes}
	cfg.PhotoFiles[metadataChannelPeerFile(minMetaDiscussionStalePhotoID, testDiscussionID)] = telegramtest.AvatarMedia{Bytes: minMetaDiscussionStaleBytes}
	cfg.PhotoFiles[metadataChannelPeerFile(minMetaChannelStalePhotoID, minMetaChannelID)] = telegramtest.AvatarMedia{Bytes: minMetaChannelStaleBytes}
	cfg.PhotoFiles[metadataChannelPeerFile(minMetaChannelFreshPhotoID, minMetaChannelID)] = telegramtest.AvatarMedia{Bytes: minMetaChannelFreshBytes}
	cfg.PhotoFiles[metadataChannelPeerFile(minMetaSupergroupStalePhotoID, minMetaSupergroupID)] = telegramtest.AvatarMedia{Bytes: minMetaSupergroupStaleBytes}

	cfg.Threads[70] = []tg.MessageClass{
		fixtureComment(71, 1797900100, &tg.PeerUser{UserID: minMetaUserAdaID}, 70, 0, "Ada min metadata comment"),
		fixtureComment(72, 1797900200, &tg.PeerUser{UserID: minMetaUserBenID}, 70, 0, "Ben min metadata comment"),
		fixtureComment(73, 1797900300, &tg.PeerUser{UserID: minMetaUserCyID}, 70, 0, "Cy min metadata comment"),
		fixtureComment(74, 1797900400, &tg.PeerChannel{ChannelID: minMetaChannelID}, 70, 0, "Min channel comment"),
		fixtureComment(75, 1797900500, &tg.PeerChannel{ChannelID: minMetaSupergroupID}, 70, 0, "Min supergroup comment"),
		fixtureComment(76, 1797900600, &tg.PeerChannel{ChannelID: testDiscussionID}, 70, 0, "Discussion sender comment"),
		fixtureComment(77, 1797900700, &tg.PeerUser{UserID: minMetaUserEveID}, 70, 0, "Eve min metadata comment"),
	}
	return cfg
}

// minRefreshFailureHistoryFixture has one minimal user and one minimal channel
// whose refresh RPCs fail while their text facts remain available.
func minRefreshFailureHistoryFixture() telegramtest.HistoryConfig {
	cfg, _, _ := minMetadataBase()
	adaMin := metadataUserRow(minMetaUserAdaID, minMetaUserAdaID*7+3, "Ada", "Synthetic", "ada_synthetic",
		telegramtest.SyntheticUserPhoto(minMetaAdaStalePhotoID), true, false)
	minChannel := metadataChannelRow(minMetaChannelID, minMetaChannelAccess, "Min Channel", "min_channel",
		true, false, true, telegramtest.SyntheticChatPhoto(minMetaChannelStalePhotoID, false))
	cfg.Users = []tg.UserClass{adaMin}
	cfg.Chats = []tg.ChatClass{minChannel}
	cfg.FreshUserErrors[minMetaUserAdaID] = tgerr.New(500, "INTERNAL")
	cfg.FreshChannelErrors[minMetaChannelID] = tgerr.New(500, "INTERNAL")
	cfg.PhotoFiles[metadataUserPeerFile(minMetaAdaStalePhotoID, minMetaUserAdaID)] = telegramtest.AvatarMedia{Bytes: minMetaAdaStaleBytes}
	cfg.PhotoFiles[metadataChannelPeerFile(minMetaChannelStalePhotoID, minMetaChannelID)] = telegramtest.AvatarMedia{Bytes: minMetaChannelStaleBytes}
	cfg.Threads[70] = []tg.MessageClass{
		fixtureComment(71, 1797900100, &tg.PeerUser{UserID: minMetaUserAdaID}, 70, 0, "Ada min metadata comment"),
		fixtureComment(72, 1797900200, &tg.PeerChannel{ChannelID: minMetaChannelID}, 70, 0, "Min channel comment"),
	}
	return cfg
}

func TestExportRefreshesMinimalSenderMetadataForAuthorsAndAvatars(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(minMetadataHistoryFixture())
	outPath := filepath.Join(t.TempDir(), "min-metadata.zip")
	result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath)...)
	if result.code != 0 {
		t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if result.stderr != "" {
		t.Fatalf("successful export wrote stderr: %s", result.stderr)
	}
	wantSummary := "Exported 1 posts, 1 threads, 8 messages to " + outPath + ".\n" +
		"Channel: Synthetic Channel (@synthetic_channel)\n" +
		"Coverage: complete; posts 401..401; times 1797900000..1797900000.\n" +
		"Avatars: 3 available, 4 none, 1 unavailable.\n"
	if result.stdout != wantSummary {
		t.Fatalf("unexpected summary:\n--- got ---\n%s--- want ---\n%s", result.stdout, wantSummary)
	}

	entries, manifest := readZipContents(t, outPath)
	if len(manifest.Authors) != 8 {
		t.Fatalf("authors = %d, want 8: %+v", len(manifest.Authors), manifest.Authors)
	}
	expectedStates := map[string]string{
		"channel:broadcast:" + itoa64(testChannelID):       bundle.AvatarStateNone,
		"channel:megagroup:" + itoa64(testDiscussionID):    bundle.AvatarStateNone,
		"user:" + itoa64(minMetaUserAdaID):                 bundle.AvatarStateAvailable,
		"user:" + itoa64(minMetaUserBenID):                 bundle.AvatarStateNone,
		"user:" + itoa64(minMetaUserCyID):                  bundle.AvatarStateAvailable,
		"user:" + itoa64(minMetaUserEveID):                 bundle.AvatarStateUnavailable,
		"channel:broadcast:" + itoa64(minMetaChannelID):    bundle.AvatarStateAvailable,
		"channel:megagroup:" + itoa64(minMetaSupergroupID): bundle.AvatarStateNone,
	}
	for ref, state := range expectedStates {
		author, ok := manifest.Authors[ref]
		if !ok {
			t.Fatalf("author %s is missing: %+v", ref, manifest.Authors)
		}
		if author.Avatar.State != state {
			t.Fatalf("author %s avatar state = %q, want %q (%+v)", ref, author.Avatar.State, state, author.Avatar)
		}
	}

	// Refreshed non-minimal rows supply the author facts used by the manifest.
	ada := manifest.Authors["user:"+itoa64(minMetaUserAdaID)]
	if ada.Title != "Ada Refreshed" || ada.Username != "ada_refreshed" {
		t.Fatalf("Ada author profile = %+v, want refreshed facts", ada)
	}
	ben := manifest.Authors["user:"+itoa64(minMetaUserBenID)]
	if ben.Title != "Ben Refreshed" || ben.Username != "ben_refreshed" {
		t.Fatalf("Ben author profile = %+v, want refreshed facts", ben)
	}
	minChannelAuthor := manifest.Authors["channel:broadcast:"+itoa64(minMetaChannelID)]
	if minChannelAuthor.Title != "Min Channel Refreshed" || minChannelAuthor.Username != "min_channel_refreshed" {
		t.Fatalf("minimal channel author = %+v, want refreshed facts", minChannelAuthor)
	}
	minSupergroupAuthor := manifest.Authors["channel:megagroup:"+itoa64(minMetaSupergroupID)]
	if minSupergroupAuthor.Title != "Min Supergroup Refreshed" || minSupergroupAuthor.Username != "min_supergroup_refreshed" {
		t.Fatalf("minimal supergroup author = %+v, want refreshed facts", minSupergroupAuthor)
	}
	eve := manifest.Authors["user:"+itoa64(minMetaUserEveID)]
	if eve.Title != "Eve Synthetic" || eve.Username != "eve_synthetic" {
		t.Fatalf("Eve without a usable access hash lost text facts: %+v", eve)
	}

	assertAvailableAvatar(t, entries, ada, "image/jpeg", minMetaAdaFreshBytes)
	assertAvailableAvatar(t, entries, manifest.Authors["user:"+itoa64(minMetaUserCyID)], "image/png", minMetaCyBytes)
	assertAvailableAvatar(t, entries, minChannelAuthor, "image/webp", minMetaChannelFreshBytes)
	if len(entries) != 4 {
		t.Fatalf("archive entries = %d, want manifest plus 3 distinct current avatars: %v", len(entries), entries)
	}

	stalePhotoIDs := map[int64]bool{
		minMetaAdaStalePhotoID: true, minMetaBenStalePhotoID: true, minMetaEveStalePhotoID: true,
		minMetaSelectedStalePhotoID: true, minMetaDiscussionStalePhotoID: true,
		minMetaChannelStalePhotoID: true, minMetaSupergroupStalePhotoID: true,
	}
	refreshedUsers := map[int64]bool{}
	refreshedChannels := map[int64]bool{}
	for _, record := range srv.Requests() {
		switch record.Method {
		case "upload.getFile":
			if stalePhotoIDs[record.PhotoID] {
				t.Fatalf("stale minimal-metadata portrait %d was downloaded: %+v", record.PhotoID, record)
			}
		case "users.getUsers":
			refreshedUsers[record.UserID] = true
		case "channels.getChannels":
			refreshedChannels[record.ChannelID] = true
		}
	}
	for _, id := range []int64{minMetaUserAdaID, minMetaUserBenID, minMetaUserCyID} {
		if !refreshedUsers[id] {
			t.Fatalf("users.getUsers did not request minimal user %d; calls: %v", id, srv.Calls())
		}
	}
	if refreshedUsers[minMetaUserEveID] {
		t.Fatalf("users.getUsers requested user %d without a usable access hash", minMetaUserEveID)
	}
	if len(refreshedChannels) != 2 || !refreshedChannels[minMetaChannelID] || !refreshedChannels[minMetaSupergroupID] {
		t.Fatalf("channels.getChannels refresh ids = %v, want the two minimal channel senders", refreshedChannels)
	}
}

func TestExportMinimalMetadataRefreshFailureKeepsTextProfiles(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(minRefreshFailureHistoryFixture())
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "min-refresh-failure.zip")
	result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath)...)
	if result.code != 0 {
		t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if result.stderr != "" {
		t.Fatalf("successful export wrote stderr: %s", result.stderr)
	}
	wantSummary := "Exported 1 posts, 1 threads, 3 messages to " + outPath + ".\n" +
		"Channel: Synthetic Channel (@synthetic_channel)\n" +
		"Coverage: complete; posts 401..401; times 1797900000..1797900000.\n" +
		"Avatars: 0 available, 1 none, 2 unavailable.\n"
	if result.stdout != wantSummary {
		t.Fatalf("unexpected summary:\n--- got ---\n%s--- want ---\n%s", result.stdout, wantSummary)
	}
	entries, manifest := readZipContents(t, outPath)
	if len(entries) != 1 {
		t.Fatalf("failed refreshes wrote avatar entries: %v", entries)
	}
	if len(manifest.Authors) != 3 {
		t.Fatalf("authors = %d, want 3: %+v", len(manifest.Authors), manifest.Authors)
	}
	ada := manifest.Authors["user:"+itoa64(minMetaUserAdaID)]
	if ada.Title != "Ada Synthetic" || ada.Username != "ada_synthetic" {
		t.Fatalf("Ada lost text facts after refresh failure: %+v", ada)
	}
	if ada.Avatar != (bundle.Avatar{State: bundle.AvatarStateUnavailable}) {
		t.Fatalf("Ada avatar after refresh failure = %+v, want unavailable", ada.Avatar)
	}
	channel := manifest.Authors["channel:broadcast:"+itoa64(minMetaChannelID)]
	if channel.Title != "Min Channel" || channel.Username != "min_channel" {
		t.Fatalf("minimal channel lost text facts after refresh failure: %+v", channel)
	}
	if channel.Avatar != (bundle.Avatar{State: bundle.AvatarStateUnavailable}) {
		t.Fatalf("minimal channel avatar after refresh failure = %+v, want unavailable", channel.Avatar)
	}
	if got := manifest.Authors["channel:broadcast:"+itoa64(testChannelID)].Avatar; got != (bundle.Avatar{State: bundle.AvatarStateNone}) {
		t.Fatalf("selected channel without a photo = %+v, want none", got)
	}
	for _, record := range srv.Requests() {
		if record.Method == "upload.getFile" {
			t.Fatalf("refresh failure still downloaded a stale portrait: %+v", record)
		}
	}
	refreshAttempted := map[string]bool{}
	for _, record := range srv.Requests() {
		if record.Method == "users.getUsers" && record.UserID == minMetaUserAdaID {
			refreshAttempted["users"] = true
		}
		if record.Method == "channels.getChannels" && record.ChannelID == minMetaChannelID {
			refreshAttempted["channels"] = true
		}
	}
	if !refreshAttempted["users"] || !refreshAttempted["channels"] {
		t.Fatalf("refresh RPCs were not attempted before marking avatars unavailable: %v, requests: %+v", refreshAttempted, srv.Requests())
	}
}

func TestExportMinimalMetadataRefreshHonorsCancellation(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(minMetadataHistoryFixture())
	var sawReplies atomic.Bool
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	srv.SetOnRequest(func(method string) {
		if method == "messages.getReplies" {
			sawReplies.Store(true)
		}
		if method == "users.getUsers" && sawReplies.Load() {
			cancel()
		}
	})
	var stdout, stderr bytes.Buffer
	app := NewApp(&stdout, &stderr, func(name string) string { return baseEnv(nil)[name] }, exportPrompt(), srv.TelegramOptions())
	app.SessionRoot = t.TempDir()
	app.Now = fixedNow
	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "cancelled-refresh.zip")
	started := time.Now()
	code := app.Run(ctx, exportArgs(outPath, "--force"))
	if code != 1 {
		t.Fatalf("cancelled refresh export exit = %d, want 1; stderr: %s", code, stderr.String())
	}
	if elapsed := time.Since(started); elapsed > 10*time.Second {
		t.Fatalf("cancelled refresh export took %v, want prompt failure", elapsed)
	}
	if !strings.Contains(stderr.String(), "context canceled") {
		t.Fatalf("cancelled refresh error is not clear: %s", stderr.String())
	}
	if stdout.Len() != 0 {
		t.Fatalf("cancelled refresh export wrote stdout: %s", stdout.String())
	}
	assertOnlyFiles(t, outDir)
}
