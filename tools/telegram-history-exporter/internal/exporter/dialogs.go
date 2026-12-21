package exporter

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/gotd/td/tg"
)

const (
	mainDialogFolder        = 0
	archivedDialogFolder    = 1
	maxDialogPagesPerFolder = 1000
)

// JoinedChannel is one joined broadcast channel from the authenticated
// account's dialog list. Only presentation fields are exposed. The raw
// Telegram channel, which carries its access hash, stays unexported and is
// only ever handed back to ExportSelected in memory.
type JoinedChannel struct {
	ID       int64
	Title    string
	Username string
	channel  *tg.Channel
}

// DisplayName returns "@username" for a public channel and the channel title
// for a private channel. It never includes an access hash.
func (c JoinedChannel) DisplayName() string {
	if c.Username != "" {
		return "@" + c.Username
	}
	return c.Title
}

// DialogOptions configures joined-channel listing. Sleep and
// MaxFloodWaitRetries use the same bounded FloodWait runner as Export.
type DialogOptions struct {
	Sleep               func(ctx context.Context, d time.Duration) error
	MaxFloodWaitRetries int
}

// ListJoinedChannels returns the authenticated account's joined broadcast
// channels, both public and private, from the main and archived dialog lists.
// It makes only the read-only messages.getDialogs call. Megagroups, basic
// groups, users, bots, left channels and deleted rows are filtered out before
// any result is returned to the operator-facing chooser.
func ListJoinedChannels(ctx context.Context, active *Authorized, opts DialogOptions) ([]JoinedChannel, error) {
	if active == nil || active.Client == nil || active.User == nil {
		return nil, errors.New("the exporter account is not authorized")
	}
	sleep := opts.Sleep
	if sleep == nil {
		sleep = sleepWithContext
	}
	maxRetries := opts.MaxFloodWaitRetries
	if maxRetries <= 0 {
		maxRetries = defaultMaxFloodWaits
	}
	runner := &rpcRunner{api: active.Client.API(), sleep: sleep, maxRetries: maxRetries}
	return listJoinedChannels(ctx, runner)
}

func listJoinedChannels(ctx context.Context, runner *rpcRunner) ([]JoinedChannel, error) {
	collected := map[int64]JoinedChannel{}
	order := make([]int64, 0)
	for _, folder := range []int{mainDialogFolder, archivedDialogFolder} {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if err := listDialogFolder(ctx, runner, folder, collected, &order); err != nil {
			return nil, err
		}
	}
	channels := make([]JoinedChannel, 0, len(order))
	for _, id := range order {
		channels = append(channels, collected[id])
	}
	return channels, nil
}

func listDialogFolder(
	ctx context.Context,
	runner *rpcRunner,
	folderID int,
	collected map[int64]JoinedChannel,
	order *[]int64,
) error {
	offsetPeer := tg.InputPeerClass(&tg.InputPeerEmpty{})
	offsetID := 0
	offsetDate := 0
	seenDialogs := map[string]bool{}
	seenCursors := map[string]bool{}
	currentCursor := ""

	for page := 0; ; page++ {
		if page >= maxDialogPagesPerFolder {
			return fmt.Errorf("Telegram dialog list exceeded %d pages for folder %d", maxDialogPagesPerFolder, folderID)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		request := &tg.MessagesGetDialogsRequest{
			Limit:      historyPageLimit,
			OffsetPeer: offsetPeer,
			OffsetID:   offsetID,
			OffsetDate: offsetDate,
		}
		if folderID != mainDialogFolder {
			request.SetFolderID(folderID)
		}
		result, err := runner.dialogList(ctx, request)
		if err != nil {
			return fmt.Errorf("read the joined-channel list: %w", err)
		}
		batch, err := unpackDialogs(result)
		if err != nil {
			return fmt.Errorf("read the joined-channel list: %w", err)
		}
		pageChannels := make(map[int64]*tg.Channel)
		for _, raw := range batch.chats {
			if channel, ok := raw.(*tg.Channel); ok && channel != nil && channel.ID > 0 {
				pageChannels[channel.ID] = channel
			}
		}
		pageUsers := make(map[int64]*tg.User)
		for _, raw := range batch.users {
			if user, ok := raw.(*tg.User); ok && user != nil && user.ID > 0 {
				pageUsers[user.ID] = user
			}
		}

		newDialogs := 0
		var last *tg.Dialog
		for _, raw := range batch.dialogs {
			dialog, ok := raw.(*tg.Dialog)
			if !ok || dialog == nil || dialog.Peer == nil {
				continue
			}
			peerKey, ok := dialogPeerIdentity(dialog.Peer)
			if !ok {
				continue
			}
			if !seenDialogs[peerKey] {
				seenDialogs[peerKey] = true
				newDialogs++
			}
			last = dialog

			peer, ok := dialog.Peer.(*tg.PeerChannel)
			if !ok || peer == nil || peer.ChannelID <= 0 {
				continue
			}
			channel := pageChannels[peer.ChannelID]
			if channel == nil || channel.Min || channel.AccessHash == 0 {
				// A missing row is a deleted dialog; a min row carries no
				// usable access hash. Neither can be exported.
				continue
			}
			if !channel.Broadcast || channel.Megagroup || channel.Left {
				continue
			}
			if _, exists := collected[channel.ID]; exists {
				continue
			}
			collected[channel.ID] = JoinedChannel{
				ID:       channel.ID,
				Title:    strings.TrimSpace(channel.Title),
				Username: cleanUsername(channel.Username),
				channel:  channel,
			}
			*order = append(*order, channel.ID)
		}
		// An empty page, a page with only already-seen dialogs, or a complete
		// messages.dialogs list ends enumeration. A short slice page does not:
		// Telegram may follow it with a confirming empty page.
		if newDialogs == 0 || len(batch.dialogs) == 0 || batch.complete || last == nil {
			break
		}
		nextPeer, ok := dialogInputPeer(last.Peer, pageChannels, pageUsers)
		if !ok {
			return errors.New("Telegram returned a dialog page without metadata for the pagination peer")
		}
		topDate := dialogTopMessageDate(batch.messages, last)
		nextCursor := fmt.Sprintf("%s:%d:%d", mustDialogPeerIdentity(last.Peer), last.TopMessage, topDate)
		if nextCursor == currentCursor || seenCursors[nextCursor] {
			return errors.New("Telegram dialog list pagination did not advance")
		}
		seenCursors[nextCursor] = true
		currentCursor = nextCursor
		offsetPeer = nextPeer
		offsetID = last.TopMessage
		offsetDate = topDate
	}
	return nil
}

type dialogBatch struct {
	dialogs  []tg.DialogClass
	messages []tg.MessageClass
	chats    []tg.ChatClass
	users    []tg.UserClass
	complete bool
}

func unpackDialogs(result tg.MessagesDialogsClass) (dialogBatch, error) {
	switch value := result.(type) {
	case *tg.MessagesDialogs:
		if value == nil {
			return dialogBatch{}, errors.New("Telegram returned an empty dialog list response")
		}
		return dialogBatch{dialogs: value.Dialogs, messages: value.Messages, chats: value.Chats, users: value.Users, complete: true}, nil
	case *tg.MessagesDialogsSlice:
		if value == nil {
			return dialogBatch{}, errors.New("Telegram returned an empty dialog list response")
		}
		return dialogBatch{dialogs: value.Dialogs, messages: value.Messages, chats: value.Chats, users: value.Users}, nil
	default:
		return dialogBatch{}, fmt.Errorf("Telegram returned an unexpected dialog list response %T", result)
	}
}

func (r *rpcRunner) dialogList(ctx context.Context, req *tg.MessagesGetDialogsRequest) (tg.MessagesDialogsClass, error) {
	var result tg.MessagesDialogsClass
	err := r.do(ctx, func(ctx context.Context) error {
		var callErr error
		result, callErr = r.api.MessagesGetDialogs(ctx, req)
		return callErr
	})
	return result, err
}

func dialogPeerIdentity(peer tg.PeerClass) (string, bool) {
	switch value := peer.(type) {
	case *tg.PeerChannel:
		if value != nil && value.ChannelID > 0 {
			return fmt.Sprintf("channel:%d", value.ChannelID), true
		}
	case *tg.PeerUser:
		if value != nil && value.UserID > 0 {
			return fmt.Sprintf("user:%d", value.UserID), true
		}
	case *tg.PeerChat:
		if value != nil && value.ChatID > 0 {
			return fmt.Sprintf("chat:%d", value.ChatID), true
		}
	}
	return "", false
}

func mustDialogPeerIdentity(peer tg.PeerClass) string {
	identity, _ := dialogPeerIdentity(peer)
	return identity
}

func sameDialogPeer(left, right tg.PeerClass) bool {
	leftIdentity, ok := dialogPeerIdentity(left)
	if !ok {
		return false
	}
	rightIdentity, ok := dialogPeerIdentity(right)
	return ok && leftIdentity == rightIdentity
}

func dialogInputPeer(peer tg.PeerClass, channels map[int64]*tg.Channel, users map[int64]*tg.User) (tg.InputPeerClass, bool) {
	switch value := peer.(type) {
	case *tg.PeerChannel:
		if value == nil {
			return nil, false
		}
		channel := channels[value.ChannelID]
		if channel == nil {
			return nil, false
		}
		return &tg.InputPeerChannel{ChannelID: value.ChannelID, AccessHash: channel.AccessHash}, true
	case *tg.PeerUser:
		if value == nil {
			return nil, false
		}
		user := users[value.UserID]
		if user == nil {
			return nil, false
		}
		return &tg.InputPeerUser{UserID: value.UserID, AccessHash: user.AccessHash}, true
	case *tg.PeerChat:
		if value == nil {
			return nil, false
		}
		return &tg.InputPeerChat{ChatID: value.ChatID}, true
	default:
		return nil, false
	}
}

func dialogTopMessageDate(messages []tg.MessageClass, dialog *tg.Dialog) int {
	if dialog == nil {
		return 0
	}
	fallback := 0
	for _, raw := range messages {
		if raw == nil || raw.GetID() != dialog.TopMessage {
			continue
		}
		date, ok := messageDate(raw)
		if !ok {
			continue
		}
		switch message := raw.(type) {
		case *tg.Message:
			if message != nil && sameDialogPeer(message.PeerID, dialog.Peer) {
				return date
			}
		case *tg.MessageService:
			if message != nil && sameDialogPeer(message.PeerID, dialog.Peer) {
				return date
			}
		}
		if fallback == 0 {
			fallback = date
		}
	}
	return fallback
}
