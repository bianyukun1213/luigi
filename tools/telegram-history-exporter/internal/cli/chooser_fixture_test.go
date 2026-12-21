package cli

import (
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/telegramtest"
)

const (
	privateChannelID        int64 = 2000000010
	privateDiscussionID     int64 = 2000000011
	archivedBroadcastID     int64 = 2000000033
	zetaBroadcastID         int64 = 2000000034
	archivedDiscussionID    int64 = 2000000041
	megagroupChannelID      int64 = 2000000031
	leftBroadcastID         int64 = 2000000032
	privateChannelAccess    int64 = 660000000101
	privateDiscussionAccess int64 = 660000000102
	archivedBroadcastAccess int64 = 660000000103
	megagroupChannelAccess  int64 = 660000000104
	leftBroadcastAccess     int64 = 660000000105
	archivedDiscussionAcc   int64 = 660000000106
	zetaBroadcastAccess     int64 = 660000000107

	privateChannelTitle      = "Synthetic Private"
	privateDiscussionTitle   = "Synthetic Private Discussion"
	archivedBroadcastTitle   = "Archived Bulletin"
	archivedDiscussionTitle  = "Archived Discussion"
	zetaBroadcastTitle       = "Zeta Ledger"
	megagroupTitle           = "Unrelated Megagroup"
	unrelatedBasicGroupTitle = "Unrelated Basic Group"
	unrelatedBotTitle        = "Unrelated Bot"
	leftBroadcastTitle       = "Unrelated Left Broadcast"
)

// fixtureChannelHistory builds a complete single-post, single-thread history
// fixture for a broadcast channel and its linked discussion supergroup.
func fixtureChannelHistory(
	channelID int64, channelTitle, channelUsername string, channelAccess int64,
	discussionID int64, discussionTitle, discussionUsername string, discussionAccess int64,
	postID, rootID, commentID int,
) telegramtest.HistoryConfig {
	channel := fixtureBroadcast(channelID, channelTitle, channelUsername, channelAccess)
	discussion := fixtureSupergroup(discussionID, discussionTitle, discussionUsername, discussionAccess)
	users := []tg.UserClass{
		fixtureUser(510000001, "Ada", "Synthetic", "ada_synthetic", false),
	}
	channelRef := &tg.PeerChannel{ChannelID: channelID}
	discussionRef := &tg.PeerChannel{ChannelID: discussionID}
	post := fixturePost(postID, 1797900000, channelTitle+" post body")
	post.PeerID = channelRef
	post.SetFlags()
	root := fixtureRoot(post, rootID, channelID, discussionID, post.Message)
	comment := fixtureComment(commentID, 1797900100, &tg.PeerUser{UserID: 510000001}, rootID, 0, channelTitle+" comment body")
	comment.PeerID = discussionRef
	comment.SetFlags()
	return telegramtest.HistoryConfig{
		ResolvedPeer:       &tg.PeerChannel{ChannelID: channelID},
		ResolvedChats:      []tg.ChatClass{channel},
		ResolvedUsers:      users,
		FullChannel:        fixtureFullChannel(channelID, discussionID),
		FullChats:          []tg.ChatClass{channel, discussion},
		ChannelMessages:    []tg.MessageClass{post},
		DiscussionMessages: []tg.MessageClass{root, comment},
		Threads:            map[int][]tg.MessageClass{rootID: {comment}},
		DiscussionRoots:    map[int]int{postID: rootID},
		DiscussionStart:    map[int][]tg.MessageClass{postID: {root}},
		DiscussionErrors:   map[int]*tgerr.Error{},
		Users:              users,
		Chats:              []tg.ChatClass{channel, discussion},
	}
}

// fixturePrivateHistory is the complete private broadcast-channel fixture: no
// username on either the channel or its linked discussion supergroup.
func fixturePrivateHistory() telegramtest.HistoryConfig {
	return fixtureChannelHistory(
		privateChannelID, privateChannelTitle, "", privateChannelAccess,
		privateDiscussionID, privateDiscussionTitle, "", privateDiscussionAccess,
		501, 170, 171,
	)
}

func fixtureArchivedHistory() telegramtest.HistoryConfig {
	return fixtureChannelHistory(
		archivedBroadcastID, archivedBroadcastTitle, "", archivedBroadcastAccess,
		archivedDiscussionID, archivedDiscussionTitle, "", archivedDiscussionAcc,
		601, 270, 271,
	)
}

// fixtureDialogs mixes joined public/private broadcast channels with
// non-broadcast dialogs, a left channel, a deleted row without metadata and
// an archived broadcast channel.
func fixtureDialogs() telegramtest.DialogConfig {
	channel := fixtureBroadcast(testChannelID, "Synthetic Channel", "synthetic_channel", testChannelAccess)
	private := fixtureBroadcast(privateChannelID, privateChannelTitle, "", privateChannelAccess)
	zeta := fixtureBroadcast(zetaBroadcastID, zetaBroadcastTitle, "zeta_ledger", zetaBroadcastAccess)
	megagroup := fixtureSupergroup(megagroupChannelID, megagroupTitle, "unrelated_megagroup", megagroupChannelAccess)
	left := fixtureBroadcast(leftBroadcastID, leftBroadcastTitle, "left_broadcast", leftBroadcastAccess)
	left.Left = true
	left.SetFlags()
	basic := fixtureBasicGroup(testBasicGroupID, unrelatedBasicGroupTitle)
	archived := fixtureBroadcast(archivedBroadcastID, archivedBroadcastTitle, "", archivedBroadcastAccess)
	bot := fixtureUser(510000099, "Unrelated Bot", "", "unrelated_bot", true)
	exporter := fixtureUser(testExporterID, "Fake", "Exporter", "fake_exporter", false)
	deletedPeer := &tg.PeerChannel{ChannelID: 2000000099}
	return telegramtest.DialogConfig{
		Dialogs: []telegramtest.DialogEntry{
			{Peer: &tg.PeerChannel{ChannelID: megagroupChannelID}, TopMessageID: 7001, TopMessageDate: 1797000001},
			{Peer: deletedPeer, TopMessageID: 7002, TopMessageDate: 1797000002},
			{Peer: &tg.PeerChannel{ChannelID: zetaBroadcastID}, TopMessageID: 7003, TopMessageDate: 1797000003},
			{Peer: &tg.PeerChannel{ChannelID: testChannelID}, TopMessageID: 7010, TopMessageDate: 1797000010},
			{Peer: &tg.PeerChat{ChatID: testBasicGroupID}, TopMessageID: 7020, TopMessageDate: 1797000020},
			{Peer: &tg.PeerUser{UserID: bot.ID}, TopMessageID: 7030, TopMessageDate: 1797000030},
			{Peer: &tg.PeerChannel{ChannelID: leftBroadcastID}, TopMessageID: 7040, TopMessageDate: 1797000040},
			{Peer: &tg.PeerChannel{ChannelID: privateChannelID}, TopMessageID: 7050, TopMessageDate: 1797000050},
			{Peer: &tg.PeerChannel{ChannelID: archivedBroadcastID}, TopMessageID: 7070, TopMessageDate: 1797000070, FolderID: 1},
		},
		Chats: []tg.ChatClass{channel, private, zeta, megagroup, left, basic, archived},
		Users: []tg.UserClass{bot, exporter},
	}
}

// broadcastTitlesInDisplayOrder is the chooser's expected unfiltered list.
var broadcastTitlesInDisplayOrder = []string{
	zetaBroadcastTitle,
	"Synthetic Channel",
	privateChannelTitle,
	archivedBroadcastTitle,
}

// nonBroadcastDialogTitles must never appear in chooser output.
var nonBroadcastDialogTitles = []string{
	megagroupTitle,
	unrelatedBasicGroupTitle,
	unrelatedBotTitle,
	leftBroadcastTitle,
}
