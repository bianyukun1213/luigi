package telegramtest

import (
	"fmt"
	"sort"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
	"github.com/gotd/td/tgtest"
)

// RequestRecord describes one decoded read request for ordering and
// pagination assertions in tests.
type RequestRecord struct {
	Method        string
	Username      string
	ChannelID     int64
	PeerChannelID int64
	MsgID         int
	OffsetID      int
	OffsetDate    int
	AddOffset     int
	Limit         int
	MaxID         int
	MinID         int
	// Dialogs pagination fields, recorded for messages.getDialogs.
	FolderID            int
	OffsetPeerKind      string
	OffsetPeerChannelID int64
	OffsetPeerUserID    int64
	OffsetPeerChatID    int64
	// Avatar-related request facts.
	UserID       int64
	PhotoID      int64
	ThumbSize    string
	Big          bool
	PeerKind     string
	PeerID       int64
	UploadOffset int64
	UploadLimit  int
	Precise      bool
}

// HistoryConfig configures the synthetic public channel, its linked
// discussion group, history pages and scripted faults used by export tests.
// Zero values mean absent data: resolution and full-channel calls fail, and
// every history call returns an empty page.
type HistoryConfig struct {
	// ResolveResult, when non-nil, is returned verbatim by
	// contacts.resolveUsername. Otherwise ResolvedPeer/ResolvedChats/
	// ResolvedUsers build the response.
	ResolveResult *tg.ContactsResolvedPeer
	ResolvedPeer  tg.PeerClass
	ResolvedChats []tg.ChatClass
	ResolvedUsers []tg.UserClass

	// FullResult, when non-nil, is returned verbatim by channels.getFullChannel.
	// Otherwise FullChannel/FullChats/FullUsers build the response.
	FullResult  *tg.MessagesChatFull
	FullChannel *tg.ChannelFull
	FullChats   []tg.ChatClass
	FullUsers   []tg.UserClass

	// ChannelMessages is the complete visible history of the selected
	// broadcast channel. The server filters and pages it like Telegram.
	ChannelMessages []tg.MessageClass
	// DiscussionMessages is the complete visible history of the linked
	// discussion supergroup. The exporter has no reason to call getHistory on
	// it; it is modelled so tests can assert that it never does.
	DiscussionMessages []tg.MessageClass

	// Threads maps a discussion root message id to the messages that
	// messages.getReplies returns for that thread. It may include the root or
	// only comments, mirroring Telegram's real behaviour.
	Threads map[int][]tg.MessageClass
	// DiscussionRoots maps an original channel post id to its native
	// automatic-forward root id in the linked discussion group. When
	// DiscussionStart has no entry for the post, the root message is looked up
	// in Threads[rootID].
	DiscussionRoots map[int]int
	// DiscussionStart maps an original channel post id to the exact messages
	// returned by messages.getDiscussionMessage.
	DiscussionStart map[int][]tg.MessageClass
	// DiscussionErrors maps an original channel post id to an RPC error
	// returned by messages.getDiscussionMessage (for example MSG_ID_INVALID).
	DiscussionErrors map[int]*tgerr.Error

	// Users and Chats are attached to every messages.* result page.
	Users []tg.UserClass
	Chats []tg.ChatClass

	// FreshUsers and FreshChannels are returned by users.getUsers and
	// channels.getChannels for requested peer ids other than the exporter
	// account. They model authoritative non-minimal rows obtained by a
	// metadata refresh. History Users and Chats remain the fallback for ids
	// without an entry here.
	FreshUsers    []tg.UserClass
	FreshChannels []tg.ChatClass
	// FreshUserErrors and FreshChannelErrors make the refresh RPC fail when it
	// requests a matching peer id.
	FreshUserErrors    map[int64]*tgerr.Error
	FreshChannelErrors map[int64]*tgerr.Error

	// HistoryPageSize and ThreadPageSize cap the number of messages returned
	// per page even when the client asks for more. Zero means no server cap.
	HistoryPageSize int
	ThreadPageSize  int

	// UserPhotos maps a raw user id to the photos returned by
	// photos.getUserPhotos. UserPhotosResult overrides it with an exact
	// photos.Photos response (for example a PhotosPhotosSlice).
	UserPhotos       map[int64][]tg.PhotoClass
	UserPhotosResult map[int64]tg.PhotosPhotosClass
	// UserPhotoErrors maps a raw user id to the RPC error returned by
	// photos.getUserPhotos for that user.
	UserPhotoErrors map[int64]*tgerr.Error
	// PhotoFiles maps an upload.getFile avatar location to complete bytes or
	// an RPC error. UploadFile, when non-nil, resolves every upload.getFile
	// request instead.
	PhotoFiles map[AvatarFileKey]AvatarMedia
	UploadFile func(request AvatarRequest) AvatarMedia
}

// SetHistory installs the synthetic history fixture for later export calls.
func (s *Server) SetHistory(cfg HistoryConfig) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.history = &cfg
}

func (s *Server) historyConfig() *HistoryConfig {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.history
}

// AddFaults queues RPC errors for a logical method name (for example
// "messages.getHistory"). Each call consumes the next queued error.
func (s *Server) AddFaults(method string, faults ...*tgerr.Error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.faults[method] = append(s.faults[method], faults...)
}

// SetPersistentFault makes every later call of method fail with err. A nil
// error clears the persistent fault.
func (s *Server) SetPersistentFault(method string, err *tgerr.Error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err == nil {
		delete(s.persistentFaults, method)
		return
	}
	s.persistentFaults[method] = err
}

// FloodWait queues times RPC FloodWait errors of the given duration in
// seconds for method. The duration is rounded to whole seconds like
// Telegram's FLOOD_WAIT_<seconds> error.
func (s *Server) FloodWait(method string, seconds, times int) {
	for i := 0; i < times; i++ {
		s.AddFaults(method, tgerr.New(420, fmt.Sprintf("FLOOD_WAIT_%d", seconds)))
	}
}

// SetOnRequest installs a hook called at the start of every dispatched RPC.
// It runs outside the server lock, so it may inspect the server and cancel
// the client's context.
func (s *Server) SetOnRequest(hook func(method string)) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.onRequest = hook
}

// Calls returns the logical method names of every RPC attempted so far, in
// order, including attempts rejected by scripted faults.
func (s *Server) Calls() []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]string(nil), s.methodLog...)
}

// Requests returns decoded history-related request records in arrival order.
func (s *Server) Requests() []RequestRecord {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]RequestRecord(nil), s.requests...)
}

func (s *Server) recordRequest(record RequestRecord) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.requests = append(s.requests, record)
}

func (s *Server) dispatch(name string, server *tgtest.Server, req *tgtest.Request, fn func(*tgtest.Server, *tgtest.Request) error) error {
	s.mu.Lock()
	s.calls[name]++
	s.methodLog = append(s.methodLog, name)
	hook := s.onRequest
	var fault *tgerr.Error
	if queue := s.faults[name]; len(queue) > 0 {
		fault = queue[0]
		s.faults[name] = queue[1:]
	} else {
		fault = s.persistentFaults[name]
	}
	s.mu.Unlock()
	if hook != nil {
		hook(name)
	}
	if fault != nil {
		return server.SendErr(req, fault)
	}
	return fn(server, req)
}

func (s *Server) registerHistory(d *tgtest.Dispatcher) {
	handle := func(id uint32, name string, fn func(*tgtest.Server, *tgtest.Request) error) {
		d.HandleFunc(id, func(server *tgtest.Server, req *tgtest.Request) error {
			return s.dispatch(name, server, req, fn)
		})
	}

	handle(tg.ContactsResolveUsernameRequestTypeID, "contacts.resolveUsername", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.ContactsResolveUsernameRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		s.recordRequest(RequestRecord{Method: "contacts.resolveUsername", Username: r.Username})
		cfg := s.historyConfig()
		if cfg == nil {
			return server.SendErr(req, tgerr.New(400, "USERNAME_NOT_OCCUPIED"))
		}
		if cfg.ResolveResult != nil {
			return server.SendResult(req, cfg.ResolveResult)
		}
		if cfg.ResolvedPeer == nil {
			return server.SendErr(req, tgerr.New(400, "USERNAME_NOT_OCCUPIED"))
		}
		return server.SendResult(req, &tg.ContactsResolvedPeer{
			Peer:  cfg.ResolvedPeer,
			Chats: cfg.ResolvedChats,
			Users: cfg.ResolvedUsers,
		})
	})

	handle(tg.ChannelsGetFullChannelRequestTypeID, "channels.getFullChannel", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.ChannelsGetFullChannelRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		var channelID int64
		if input, ok := r.Channel.(*tg.InputChannel); ok && input != nil {
			channelID = input.ChannelID
		}
		s.recordRequest(RequestRecord{Method: "channels.getFullChannel", ChannelID: channelID})
		cfg := s.historyConfig()
		if cfg == nil {
			return server.SendErr(req, tgerr.New(400, "CHANNEL_INVALID"))
		}
		if cfg.FullResult != nil {
			return server.SendResult(req, cfg.FullResult)
		}
		if cfg.FullChannel == nil {
			return server.SendErr(req, tgerr.New(400, "CHANNEL_INVALID"))
		}
		if channelID != cfg.FullChannel.ID {
			return server.SendErr(req, tgerr.New(400, "CHANNEL_INVALID"))
		}
		return server.SendResult(req, &tg.MessagesChatFull{
			FullChat: cfg.FullChannel,
			Chats:    cfg.FullChats,
			Users:    cfg.FullUsers,
		})
	})

	handle(tg.ChannelsGetChannelsRequestTypeID, "channels.getChannels", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.ChannelsGetChannelsRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		cfg := s.historyConfig()
		chats := make([]tg.ChatClass, 0, len(r.ID))
		for _, raw := range r.ID {
			input, ok := raw.(*tg.InputChannel)
			if !ok || input == nil {
				continue
			}
			s.recordRequest(RequestRecord{Method: "channels.getChannels", ChannelID: input.ChannelID})
			if cfg == nil {
				continue
			}
			if err := cfg.FreshChannelErrors[input.ChannelID]; err != nil {
				return server.SendErr(req, err)
			}
			if channel := lookupFreshChannel(cfg.FreshChannels, cfg.Chats, input.ChannelID); channel != nil {
				chats = append(chats, channel)
			}
		}
		return server.SendResult(req, &tg.MessagesChats{Chats: chats})
	})

	handle(tg.MessagesGetHistoryRequestTypeID, "messages.getHistory", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.MessagesGetHistoryRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		record := RequestRecord{
			Method:     "messages.getHistory",
			OffsetID:   r.OffsetID,
			OffsetDate: r.OffsetDate,
			AddOffset:  r.AddOffset,
			Limit:      r.Limit,
			MaxID:      r.MaxID,
			MinID:      r.MinID,
		}
		if peer, ok := r.Peer.(*tg.InputPeerChannel); ok && peer != nil {
			record.PeerChannelID = peer.ChannelID
		}
		s.recordRequest(record)
		cfg := s.historyConfig()
		if cfg == nil {
			return server.SendErr(req, tgerr.New(400, "CHANNEL_INVALID"))
		}
		selectedID, discussionID := historyPeerIDs(cfg)
		var messages []tg.MessageClass
		pageSize := cfg.HistoryPageSize
		switch record.PeerChannelID {
		case selectedID:
			messages = cfg.ChannelMessages
		case discussionID:
			if discussionID == 0 {
				return server.SendErr(req, tgerr.New(400, "CHANNEL_INVALID"))
			}
			messages = cfg.DiscussionMessages
		default:
			return server.SendErr(req, tgerr.New(400, "CHANNEL_INVALID"))
		}
		page, count := filterAndPage(messages, r.OffsetID, r.MaxID, r.MinID, r.OffsetDate, r.Limit, pageSize)
		return server.SendResult(req, &tg.MessagesChannelMessages{
			Messages: page,
			Count:    count,
			Chats:    cfg.Chats,
			Users:    cfg.Users,
		})
	})

	handle(tg.MessagesGetRepliesRequestTypeID, "messages.getReplies", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.MessagesGetRepliesRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		record := RequestRecord{
			Method:     "messages.getReplies",
			MsgID:      r.MsgID,
			OffsetID:   r.OffsetID,
			OffsetDate: r.OffsetDate,
			AddOffset:  r.AddOffset,
			Limit:      r.Limit,
			MaxID:      r.MaxID,
			MinID:      r.MinID,
		}
		if peer, ok := r.Peer.(*tg.InputPeerChannel); ok && peer != nil {
			record.PeerChannelID = peer.ChannelID
		}
		s.recordRequest(record)
		cfg := s.historyConfig()
		if cfg == nil {
			return server.SendErr(req, tgerr.New(400, "CHANNEL_INVALID"))
		}
		_, discussionID := historyPeerIDs(cfg)
		if record.PeerChannelID != discussionID || discussionID == 0 {
			return server.SendErr(req, tgerr.New(400, "CHANNEL_INVALID"))
		}
		thread := cfg.Threads[r.MsgID]
		page, count := filterAndPage(thread, r.OffsetID, r.MaxID, r.MinID, r.OffsetDate, r.Limit, cfg.ThreadPageSize)
		return server.SendResult(req, &tg.MessagesChannelMessages{
			Messages: page,
			Count:    count,
			Chats:    cfg.Chats,
			Users:    cfg.Users,
		})
	})

	handle(tg.MessagesGetDiscussionMessageRequestTypeID, "messages.getDiscussionMessage", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.MessagesGetDiscussionMessageRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		record := RequestRecord{Method: "messages.getDiscussionMessage", MsgID: r.MsgID}
		if peer, ok := r.Peer.(*tg.InputPeerChannel); ok && peer != nil {
			record.PeerChannelID = peer.ChannelID
		}
		s.recordRequest(record)
		cfg := s.historyConfig()
		if cfg == nil {
			return server.SendErr(req, tgerr.New(400, "CHANNEL_INVALID"))
		}
		if cfg.DiscussionErrors != nil {
			if err := cfg.DiscussionErrors[r.MsgID]; err != nil {
				return server.SendErr(req, err)
			}
		}
		var messages []tg.MessageClass
		if start, ok := cfg.DiscussionStart[r.MsgID]; ok {
			messages = start
		} else if rootID := cfg.DiscussionRoots[r.MsgID]; rootID > 0 {
			for _, raw := range cfg.Threads[rootID] {
				if raw != nil && raw.GetID() == rootID {
					messages = append(messages, raw)
					break
				}
			}
		}
		return server.SendResult(req, &tg.MessagesDiscussionMessage{
			Messages: messages,
			Chats:    cfg.Chats,
			Users:    cfg.Users,
		})
	})
}

func lookupFreshChannel(fresh, fallback []tg.ChatClass, id int64) tg.ChatClass {
	for _, rows := range [][]tg.ChatClass{fresh, fallback} {
		for _, raw := range rows {
			if channel, ok := raw.(*tg.Channel); ok && channel != nil && channel.ID == id {
				return channel
			}
		}
	}
	return nil
}

func lookupFreshUser(fresh, fallback []tg.UserClass, id int64) tg.UserClass {
	for _, rows := range [][]tg.UserClass{fresh, fallback} {
		for _, raw := range rows {
			if user, ok := raw.(*tg.User); ok && user != nil && user.ID == id {
				return user
			}
		}
	}
	return nil
}

func historyPeerIDs(cfg *HistoryConfig) (selectedID, discussionID int64) {
	if cfg == nil {
		return 0, 0
	}
	if cfg.FullChannel != nil {
		selectedID = cfg.FullChannel.ID
		discussionID = cfg.FullChannel.LinkedChatID
	} else if cfg.FullResult != nil {
		if full, ok := cfg.FullResult.FullChat.(*tg.ChannelFull); ok && full != nil {
			selectedID = full.ID
			discussionID = full.LinkedChatID
		}
	}
	return selectedID, discussionID
}

func messageClassDate(raw tg.MessageClass) (int, bool) {
	switch message := raw.(type) {
	case *tg.Message:
		if message == nil {
			return 0, false
		}
		return message.Date, true
	case *tg.MessageService:
		if message == nil {
			return 0, false
		}
		return message.Date, true
	default:
		return 0, false
	}
}

// filterAndPage mimics Telegram's descending-id paging: offset_id, max_id and
// min_id are exclusive, offset_date returns messages sent strictly before it.
func filterAndPage(all []tg.MessageClass, offsetID, maxID, minID, offsetDate, limit, pageSize int) ([]tg.MessageClass, int) {
	filtered := make([]tg.MessageClass, 0, len(all))
	for _, raw := range all {
		if raw == nil {
			continue
		}
		id := raw.GetID()
		if offsetID > 0 && id >= offsetID {
			continue
		}
		if maxID > 0 && id >= maxID {
			continue
		}
		if minID > 0 && id <= minID {
			continue
		}
		if offsetDate > 0 {
			if date, ok := messageClassDate(raw); ok && date >= offsetDate {
				continue
			}
		}
		filtered = append(filtered, raw)
	}
	sort.SliceStable(filtered, func(i, j int) bool { return filtered[i].GetID() > filtered[j].GetID() })
	count := len(filtered)
	size := limit
	if size <= 0 {
		size = 100
	}
	if pageSize > 0 && size > pageSize {
		size = pageSize
	}
	if len(filtered) > size {
		filtered = filtered[:size]
	}
	return filtered, count
}
