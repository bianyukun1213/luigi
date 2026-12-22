package cli

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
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

var (
	avatarFixtureChannelJPEG      = telegramtest.SyntheticAvatar("image/jpeg", "synthetic-channel-still")
	avatarFixtureDiscussionPNG    = telegramtest.SyntheticAvatar("image/png", "synthetic-discussion-still")
	avatarFixtureBasicWebP        = telegramtest.SyntheticAvatar("image/webp", "synthetic-basic-still")
	avatarFixtureSharedPNG        = telegramtest.SyntheticAvatar("image/png", "synthetic-shared-portrait")
	avatarFixtureBotGIF           = telegramtest.SyntheticAvatar("image/gif", "synthetic-bot-portrait")
	avatarFixtureInvalidMP4       = []byte("\x00\x00\x00\x18ftypmp42-synthetic-video")
	avatarFixtureSmallUserJPEG    = telegramtest.SyntheticAvatar("image/jpeg", "synthetic-small-user")
	avatarFixtureMediumUserJPEG   = telegramtest.SyntheticAvatar("image/jpeg", "synthetic-medium-user")
	avatarFixtureFallbackUserJPEG = telegramtest.SyntheticAvatar("image/jpeg", "synthetic-peer-fallback")
)

const (
	avatarChannelPhotoID    int64 = 7001
	avatarDiscussionPhotoID int64 = 7002
	avatarBasicPhotoID      int64 = 7003
	avatarAdaPhotoID        int64 = 7101
	avatarBenPhotoID        int64 = 7102
	avatarDanaPhotoID       int64 = 7104
	avatarBotPhotoID        int64 = 7105
	avatarGhostUserID       int64 = 510000099
	avatarGhostPhotoID      int64 = 7199
)

func lookupFixtureUser(users []tg.UserClass, id int64) *tg.User {
	for _, raw := range users {
		if user, ok := raw.(*tg.User); ok && user != nil && user.ID == id {
			return user
		}
	}
	return nil
}

func lookupFixtureChannel(chats []tg.ChatClass, id int64) *tg.Channel {
	for _, raw := range chats {
		if channel, ok := raw.(*tg.Channel); ok && channel != nil && channel.ID == id {
			return channel
		}
	}
	return nil
}

func lookupFixtureChat(chats []tg.ChatClass, id int64) *tg.Chat {
	for _, raw := range chats {
		if chat, ok := raw.(*tg.Chat); ok && chat != nil && chat.ID == id {
			return chat
		}
	}
	return nil
}

func findFixtureUser(t *testing.T, users []tg.UserClass, id int64) *tg.User {
	t.Helper()
	user := lookupFixtureUser(users, id)
	if user == nil {
		t.Fatalf("fixture user %d not found", id)
	}
	return user
}

func findFixtureChannel(t *testing.T, chats []tg.ChatClass, id int64) *tg.Channel {
	t.Helper()
	channel := lookupFixtureChannel(chats, id)
	if channel == nil {
		t.Fatalf("fixture channel %d not found", id)
	}
	return channel
}

func findFixtureChat(t *testing.T, chats []tg.ChatClass, id int64) *tg.Chat {
	t.Helper()
	chat := lookupFixtureChat(chats, id)
	if chat == nil {
		t.Fatalf("fixture basic chat %d not found", id)
	}
	return chat
}

func mustFixtureChat(chats []tg.ChatClass, id int64) *tg.Chat {
	chat := lookupFixtureChat(chats, id)
	if chat == nil {
		panic("fixture basic chat not found")
	}
	return chat
}

func mustFixtureChannel(chats []tg.ChatClass, id int64) *tg.Channel {
	channel := lookupFixtureChannel(chats, id)
	if channel == nil {
		panic("fixture channel not found")
	}
	return channel
}

func mustFixtureUser(users []tg.UserClass, id int64) *tg.User {
	user := lookupFixtureUser(users, id)
	if user == nil {
		panic("fixture user not found")
	}
	return user
}

// fixtureAvatarHistory extends the main synthetic history with static,
// animated, absent, failed, duplicate, oversized, invalid and unreferenced
// portrait fixtures.
func fixtureAvatarHistory() telegramtest.HistoryConfig {
	cfg := fixtureMainHistory()
	cfg.UserPhotos = map[int64][]tg.PhotoClass{}
	cfg.UserPhotosResult = map[int64]tg.PhotosPhotosClass{}
	cfg.UserPhotoErrors = map[int64]*tgerr.Error{}
	cfg.PhotoFiles = map[telegramtest.AvatarFileKey]telegramtest.AvatarMedia{}

	channel := mustFixtureChannel(cfg.Chats, testChannelID)
	channel.Photo = telegramtest.SyntheticChatPhoto(avatarChannelPhotoID, true)
	discussion := mustFixtureChannel(cfg.Chats, testDiscussionID)
	discussion.Photo = telegramtest.SyntheticChatPhoto(avatarDiscussionPhotoID, false)
	basic := mustFixtureChat(cfg.Chats, testBasicGroupID)
	basic.Photo = telegramtest.SyntheticChatPhoto(avatarBasicPhotoID, false)

	// Animated channel: Big=true returns an invalid MP4-looking body and
	// Big=false is the usable JPEG still.
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: avatarChannelPhotoID, PeerKind: "channel", PeerID: testChannelID, Big: true}] = telegramtest.AvatarMedia{Bytes: avatarFixtureInvalidMP4}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: avatarChannelPhotoID, PeerKind: "channel", PeerID: testChannelID, Big: false}] = telegramtest.AvatarMedia{Bytes: avatarFixtureChannelJPEG}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: avatarDiscussionPhotoID, PeerKind: "channel", PeerID: testDiscussionID, Big: true}] = telegramtest.AvatarMedia{Bytes: avatarFixtureDiscussionPNG}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: avatarBasicPhotoID, PeerKind: "chat", PeerID: testBasicGroupID, Big: true}] = telegramtest.AvatarMedia{Bytes: avatarFixtureBasicWebP}

	ada := mustFixtureUser(cfg.Users, 510000001)
	ada.Photo = telegramtest.SyntheticAnimatedUserPhoto(avatarAdaPhotoID)
	adaPhoto := telegramtest.SyntheticPhoto(avatarAdaPhotoID,
		telegramtest.SyntheticPhotoSize("a", 160, 160, len(avatarFixtureSmallUserJPEG)),
		telegramtest.SyntheticPhotoSize("b", 320, 320, len(avatarFixtureMediumUserJPEG)),
		telegramtest.SyntheticPhotoSize("c", 640, 640, len(avatarFixtureSharedPNG)),
	)
	adaPhoto.VideoSizes = []tg.VideoSizeClass{&tg.VideoSize{Type: "m", W: 640, H: 640, Size: 9999, VideoStartTs: 0}}
	adaPhoto.SetFlags()
	cfg.UserPhotos[ada.ID] = []tg.PhotoClass{adaPhoto}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPhoto, PhotoID: avatarAdaPhotoID, ThumbSize: "c"}] = telegramtest.AvatarMedia{Bytes: avatarFixtureSharedPNG}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPhoto, PhotoID: avatarAdaPhotoID, ThumbSize: "b"}] = telegramtest.AvatarMedia{Bytes: avatarFixtureMediumUserJPEG}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPhoto, PhotoID: avatarAdaPhotoID, ThumbSize: "a"}] = telegramtest.AvatarMedia{Bytes: avatarFixtureSmallUserJPEG}

	ben := mustFixtureUser(cfg.Users, 510000002)
	ben.Photo = telegramtest.SyntheticUserPhoto(avatarBenPhotoID)
	benPhoto := telegramtest.SyntheticPhoto(avatarBenPhotoID,
		telegramtest.SyntheticPhotoSize("s", 320, 320, len(avatarFixtureSharedPNG)),
	)
	cfg.UserPhotosResult[ben.ID] = &tg.PhotosPhotosSlice{
		Count:  1,
		Photos: []tg.PhotoClass{benPhoto},
		Users:  []tg.UserClass{},
	}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPhoto, PhotoID: avatarBenPhotoID, ThumbSize: "s"}] = telegramtest.AvatarMedia{Bytes: avatarFixtureSharedPNG}

	// Cy has an empty profile-photo constructor: state none with no RPCs.
	cy := mustFixtureUser(cfg.Users, 510000003)
	cy.Photo = &tg.UserProfilePhotoEmpty{}

	// Dana has a portrait whose listing and fallback downloads all fail.
	dana := mustFixtureUser(cfg.Users, 510000004)
	dana.Photo = telegramtest.SyntheticUserPhoto(avatarDanaPhotoID)
	cfg.UserPhotoErrors[dana.ID] = tgerr.New(400, "PHOTO_INVALID")
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: avatarDanaPhotoID, PeerKind: "user", PeerID: dana.ID, Big: true}] = telegramtest.AvatarMedia{Err: tgerr.New(500, "INTERNAL")}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: avatarDanaPhotoID, PeerKind: "user", PeerID: dana.ID, Big: false}] = telegramtest.AvatarMedia{Err: tgerr.New(500, "INTERNAL")}

	// Bot: largest candidate has invalid bytes, the next declared size is
	// above 1 MiB and must be skipped without download, and the small GIF is
	// the first usable static fallback.
	bot := mustFixtureUser(cfg.Users, 510000005)
	bot.Photo = telegramtest.SyntheticUserPhoto(avatarBotPhotoID)
	botPhoto := telegramtest.SyntheticPhoto(avatarBotPhotoID,
		telegramtest.SyntheticPhotoSize("a", 160, 160, len(avatarFixtureBotGIF)),
		telegramtest.SyntheticPhotoSize("b", 640, 640, int(bundle.MaxAvatarBytes+1)),
		telegramtest.SyntheticPhotoSize("c", 800, 800, len(avatarFixtureInvalidMP4)),
	)
	cfg.UserPhotos[bot.ID] = []tg.PhotoClass{botPhoto}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPhoto, PhotoID: avatarBotPhotoID, ThumbSize: "c"}] = telegramtest.AvatarMedia{Bytes: avatarFixtureInvalidMP4}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPhoto, PhotoID: avatarBotPhotoID, ThumbSize: "a"}] = telegramtest.AvatarMedia{Bytes: avatarFixtureBotGIF}

	// Ghost is not referenced by any exported thread and must never be fetched.
	ghost := fixtureUser(avatarGhostUserID, "Ghost", "Synthetic", "ghost_synthetic", false)
	ghost.Photo = telegramtest.SyntheticUserPhoto(avatarGhostPhotoID)
	cfg.Users = append(cfg.Users, ghost)
	cfg.ResolvedUsers = append(cfg.ResolvedUsers, ghost)
	ghostPhoto := telegramtest.SyntheticPhoto(avatarGhostPhotoID,
		telegramtest.SyntheticPhotoSize("a", 160, 160, len(avatarFixtureSmallUserJPEG)),
	)
	cfg.UserPhotos[ghost.ID] = []tg.PhotoClass{ghostPhoto}
	return cfg
}

func readZipContents(t *testing.T, path string) (map[string][]byte, *bundle.Manifest) {
	t.Helper()
	verified, err := bundle.VerifyArchive(path, bundle.Limits{})
	if err != nil {
		t.Fatalf("VerifyArchive(%s): %v", path, err)
	}
	reader, err := zip.OpenReader(path)
	if err != nil {
		t.Fatalf("open archive: %v", err)
	}
	defer func() { _ = reader.Close() }()
	entries := make(map[string][]byte, len(reader.File))
	names := make([]string, 0, len(reader.File))
	for _, entry := range reader.File {
		if entry.FileInfo().IsDir() {
			t.Fatalf("archive contains directory entry %q", entry.Name)
		}
		if entry.Method != zip.Store {
			t.Fatalf("entry %s method = %d, want stored", entry.Name, entry.Method)
		}
		if !entry.Modified.Equal(time.Date(1980, 1, 1, 0, 0, 0, 0, time.UTC)) {
			t.Fatalf("entry %s timestamp = %v, want fixed 1980-01-01", entry.Name, entry.Modified)
		}
		stream, err := entry.Open()
		if err != nil {
			t.Fatalf("open entry %s: %v", entry.Name, err)
		}
		data, err := io.ReadAll(stream)
		if err != nil {
			t.Fatalf("read entry %s: %v", entry.Name, err)
		}
		if err := stream.Close(); err != nil {
			t.Fatalf("close entry %s: %v", entry.Name, err)
		}
		entries[entry.Name] = data
		names = append(names, entry.Name)
	}
	for i := 1; i < len(names); i++ {
		if names[i] < names[i-1] {
			t.Fatalf("archive entry names are not sorted: %v", names)
		}
	}
	raw, ok := entries["manifest.json"]
	if !ok {
		t.Fatal("archive lacks manifest.json")
	}
	manifest, err := bundle.DecodeManifest(raw)
	if err != nil {
		t.Fatalf("decode manifest: %v", err)
	}
	if err := bundle.Validate(manifest); err != nil {
		t.Fatalf("manifest invalid: %v", err)
	}
	if verified.ExportedAt != manifest.ExportedAt || verified.Channel.Peer != manifest.Channel.Peer {
		t.Fatal("verified manifest differs from the archive manifest")
	}
	return entries, manifest
}

func assertAvailableAvatar(t *testing.T, entries map[string][]byte, author bundle.Author, mediaType string, want []byte) {
	t.Helper()
	digest := sha256.Sum256(want)
	hash := hex.EncodeToString(digest[:])
	extension := map[string]string{"image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif"}[mediaType]
	path := "avatars/" + hash + "." + extension
	expected := bundle.Avatar{
		State:     bundle.AvatarStateAvailable,
		MediaType: mediaType,
		SHA256:    hash,
		Size:      int64(len(want)),
		Path:      path,
	}
	if author.Avatar != expected {
		t.Fatalf("avatar = %+v, want %+v", author.Avatar, expected)
	}
	stored, ok := entries[path]
	if !ok {
		t.Fatalf("archive lacks referenced avatar %s", path)
	}
	if !bytes.Equal(stored, want) {
		t.Fatalf("archive avatar %s bytes differ from the fixture bytes", path)
	}
}

func TestExportContentAddressedAvatarsWithStaticAnimatedDedupAndFallback(t *testing.T) {
	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(fixtureAvatarHistory())

	cfgTotalBytes := int64(len(avatarFixtureChannelJPEG) + len(avatarFixtureDiscussionPNG) +
		len(avatarFixtureBasicWebP) + len(avatarFixtureSharedPNG) + len(avatarFixtureBotGIF))
	if cfgTotalBytes <= 0 {
		t.Fatal("invalid avatar fixture sizes")
	}

	outDir := t.TempDir()
	outPath := filepath.Join(outDir, "avatars.zip")
	result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath)...)
	if result.code != 0 {
		t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	if result.stderr != "" {
		t.Fatalf("successful export wrote stderr: %s", result.stderr)
	}
	wantSummary := "Exported 2 posts, 2 threads, 14 messages to " + outPath + ".\n" +
		"Channel: Synthetic Channel (@synthetic_channel)\n" +
		"Coverage: complete; posts 401..402; times 1797900000..1797901000.\n" +
		"Avatars: 6 available, 1 none, 1 unavailable.\n"
	if result.stdout != wantSummary {
		t.Fatalf("unexpected summary:\n--- got ---\n%s--- want ---\n%s", result.stdout, wantSummary)
	}
	for _, secret := range commandSecrets(
		strconv.FormatInt(testChannelAccess, 10),
		strconv.FormatInt(testDiscussionAccess, 10),
		"Excellent summary",
		"Synthetic release notes",
		"synthetic-shared-portrait",
		"synthetic-peer-fallback",
	) {
		if strings.Contains(result.stdout+result.stderr, secret) {
			t.Fatalf("export output leaked %q", secret)
		}
	}

	entries, manifest := readZipContents(t, outPath)
	if len(manifest.Authors) != 8 {
		t.Fatalf("authors = %d, want 8", len(manifest.Authors))
	}
	expectedStates := map[string]string{
		"channel:broadcast:2000000001": bundle.AvatarStateAvailable,
		"channel:megagroup:2000000002": bundle.AvatarStateAvailable,
		"chat:2000000003":              bundle.AvatarStateAvailable,
		"user:510000001":               bundle.AvatarStateAvailable,
		"user:510000002":               bundle.AvatarStateAvailable,
		"user:510000003":               bundle.AvatarStateNone,
		"user:510000004":               bundle.AvatarStateUnavailable,
		"user:510000005":               bundle.AvatarStateAvailable,
	}
	for ref, state := range expectedStates {
		if got := manifest.Authors[ref].Avatar.State; got != state {
			t.Fatalf("author %s avatar state = %q, want %q", ref, got, state)
		}
	}
	assertAvailableAvatar(t, entries, manifest.Authors["channel:broadcast:2000000001"], "image/jpeg", avatarFixtureChannelJPEG)
	assertAvailableAvatar(t, entries, manifest.Authors["channel:megagroup:2000000002"], "image/png", avatarFixtureDiscussionPNG)
	assertAvailableAvatar(t, entries, manifest.Authors["chat:2000000003"], "image/webp", avatarFixtureBasicWebP)
	assertAvailableAvatar(t, entries, manifest.Authors["user:510000001"], "image/png", avatarFixtureSharedPNG)
	assertAvailableAvatar(t, entries, manifest.Authors["user:510000002"], "image/png", avatarFixtureSharedPNG)
	assertAvailableAvatar(t, entries, manifest.Authors["user:510000005"], "image/gif", avatarFixtureBotGIF)
	if manifest.Authors["user:510000001"].Avatar.Path != manifest.Authors["user:510000002"].Avatar.Path {
		t.Fatal("identical avatar bytes across authors do not share one content-addressed path")
	}
	if got, want := len(entries), 6; got != want {
		t.Fatalf("archive entries = %d, want %d (manifest plus 5 distinct avatars): %v", got, want, entries)
	}
	for _, author := range manifest.Authors {
		if author.Avatar.State != bundle.AvatarStateAvailable {
			if author.Avatar.MediaType != "" || author.Avatar.SHA256 != "" || author.Avatar.Size != 0 || author.Avatar.Path != "" {
				t.Fatalf("presence-only avatar %s carries extra fields: %+v", author.Avatar.State, author.Avatar)
			}
		}
	}

	var uploads, userPhotoCalls []telegramtest.RequestRecord
	for _, record := range srv.Requests() {
		switch record.Method {
		case "photos.getUserPhotos":
			userPhotoCalls = append(userPhotoCalls, record)
			if record.Limit != 1 || record.OffsetID != 0 || record.MaxID != 0 {
				t.Fatalf("photos.getUserPhotos request = %+v, want Offset 0 MaxID 0 Limit 1", record)
			}
		case "upload.getFile":
			uploads = append(uploads, record)
			if !record.Precise {
				t.Fatalf("upload.getFile request did not use precise=true: %+v", record)
			}
			if record.UploadLimit != 64<<10 || record.UploadOffset%1024 != 0 {
				t.Fatalf("upload.getFile request is not 1KiB-aligned or is too large: %+v", record)
			}
		}
	}
	if len(userPhotoCalls) != 4 {
		t.Fatalf("photos.getUserPhotos calls = %d, want 4 (Ada, Ben, Dana, Bot): %+v", len(userPhotoCalls), userPhotoCalls)
	}
	for _, record := range userPhotoCalls {
		if record.UserID == 510000003 || record.UserID == avatarGhostUserID {
			t.Fatalf("photos.getUserPhotos fetched an author with no photo or a non-author: %+v", record)
		}
	}
	for _, record := range uploads {
		if record.ThumbSize == "m" {
			t.Fatalf("animated video size was downloaded: %+v", record)
		}
		if record.PeerID == avatarGhostUserID {
			t.Fatalf("non-author avatar was downloaded: %+v", record)
		}
		if record.PhotoID == avatarBotPhotoID && record.ThumbSize == "b" {
			t.Fatalf("declared oversize candidate was downloaded: %+v", record)
		}
	}
	// Channel static attempt is Big=true first (invalid bytes) then Big=false.
	var channelBigs []bool
	for _, record := range uploads {
		if record.PeerKind == "channel" && record.PeerID == testChannelID && record.PhotoID == avatarChannelPhotoID {
			channelBigs = append(channelBigs, record.Big)
		}
	}
	if len(channelBigs) != 2 || !channelBigs[0] || channelBigs[1] {
		t.Fatalf("animated channel fallback attempts = %v, want [true false]", channelBigs)
	}
	// Bot's invalid largest static size is tried before the smaller GIF.
	var botThumbs []string
	for _, record := range uploads {
		if record.PeerKind == "" && record.PhotoID == avatarBotPhotoID {
			botThumbs = append(botThumbs, record.ThumbSize)
		}
	}
	if strings.Join(botThumbs, ",") != "c,a" {
		t.Fatalf("bot static candidate attempts = %v, want [c a]", botThumbs)
	}
}

func TestExportAvatarEmptyListingMismatchAndSmallerStaticFallback(t *testing.T) {
	tests := []struct {
		name          string
		setup         func(*telegramtest.HistoryConfig, *tg.User)
		wantState     string
		wantMediaType string
		wantBytes     []byte
	}{
		{
			name: "empty listing falls back to peer photo",
			setup: func(cfg *telegramtest.HistoryConfig, user *tg.User) {
				photoID := int64(7201)
				user.Photo = telegramtest.SyntheticUserPhoto(photoID)
				cfg.UserPhotos[user.ID] = []tg.PhotoClass{}
				cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: photoID, PeerKind: "user", PeerID: user.ID, Big: true}] = telegramtest.AvatarMedia{Bytes: avatarFixtureFallbackUserJPEG}
			},
			wantState:     bundle.AvatarStateAvailable,
			wantMediaType: "image/jpeg",
			wantBytes:     avatarFixtureFallbackUserJPEG,
		},
		{
			name: "mismatched listed photo falls back to metadata photo id",
			setup: func(cfg *telegramtest.HistoryConfig, user *tg.User) {
				photoID := int64(7202)
				user.Photo = telegramtest.SyntheticUserPhoto(photoID)
				otherPhoto := telegramtest.SyntheticPhoto(999999,
					telegramtest.SyntheticPhotoSize("a", 160, 160, len(avatarFixtureSharedPNG)),
				)
				cfg.UserPhotos[user.ID] = []tg.PhotoClass{otherPhoto}
				cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: photoID, PeerKind: "user", PeerID: user.ID, Big: true}] = telegramtest.AvatarMedia{Bytes: avatarFixtureFallbackUserJPEG}
			},
			wantState:     bundle.AvatarStateAvailable,
			wantMediaType: "image/jpeg",
			wantBytes:     avatarFixtureFallbackUserJPEG,
		},
		{
			name: "invalid largest static candidate falls back to smaller valid size",
			setup: func(cfg *telegramtest.HistoryConfig, user *tg.User) {
				photoID := int64(7203)
				user.Photo = telegramtest.SyntheticUserPhoto(photoID)
				photo := telegramtest.SyntheticPhoto(photoID,
					telegramtest.SyntheticPhotoSize("small", 160, 160, len(avatarFixtureSmallUserJPEG)),
					telegramtest.SyntheticPhotoSize("big", 640, 640, len(avatarFixtureInvalidMP4)),
					&tg.PhotoStrippedSize{Type: "stripped", Bytes: []byte("stripped-bytes")},
					&tg.PhotoSizeEmpty{Type: "empty"},
				)
				cfg.UserPhotos[user.ID] = []tg.PhotoClass{photo}
				cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPhoto, PhotoID: photoID, ThumbSize: "big"}] = telegramtest.AvatarMedia{Bytes: avatarFixtureInvalidMP4}
				cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPhoto, PhotoID: photoID, ThumbSize: "small"}] = telegramtest.AvatarMedia{Bytes: avatarFixtureSmallUserJPEG}
			},
			wantState:     bundle.AvatarStateAvailable,
			wantMediaType: "image/jpeg",
			wantBytes:     avatarFixtureSmallUserJPEG,
		},
		{
			name: "all downloads fail records unavailable without failing export",
			setup: func(cfg *telegramtest.HistoryConfig, user *tg.User) {
				photoID := int64(7204)
				user.Photo = telegramtest.SyntheticUserPhoto(photoID)
				photo := telegramtest.SyntheticPhoto(photoID,
					telegramtest.SyntheticPhotoSize("a", 160, 160, len(avatarFixtureSmallUserJPEG)),
				)
				cfg.UserPhotos[user.ID] = []tg.PhotoClass{photo}
				cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPhoto, PhotoID: photoID, ThumbSize: "a"}] = telegramtest.AvatarMedia{Err: tgerr.New(500, "INTERNAL")}
				cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: photoID, PeerKind: "user", PeerID: user.ID, Big: true}] = telegramtest.AvatarMedia{Err: tgerr.New(500, "INTERNAL")}
				cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: photoID, PeerKind: "user", PeerID: user.ID, Big: false}] = telegramtest.AvatarMedia{Bytes: avatarFixtureInvalidMP4}
			},
			wantState: bundle.AvatarStateUnavailable,
		},
		{
			name: "cdn redirect is an unavailable candidate",
			setup: func(cfg *telegramtest.HistoryConfig, user *tg.User) {
				photoID := int64(7205)
				user.Photo = telegramtest.SyntheticUserPhoto(photoID)
				cfg.UserPhotos[user.ID] = []tg.PhotoClass{}
				cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: photoID, PeerKind: "user", PeerID: user.ID, Big: true}] = telegramtest.AvatarMedia{CDNRedirect: true}
				cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: photoID, PeerKind: "user", PeerID: user.ID, Big: false}] = telegramtest.AvatarMedia{CDNRedirect: true}
			},
			wantState: bundle.AvatarStateUnavailable,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			cfg := fixtureMainHistory()
			cfg.UserPhotos = map[int64][]tg.PhotoClass{}
			cfg.UserPhotosResult = map[int64]tg.PhotosPhotosClass{}
			cfg.UserPhotoErrors = map[int64]*tgerr.Error{}
			cfg.PhotoFiles = map[telegramtest.AvatarFileKey]telegramtest.AvatarMedia{}
			ada := findFixtureUser(t, cfg.Users, 510000001)
			tc.setup(&cfg, ada)
			srv := telegramtest.NewServer(t, telegramtest.Options{})
			srv.SetHistory(cfg)
			outPath := filepath.Join(t.TempDir(), "fallback.zip")
			result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), nil, exportArgs(outPath)...)
			if result.code != 0 {
				t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
			}
			entries, manifest := readZipContents(t, outPath)
			author := manifest.Authors["user:510000001"]
			if author.Avatar.State != tc.wantState {
				t.Fatalf("Ada avatar state = %q, want %q (%+v)", author.Avatar.State, tc.wantState, author.Avatar)
			}
			if tc.wantState == bundle.AvatarStateAvailable {
				assertAvailableAvatar(t, entries, author, tc.wantMediaType, tc.wantBytes)
			} else if len(entries) != 1 {
				t.Fatalf("unavailable avatar still wrote files: %v", entries)
			}
		})
	}
}

func TestExportAvatarPerAuthorOversizeIsUnavailableAtCustomLimit(t *testing.T) {
	small := telegramtest.SyntheticAvatar("image/png", "synthetic-limit-portrait")
	cfg := fixtureMainHistory()
	cfg.UserPhotos = map[int64][]tg.PhotoClass{}
	cfg.UserPhotosResult = map[int64]tg.PhotosPhotosClass{}
	cfg.UserPhotoErrors = map[int64]*tgerr.Error{}
	cfg.PhotoFiles = map[telegramtest.AvatarFileKey]telegramtest.AvatarMedia{}
	ada := findFixtureUser(t, cfg.Users, 510000001)
	ada.Photo = telegramtest.SyntheticUserPhoto(7301)
	photo := telegramtest.SyntheticPhoto(7301,
		telegramtest.SyntheticPhotoSize("a", 160, 160, len(small)),
	)
	cfg.UserPhotos[ada.ID] = []tg.PhotoClass{photo}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPhoto, PhotoID: 7301, ThumbSize: "a"}] = telegramtest.AvatarMedia{Bytes: small}

	t.Run("exact custom limit accepts", func(t *testing.T) {
		srv := telegramtest.NewServer(t, telegramtest.Options{})
		srv.SetHistory(cfg)
		outPath := filepath.Join(t.TempDir(), "exact.zip")
		result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), func(app *App) {
			app.Limits = bundle.Limits{MaxAvatarBytes: int64(len(small))}
		}, exportArgs(outPath)...)
		if result.code != 0 {
			t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
		}
		entries, manifest := readZipContents(t, outPath)
		assertAvailableAvatar(t, entries, manifest.Authors["user:510000001"], "image/png", small)
		if !strings.Contains(result.stdout, "Avatars: 1 available, 7 none, 0 unavailable.") {
			t.Fatalf("unexpected avatar summary: %s", result.stdout)
		}
	})

	t.Run("one byte over custom limit is unavailable and export succeeds", func(t *testing.T) {
		srv := telegramtest.NewServer(t, telegramtest.Options{})
		srv.SetHistory(cfg)
		outPath := filepath.Join(t.TempDir(), "over.zip")
		result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), func(app *App) {
			app.Limits = bundle.Limits{MaxAvatarBytes: int64(len(small)) - 1}
		}, exportArgs(outPath)...)
		if result.code != 0 {
			t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
		}
		entries, manifest := readZipContents(t, outPath)
		if manifest.Authors["user:510000001"].Avatar != (bundle.Avatar{State: bundle.AvatarStateUnavailable}) {
			t.Fatalf("oversize avatar state = %+v, want unavailable", manifest.Authors["user:510000001"].Avatar)
		}
		if len(entries) != 1 {
			t.Fatalf("oversize avatar entered the archive: %v", entries)
		}
		if !strings.Contains(result.stdout, "Avatars: 0 available, 7 none, 1 unavailable.") {
			t.Fatalf("unexpected avatar summary: %s", result.stdout)
		}
	})
}

func TestExportAvatarFloodWaitExhaustionIsRecordedUnavailable(t *testing.T) {
	cfg := fixtureMainHistory()
	cfg.UserPhotos = map[int64][]tg.PhotoClass{}
	cfg.UserPhotosResult = map[int64]tg.PhotosPhotosClass{}
	cfg.UserPhotoErrors = map[int64]*tgerr.Error{}
	cfg.PhotoFiles = map[telegramtest.AvatarFileKey]telegramtest.AvatarMedia{}
	ada := findFixtureUser(t, cfg.Users, 510000001)
	ada.Photo = telegramtest.SyntheticUserPhoto(7401)
	cfg.UserPhotoErrors[ada.ID] = tgerr.New(420, "FLOOD_WAIT_1")
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: 7401, PeerKind: "user", PeerID: ada.ID, Big: true}] = telegramtest.AvatarMedia{Err: tgerr.New(420, "FLOOD_WAIT_1")}
	cfg.PhotoFiles[telegramtest.AvatarFileKey{Kind: telegramtest.AvatarLocationPeer, PhotoID: 7401, PeerKind: "user", PeerID: ada.ID, Big: false}] = telegramtest.AvatarMedia{Err: tgerr.New(420, "FLOOD_WAIT_1")}

	srv := telegramtest.NewServer(t, telegramtest.Options{})
	srv.SetHistory(cfg)
	recorder := &sleepRecorder{}
	outPath := filepath.Join(t.TempDir(), "flood-avatar.zip")
	result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), func(app *App) {
		app.MaxFloodWaitRetries = 1
		app.Sleep = recorder.sleep
	}, exportArgs(outPath)...)
	if result.code != 0 {
		t.Fatalf("export exit = %d, want 0; stderr: %s", result.code, result.stderr)
	}
	_, manifest := readZipContents(t, outPath)
	if manifest.Authors["user:510000001"].Avatar.State != bundle.AvatarStateUnavailable {
		t.Fatalf("FloodWait-exhausted avatar state = %+v, want unavailable", manifest.Authors["user:510000001"].Avatar)
	}
	if len(recorder.durations) != 3 {
		t.Fatalf("FloodWait waits = %v, want 3 bounded waits (listing + two fallback attempts)", recorder.durations)
	}
	for _, duration := range recorder.durations {
		if duration != time.Second {
			t.Fatalf("FloodWait duration = %v, want 1s from FLOOD_WAIT_1", duration)
		}
	}
}

func TestExportAvatarTotalAndEntryBudgetsFailWithGuidance(t *testing.T) {
	totalBytes := int64(len(avatarFixtureChannelJPEG) + len(avatarFixtureDiscussionPNG) +
		len(avatarFixtureBasicWebP) + len(avatarFixtureSharedPNG) + len(avatarFixtureBotGIF))
	tests := []struct {
		name   string
		limits bundle.Limits
	}{
		{"total avatar bytes", bundle.Limits{MaxTotalAvatarBytes: totalBytes - 1}},
		{"entry budget", bundle.Limits{MaxEntries: 5}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := telegramtest.NewServer(t, telegramtest.Options{})
			srv.SetHistory(fixtureAvatarHistory())
			outDir := t.TempDir()
			outPath := filepath.Join(outDir, "budget.zip")
			sentinel := []byte("previous good bundle bytes")
			if err := os.WriteFile(outPath, sentinel, 0o600); err != nil {
				t.Fatalf("write sentinel: %v", err)
			}
			result := runExportCommand(t, srv, baseEnv(nil), exportPrompt(), t.TempDir(), func(app *App) {
				app.Limits = tc.limits
			}, exportArgs(outPath, "--force")...)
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
			data, err := os.ReadFile(outPath)
			if err != nil || !bytes.Equal(data, sentinel) {
				t.Fatalf("budget failure changed the previous bundle: %v", err)
			}
			assertOnlyFiles(t, outDir, "budget.zip")
			assertNoSecrets(t, result.stdout+result.stderr, commandSecrets()...)
		})
	}
}

func TestFormatExportSummaryPrivateAndEmpty(t *testing.T) {
	manifest := &bundle.Manifest{
		Format:      bundle.Format,
		Version:     bundle.Version,
		Exporter:    bundle.Exporter{Name: bundle.ExporterName, Version: bundle.ExporterVersion},
		Channel:     bundle.Peer{Peer: bundle.ChannelRef(42), Title: "Private Synthetic"},
		Authors:     map[string]bundle.Author{},
		Posts:       []bundle.Post{},
		Threads:     []bundle.Thread{},
		Range:       bundle.Range{Coverage: bundle.ComputeCoverage(nil)},
		AvatarFiles: map[string][]byte{},
	}
	manifest.Authors["user:1"] = bundle.Author{Title: "A", Avatar: bundle.Avatar{State: bundle.AvatarStateAvailable}}
	manifest.Authors["user:2"] = bundle.Author{Title: "B", Avatar: bundle.Avatar{State: bundle.AvatarStateNone}}
	manifest.Authors["user:3"] = bundle.Author{Title: "C", Avatar: bundle.Avatar{State: bundle.AvatarStateNone}}
	manifest.Authors["user:4"] = bundle.Author{Title: "D", Avatar: bundle.Avatar{State: bundle.AvatarStateUnavailable}}

	empty := formatExportSummary(manifest, `C:\out\private.zip`)
	wantEmpty := "Exported 0 posts, 0 threads, 0 messages to C:\\out\\private.zip.\n" +
		"Channel: Private Synthetic (private)\n" +
		"Coverage: complete; empty snapshot; posts null..null; times null..null.\n" +
		"Avatars: 1 available, 2 none, 1 unavailable.\n"
	if empty != wantEmpty {
		t.Fatalf("empty private summary:\n--- got ---\n%s--- want ---\n%s", empty, wantEmpty)
	}

	manifest.Posts = []bundle.Post{{ID: 11, Date: 100}, {ID: 20, Date: 200}}
	manifest.Threads = []bundle.Thread{{PostID: 11, RootMessageID: 1, Messages: make([]bundle.ThreadMessage, 3)}}
	manifest.Range.Coverage = bundle.ComputeCoverage(manifest.Posts)
	nonEmpty := formatExportSummary(manifest, "out.zip")
	wantNonEmpty := "Exported 2 posts, 1 threads, 3 messages to out.zip.\n" +
		"Channel: Private Synthetic (private)\n" +
		"Coverage: complete; posts 11..20; times 100..200.\n" +
		"Avatars: 1 available, 2 none, 1 unavailable.\n"
	if nonEmpty != wantNonEmpty {
		t.Fatalf("non-empty private summary:\n--- got ---\n%s--- want ---\n%s", nonEmpty, wantNonEmpty)
	}
}
