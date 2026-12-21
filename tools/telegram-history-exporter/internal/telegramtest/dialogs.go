package telegramtest

import (
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
	"github.com/gotd/td/tgtest"
)

// DialogEntry is one synthetic row in the exporter account's dialog list.
// Chats and Users in the owning DialogConfig supply the peer metadata that
// messages.getDialogs attaches to a page; a peer without metadata models a
// deleted dialog row.
type DialogEntry struct {
	// Peer is the dialog peer: *tg.PeerChannel, *tg.PeerChat or *tg.PeerUser.
	Peer tg.PeerClass
	// TopMessageID is the dialog's latest message id and TopMessageDate its
	// Date. Both are returned as the dialog's top message in page Messages so
	// the exporter can compute Telegram's OffsetID and OffsetDate cursor.
	TopMessageID   int
	TopMessageDate int
	// FolderID is 0 for the main list and 1 for the archived list.
	FolderID int
}

// DialogConfig configures the synthetic messages.getDialogs responses.
type DialogConfig struct {
	// Dialogs are returned in the given order, newest first like Telegram.
	Dialogs []DialogEntry
	// Chats and Users are the complete metadata pool. Each page carries only
	// the chats and users referenced by that page's dialog peers.
	Chats []tg.ChatClass
	Users []tg.UserClass
	// PageSize caps the number of dialogs returned per response even when the
	// client asks for more. Zero applies no extra server cap.
	PageSize int
	// Full returns the remaining dialogs in one *tg.MessagesDialogs response
	// (a complete list) instead of *tg.MessagesDialogsSlice pages.
	Full bool
}

// SetDialogs installs the synthetic dialog list for later export calls.
func (s *Server) SetDialogs(cfg DialogConfig) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.dialogs = &cfg
}

func (s *Server) dialogsConfig() *DialogConfig {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.dialogs
}

func (s *Server) registerDialogs(d *tgtest.Dispatcher) {
	d.HandleFunc(tg.MessagesGetDialogsRequestTypeID, func(server *tgtest.Server, req *tgtest.Request) error {
		return s.dispatch("messages.getDialogs", server, req, s.handleGetDialogs)
	})
}

func (s *Server) handleGetDialogs(server *tgtest.Server, req *tgtest.Request) error {
	var r tg.MessagesGetDialogsRequest
	if err := r.Decode(req.Buf); err != nil {
		return err
	}
	folder := 0
	if value, ok := r.GetFolderID(); ok {
		folder = value
	}
	record := RequestRecord{
		Method:     "messages.getDialogs",
		FolderID:   folder,
		OffsetID:   r.OffsetID,
		OffsetDate: r.OffsetDate,
		Limit:      r.Limit,
	}
	switch peer := r.OffsetPeer.(type) {
	case *tg.InputPeerEmpty:
		record.OffsetPeerKind = "empty"
	case *tg.InputPeerSelf:
		record.OffsetPeerKind = "self"
	case *tg.InputPeerChannel:
		if peer != nil {
			record.OffsetPeerKind = "channel"
			record.OffsetPeerChannelID = peer.ChannelID
		}
	case *tg.InputPeerUser:
		if peer != nil {
			record.OffsetPeerKind = "user"
			record.OffsetPeerUserID = peer.UserID
		}
	case *tg.InputPeerChat:
		if peer != nil {
			record.OffsetPeerKind = "chat"
			record.OffsetPeerChatID = peer.ChatID
		}
	default:
		record.OffsetPeerKind = "other"
	}
	s.recordRequest(record)

	cfg := s.dialogsConfig()
	if cfg == nil {
		return server.SendResult(req, &tg.MessagesDialogsSlice{Dialogs: nil})
	}
	entries := make([]DialogEntry, 0, len(cfg.Dialogs))
	for _, entry := range cfg.Dialogs {
		if entry.Peer == nil {
			continue
		}
		if entry.FolderID == folder {
			entries = append(entries, entry)
		}
	}
	start := 0
	if !dialogOffsetIsEmpty(r.OffsetPeer) {
		found := false
		for i, entry := range entries {
			if dialogPeerMatchesOffset(entry.Peer, r.OffsetPeer) &&
				entry.TopMessageID == r.OffsetID && entry.TopMessageDate == r.OffsetDate {
				start = i + 1
				found = true
				break
			}
		}
		if !found {
			return server.SendErr(req, tgerr.New(400, "OFFSET_PEER_INVALID"))
		}
	}
	if start > len(entries) {
		start = len(entries)
	}
	remaining := entries[start:]
	size := r.Limit
	if size <= 0 {
		size = 100
	}
	if cfg.PageSize > 0 && size > cfg.PageSize {
		size = cfg.PageSize
	}
	limit := size
	if cfg.Full {
		limit = len(remaining)
	}
	if limit > len(remaining) {
		limit = len(remaining)
	}
	pageEntries := remaining[:limit]
	dialogs := make([]tg.DialogClass, 0, len(pageEntries))
	messages := make([]tg.MessageClass, 0, len(pageEntries))
	pageChats := make([]tg.ChatClass, 0)
	pageUsers := make([]tg.UserClass, 0)
	seenChats := map[int64]bool{}
	seenUsers := map[int64]bool{}
	for _, entry := range pageEntries {
		dialog := &tg.Dialog{Peer: entry.Peer, TopMessage: entry.TopMessageID}
		dialog.SetFlags()
		dialogs = append(dialogs, dialog)
		if entry.TopMessageID > 0 {
			message := &tg.Message{ID: entry.TopMessageID, Date: entry.TopMessageDate, PeerID: entry.Peer}
			message.SetFlags()
			messages = append(messages, message)
		}
		chat, user := dialogPeerMetadata(entry.Peer, cfg)
		if chat != nil && !seenChats[chat.GetID()] {
			seenChats[chat.GetID()] = true
			pageChats = append(pageChats, chat)
		}
		if user != nil && !seenUsers[user.GetID()] {
			seenUsers[user.GetID()] = true
			pageUsers = append(pageUsers, user)
		}
	}
	if cfg.Full {
		return server.SendResult(req, &tg.MessagesDialogs{
			Dialogs:  dialogs,
			Messages: messages,
			Chats:    pageChats,
			Users:    pageUsers,
		})
	}
	return server.SendResult(req, &tg.MessagesDialogsSlice{
		Count:    len(entries),
		Dialogs:  dialogs,
		Messages: messages,
		Chats:    pageChats,
		Users:    pageUsers,
	})
}

func dialogOffsetIsEmpty(peer tg.InputPeerClass) bool {
	if peer == nil {
		return true
	}
	switch peer.(type) {
	case *tg.InputPeerEmpty:
		return true
	case *tg.InputPeerSelf:
		return true
	default:
		return false
	}
}

func dialogPeerMatchesOffset(peer tg.PeerClass, offset tg.InputPeerClass) bool {
	kind, id, ok := dialogPeerID(peer)
	if !ok {
		return false
	}
	switch value := offset.(type) {
	case *tg.InputPeerChannel:
		return value != nil && kind == "channel" && value.ChannelID == id
	case *tg.InputPeerUser:
		return value != nil && kind == "user" && value.UserID == id
	case *tg.InputPeerChat:
		return value != nil && kind == "chat" && value.ChatID == id
	default:
		return false
	}
}

// dialogPeerID returns the raw id of a dialog peer and a kind discriminator.
func dialogPeerID(peer tg.PeerClass) (kind string, id int64, ok bool) {
	switch value := peer.(type) {
	case *tg.PeerChannel:
		if value != nil && value.ChannelID > 0 {
			return "channel", value.ChannelID, true
		}
	case *tg.PeerChat:
		if value != nil && value.ChatID > 0 {
			return "chat", value.ChatID, true
		}
	case *tg.PeerUser:
		if value != nil && value.UserID > 0 {
			return "user", value.UserID, true
		}
	}
	return "", 0, false
}

// dialogPeerMetadata finds the chat or user row describing a dialog peer in
// the configured metadata pool.
func dialogPeerMetadata(peer tg.PeerClass, cfg *DialogConfig) (tg.ChatClass, *tg.User) {
	kind, id, ok := dialogPeerID(peer)
	if !ok {
		return nil, nil
	}
	switch kind {
	case "channel":
		for _, raw := range cfg.Chats {
			if channel, ok := raw.(*tg.Channel); ok && channel != nil && channel.ID == id {
				return channel, nil
			}
		}
	case "chat":
		for _, raw := range cfg.Chats {
			if chat, ok := raw.(*tg.Chat); ok && chat != nil && chat.ID == id {
				return chat, nil
			}
		}
	case "user":
		for _, raw := range cfg.Users {
			if user, ok := raw.(*tg.User); ok && user != nil && user.ID == id {
				return nil, user
			}
		}
	}
	return nil, nil
}
