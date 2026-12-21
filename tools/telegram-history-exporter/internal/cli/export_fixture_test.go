package cli

import (
	"bytes"
	"context"
	"testing"
	"time"

	"github.com/gotd/td/telegram"
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/exporter"
	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/telegramtest"
)

const (
	testChannelID        int64 = 2000000001
	testDiscussionID     int64 = 2000000002
	testBasicGroupID     int64 = 2000000003
	testChannelAccess    int64 = 880001
	testDiscussionAccess int64 = 880002
	testExporterID       int64 = 424242
)

type sleepRecorder struct {
	durations []time.Duration
	err       error
}

func (r *sleepRecorder) sleep(ctx context.Context, d time.Duration) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	r.durations = append(r.durations, d)
	return r.err
}

func fixedNow() time.Time {
	return time.Unix(1797902000, 0).UTC()
}

func fixtureUser(id int64, first, last, username string, bot bool) *tg.User {
	user := &tg.User{
		ID:         id,
		AccessHash: id*7 + 3,
		FirstName:  first,
		LastName:   last,
		Username:   username,
		Bot:        bot,
	}
	user.SetFlags()
	return user
}

func fixtureBroadcast(id int64, title, username string, access int64) *tg.Channel {
	channel := &tg.Channel{
		ID:         id,
		AccessHash: access,
		Title:      title,
		Username:   username,
		Broadcast:  true,
		Date:       1700000000,
		Photo:      &tg.ChatPhotoEmpty{},
	}
	channel.SetFlags()
	return channel
}

func fixtureSupergroup(id int64, title, username string, access int64) *tg.Channel {
	channel := &tg.Channel{
		ID:         id,
		AccessHash: access,
		Title:      title,
		Username:   username,
		Megagroup:  true,
		Date:       1700000000,
		Photo:      &tg.ChatPhotoEmpty{},
	}
	channel.SetFlags()
	return channel
}

func fixtureBasicGroup(id int64, title string) *tg.Chat {
	chat := &tg.Chat{ID: id, Title: title, ParticipantsCount: 3, Date: 1700000000, Photo: &tg.ChatPhotoEmpty{}}
	chat.SetFlags()
	return chat
}

func fixtureFullChannel(channelID, linkedChatID int64) *tg.ChannelFull {
	full := &tg.ChannelFull{
		ID:             channelID,
		About:          "synthetic channel metadata",
		LinkedChatID:   linkedChatID,
		ChatPhoto:      &tg.PhotoEmpty{},
		NotifySettings: tg.PeerNotifySettings{},
		ReadInboxMaxID: 500,
	}
	full.SetFlags()
	return full
}

func fixtureReplyHeader(parent, top int) *tg.MessageReplyHeader {
	header := &tg.MessageReplyHeader{ReplyToMsgID: parent, ReplyToTopID: top}
	header.SetFlags()
	return header
}

func fixtureVideoMedia() tg.MessageMediaClass {
	document := &tg.Document{
		ID:         91001,
		AccessHash: 91002,
		MimeType:   "video/mp4",
		Size:       12345,
		Attributes: []tg.DocumentAttributeClass{&tg.DocumentAttributeVideo{Duration: 1, W: 320, H: 240}},
	}
	document.SetFlags()
	media := &tg.MessageMediaDocument{Document: document}
	media.SetFlags()
	return media
}

func fixturePost(id int, date int, body string) *tg.Message {
	message := &tg.Message{
		ID:      id,
		Date:    date,
		PeerID:  &tg.PeerChannel{ChannelID: testChannelID},
		Message: body,
		Post:    true,
		// Channel posts from messages.getHistory may have no FromID.
		FromID: nil,
	}
	message.SetFlags()
	return message
}

func fixtureRoot(post *tg.Message, id int, channelID, discussionID int64, body string) *tg.Message {
	forward := tg.MessageFwdHeader{
		ChannelPost: post.ID,
		Date:        post.Date,
		FromID:      &tg.PeerChannel{ChannelID: channelID},
	}
	forward.SetFlags()
	message := &tg.Message{
		ID:       id,
		Date:     post.Date + 1,
		FromID:   &tg.PeerChannel{ChannelID: channelID},
		PeerID:   &tg.PeerChannel{ChannelID: discussionID},
		Message:  body,
		Entities: post.Entities,
		Media:    post.Media,
		FwdFrom:  forward,
	}
	message.SetFlags()
	return message
}

func fixtureComment(id, date int, from tg.PeerClass, parent, top int, body string) *tg.Message {
	message := &tg.Message{
		ID:      id,
		Date:    date,
		FromID:  from,
		PeerID:  &tg.PeerChannel{ChannelID: testDiscussionID},
		Message: body,
		ReplyTo: fixtureReplyHeader(parent, top),
	}
	message.SetFlags()
	return message
}

func fixtureWithPhoto(message *tg.Message) *tg.Message {
	message.Media = &tg.MessageMediaPhoto{}
	message.SetFlags()
	return message
}

func fixtureWithMedia(message *tg.Message, media tg.MessageMediaClass) *tg.Message {
	message.Media = media
	message.SetFlags()
	return message
}

func fixtureWithEntities(message *tg.Message, entities ...tg.MessageEntityClass) *tg.Message {
	message.Entities = entities
	message.SetFlags()
	return message
}

func fixtureBaseHistory() telegramtest.HistoryConfig {
	channel := fixtureBroadcast(testChannelID, "Synthetic Channel", "synthetic_channel", testChannelAccess)
	discussion := fixtureSupergroup(testDiscussionID, "Synthetic Discussion", "synthetic_discussion", testDiscussionAccess)
	basic := fixtureBasicGroup(testBasicGroupID, "Synthetic Basic Group")
	users := []tg.UserClass{
		fixtureUser(510000001, "Ada", "Synthetic", "ada_synthetic", false),
		fixtureUser(510000002, "Ben", "Synthetic", "ben_synthetic", false),
		fixtureUser(510000003, "Cy", "Synthetic", "", false),
		fixtureUser(510000004, "Dana", "Synthetic", "dana_synthetic", false),
		fixtureUser(510000005, "Synthetic Notify Bot", "", "synthetic_notify_bot", true),
	}
	return telegramtest.HistoryConfig{
		ResolvedPeer:     &tg.PeerChannel{ChannelID: testChannelID},
		ResolvedChats:    []tg.ChatClass{channel},
		ResolvedUsers:    users,
		FullChannel:      fixtureFullChannel(testChannelID, testDiscussionID),
		FullChats:        []tg.ChatClass{channel, discussion},
		Users:            users,
		Chats:            []tg.ChatClass{channel, discussion, basic},
		Threads:          map[int][]tg.MessageClass{},
		DiscussionRoots:  map[int]int{},
		DiscussionStart:  map[int][]tg.MessageClass{},
		DiscussionErrors: map[int]*tgerr.Error{},
	}
}

func fixtureMainHistory() telegramtest.HistoryConfig {
	channel := fixtureBroadcast(testChannelID, "Synthetic Channel", "synthetic_channel", testChannelAccess)
	discussion := fixtureSupergroup(testDiscussionID, "Synthetic Discussion", "synthetic_discussion", testDiscussionAccess)
	basic := fixtureBasicGroup(testBasicGroupID, "Synthetic Basic Group")
	users := []tg.UserClass{
		fixtureUser(510000001, "Ada", "Synthetic", "ada_synthetic", false),
		fixtureUser(510000002, "Ben", "Synthetic", "ben_synthetic", false),
		fixtureUser(510000003, "Cy", "Synthetic", "", false),
		fixtureUser(510000004, "Dana", "Synthetic", "dana_synthetic", false),
		fixtureUser(510000005, "Synthetic Notify Bot", "", "synthetic_notify_bot", true),
	}
	channelRef := &tg.PeerChannel{ChannelID: testChannelID}
	discussionRef := &tg.PeerChannel{ChannelID: testDiscussionID}
	ada := &tg.PeerUser{UserID: 510000001}
	ben := &tg.PeerUser{UserID: 510000002}
	cy := &tg.PeerUser{UserID: 510000003}
	dana := &tg.PeerUser{UserID: 510000004}
	bot := &tg.PeerUser{UserID: 510000005}
	basicRef := &tg.PeerChat{ChatID: testBasicGroupID}

	post401 := fixturePost(401, 1797900000, "📣 Synthetic release notes: read the notes at https://example.test/notes/401 and the follow-up guide.")
	fixtureWithEntities(post401,
		&tg.MessageEntityBold{Offset: 3, Length: 23},
		&tg.MessageEntityURL{Offset: 46, Length: 30},
		&tg.MessageEntityTextURL{Offset: 85, Length: 15, URL: "https://example.test/launch?from=post"},
	)
	post402 := fixturePost(402, 1797901000, "Second synthetic post with a link https://example.test/post-402 and a short note.")
	post402.Media = fixtureVideoMedia()
	post402.SetFlags()
	fixtureWithEntities(post402,
		&tg.MessageEntityBold{Offset: 0, Length: 21},
		&tg.MessageEntityURL{Offset: 34, Length: 29},
	)
	post403 := fixturePost(403, 1797902000, "No comments post")
	post404 := fixturePost(404, 1797903000, "Root only thread")
	post405 := fixturePost(405, 1797904000, "Forwarded copy only")
	post406 := fixturePost(406, 1797905000, "Empty discussion response")
	nonPost := &tg.Message{
		ID:      407,
		Date:    1797906000,
		PeerID:  &tg.PeerChannel{ChannelID: testChannelID},
		Message: "Regular non-post record in channel history",
	}
	nonPost.SetFlags()

	root70 := fixtureRoot(post401, 70, testChannelID, testDiscussionID, post401.Message)
	root80 := fixtureRoot(post402, 80, testChannelID, testDiscussionID, post402.Message)
	root84 := fixtureRoot(post404, 84, testChannelID, testDiscussionID, post404.Message)

	comment71 := fixtureComment(71, 1797900100, ada, 70, 0, "Excellent summary! Details: https://example.test/ada/comment-71 and the follow-up guide.")
	fixtureWithEntities(comment71,
		&tg.MessageEntityBold{Offset: 0, Length: 17},
		&tg.MessageEntityURL{Offset: 28, Length: 35},
		&tg.MessageEntityTextURL{Offset: 72, Length: 15, URL: "https://example.test/details/71"},
	)
	comment72 := fixtureComment(72, 1797900200, channelRef, 70, 0, "Channel follow-up note: https://example.test/channel-note/72")
	fixtureWithEntities(comment72, &tg.MessageEntityURL{Offset: 24, Length: 36})
	comment72.EditDate = 1797900250
	comment72.SetFlags()
	comment73 := fixtureWithPhoto(fixtureComment(73, 1797900300, cy, 70, 0, ""))
	comment74 := fixtureComment(74, 1797900400, discussionRef, 70, 0, "Caption from the discussion chat: https://example.test/caption/74")
	fixtureWithEntities(comment74, &tg.MessageEntityURL{Offset: 34, Length: 31})
	fixtureWithMedia(comment74, &tg.MessageMediaPhoto{})
	comment75 := fixtureComment(75, 1797900500, ben, 71, 70, "Nested reply to Ada from Ben.")
	comment76 := fixtureComment(76, 1797900600, dana, 70, 0, "Thanks from Dana.")
	comment77 := fixtureComment(77, 1797900700, bot, 70, 0, "Automated reply: https://example.test/bot/77")
	fixtureWithEntities(comment77, &tg.MessageEntityURL{Offset: 17, Length: 27})
	comment78 := fixtureComment(78, 1797900800, ben, 70, 0, "Second direct comment from Ben, with a link to https://example.test/ben/78.")
	fixtureWithEntities(comment78, &tg.MessageEntityURL{Offset: 47, Length: 27})
	comment79 := fixtureComment(79, 1797900900, basicRef, 70, 0, "Comment from the basic group peer.")

	comment81 := fixtureComment(81, 1797901100, ada, 80, 0, "Question about the second post: https://example.test/question/81")
	fixtureWithEntities(comment81, &tg.MessageEntityURL{Offset: 32, Length: 32})
	comment82 := fixtureComment(82, 1797901200, dana, 81, 80, "Nested answer from Dana.")
	comment83 := fixtureComment(83, 1797901300, ben, 80, 0, "🎉 Read the follow-up guide")
	fixtureWithEntities(comment83, &tg.MessageEntityTextURL{Offset: 12, Length: 15, URL: "https://example.test/guide/83"})

	// Noise inside the discussion group that must never enter the bundle.
	service := &tg.MessageService{
		ID:     91,
		Date:   1797905000,
		PeerID: discussionRef,
		FromID: ada,
		Action: &tg.MessageActionChatEditTitle{Title: "Synthetic Discussion"},
	}
	service.SetFlags()
	empty := &tg.MessageEmpty{ID: 92}
	otherThread := fixtureComment(93, 1797905100, ben, 70, 999, "Reply belonging to another thread")
	missingParent := fixtureComment(94, 1797905200, ben, 999, 0, "Reply whose parent is absent")
	plain := &tg.Message{
		ID:      95,
		Date:    1797905300,
		FromID:  &tg.PeerUser{UserID: 510000001},
		PeerID:  discussionRef,
		Message: "Unrelated group chatter",
	}
	plain.SetFlags()

	forwardCopy := &tg.Message{
		ID:      90,
		Date:    1797904001,
		FromID:  &tg.PeerUser{UserID: 510000001},
		PeerID:  discussionRef,
		Message: post405.Message,
		FwdFrom: tg.MessageFwdHeader{ChannelPost: 405, Date: post405.Date, FromID: channelRef},
	}
	forwardCopy.FwdFrom.SetFlags()
	forwardCopy.SetFlags()

	return telegramtest.HistoryConfig{
		ResolvedPeer:  &tg.PeerChannel{ChannelID: testChannelID},
		ResolvedChats: []tg.ChatClass{channel},
		ResolvedUsers: users,
		FullChannel:   fixtureFullChannel(testChannelID, testDiscussionID),
		FullChats:     []tg.ChatClass{channel, discussion},
		ChannelMessages: []tg.MessageClass{
			post401, post402, post403, post404, post405, post406, nonPost,
		},
		DiscussionMessages: []tg.MessageClass{
			root70, comment71, comment72, comment73, comment74, comment75, comment76,
			comment77, comment78, comment79, root80, comment81, comment82, comment83, plain,
		},
		Threads: map[int][]tg.MessageClass{
			70: {comment71, comment72, comment73, comment74, comment75, comment76, comment77, comment78, comment79, service, empty, otherThread, missingParent, plain},
			80: {comment81, comment82, comment83},
			84: {},
		},
		DiscussionRoots: map[int]int{401: 70, 402: 80, 404: 84},
		DiscussionStart: map[int][]tg.MessageClass{
			401: {root70},
			402: {root80},
			404: {root84},
			405: {forwardCopy},
		},
		DiscussionErrors: map[int]*tgerr.Error{
			403: tgerr.New(400, "MSG_ID_INVALID"),
		},
		Users: users,
		Chats: []tg.ChatClass{channel, discussion, basic},
	}
}

func runExportCommand(
	t *testing.T,
	srv *telegramtest.Server,
	env map[string]string,
	prompt *fakePrompter,
	sessionRoot string,
	configure func(*App),
	args ...string,
) commandResult {
	t.Helper()
	var stdout, stderr bytes.Buffer
	options := telegram.Options{}
	if srv != nil {
		options = srv.TelegramOptions()
	}
	app := NewApp(&stdout, &stderr, func(name string) string { return env[name] }, prompt, options)
	app.SessionRoot = sessionRoot
	app.Now = fixedNow
	if configure != nil {
		configure(app)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	code := app.Run(ctx, args)
	return commandResult{code: code, stdout: stdout.String(), stderr: stderr.String(), prompt: prompt}
}

func exportPrompt() *fakePrompter {
	return &fakePrompter{
		interactive: true,
		answers:     []string{telegramtest.DefaultPhone, telegramtest.DefaultCode},
	}
}

func exportEnv(extra map[string]string) map[string]string {
	return baseEnv(extra)
}

func exportArgs(output string, extra ...string) []string {
	args := []string{"export", "--channel", "@Synthetic_Channel", "--output", output, "--method", "phone"}
	return append(args, extra...)
}

var _ = exporter.MethodQR
