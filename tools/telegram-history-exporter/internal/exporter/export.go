package exporter

import (
	"context"
	"errors"
	"fmt"
	"math"
	"net/url"
	"sort"
	"strings"
	"time"

	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/bundle"
)

const (
	historyPageLimit     = 100
	defaultMaxFloodWaits = 3
)

// ExportOptions configures one broadcast-channel history export, selected
// either by the public ChannelSelector or by ExportSelected.
type ExportOptions struct {
	// ChannelSelector is an @username or a public t.me/<username> link.
	ChannelSelector string
	Since           *int64
	Until           *int64
	MinPostID       *int64
	MaxPostID       *int64
	// Now and Sleep are injectable for deterministic tests. A nil Now uses
	// time.Now; a nil Sleep waits with a context-aware timer.
	Now                 func() time.Time
	Sleep               func(ctx context.Context, d time.Duration) error
	MaxFloodWaitRetries int
	// Limits optionally tightens the bundle budgets; zero fields use the v1
	// contract defaults.
	Limits bundle.Limits
}

// Export reads the selected public channel, its linked discussion group and
// the complete current threads of qualifying posts, returning a validated
// manifest. It performs read-only MTProto calls.
func Export(ctx context.Context, active *Authorized, opts ExportOptions) (*bundle.Manifest, error) {
	if active == nil || active.Client == nil || active.User == nil {
		return nil, errors.New("the exporter account is not authorized")
	}
	username, err := NormalizeChannelSelector(opts.ChannelSelector)
	if err != nil {
		return nil, err
	}
	if err := validateExportOptions(opts); err != nil {
		return nil, err
	}
	runner, now := newExportRuntime(active, opts)
	meta := newMetadata()
	meta.addUser(active.User)

	channel, err := resolveChannel(ctx, runner, meta, username)
	if err != nil {
		return nil, err
	}
	return exportSelectedChannel(ctx, active, runner, meta, now, channel, opts)
}

// ExportSelected reads a joined broadcast channel previously returned by
// ListJoinedChannels. Selection uses the raw channel metadata captured from
// the dialog list (including its access hash) instead of resolving a public
// username, so private broadcast channels follow the same export pipeline as
// public --channel selections.
func ExportSelected(ctx context.Context, active *Authorized, selected *JoinedChannel, opts ExportOptions) (*bundle.Manifest, error) {
	if active == nil || active.Client == nil || active.User == nil {
		return nil, errors.New("the exporter account is not authorized")
	}
	if selected == nil || selected.channel == nil || selected.channel.ID <= 0 {
		return nil, errors.New("no joined broadcast channel was selected")
	}
	if !selected.channel.Broadcast || selected.channel.Megagroup || selected.channel.Left {
		return nil, errors.New("the selected dialog is not a joined broadcast channel")
	}
	if err := validateExportOptions(opts); err != nil {
		return nil, err
	}
	runner, now := newExportRuntime(active, opts)
	meta := newMetadata()
	meta.addUser(active.User)
	meta.addChats([]tg.ChatClass{selected.channel})
	return exportSelectedChannel(ctx, active, runner, meta, now, selected.channel, opts)
}

func newExportRuntime(active *Authorized, opts ExportOptions) (*rpcRunner, func() time.Time) {
	sleep := opts.Sleep
	if sleep == nil {
		sleep = sleepWithContext
	}
	maxRetries := opts.MaxFloodWaitRetries
	if maxRetries <= 0 {
		maxRetries = defaultMaxFloodWaits
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	return &rpcRunner{api: active.Client.API(), sleep: sleep, maxRetries: maxRetries}, now
}

func exportSelectedChannel(
	ctx context.Context,
	active *Authorized,
	runner *rpcRunner,
	meta *metadata,
	now func() time.Time,
	channel *tg.Channel,
	opts ExportOptions,
) (*bundle.Manifest, error) {
	full, channel, err := fetchFullChannel(ctx, runner, meta, channel)
	if err != nil {
		return nil, err
	}
	var linked *tg.Channel
	var discussion *bundle.Discussion
	if full.LinkedChatID > 0 {
		linked = meta.channels[full.LinkedChatID]
		if linked == nil {
			return nil, errors.New("Telegram did not return metadata for the linked discussion group")
		}
		linkedRef, err := classifyChannelPeer(linked)
		if err != nil {
			return nil, fmt.Errorf("linked discussion group: %w", err)
		}
		if linkedRef != bundle.SupergroupRef(linked.ID) {
			return nil, errors.New("the linked discussion chat is not a supergroup")
		}
		discussion = &bundle.Discussion{
			Peer: bundle.SupergroupRef(linked.ID),
		}
		if title := strings.TrimSpace(linked.Title); title != "" {
			discussion.Title = title
		}
		if name := cleanUsername(linked.Username); name != "" {
			discussion.Username = name
		}
	} else if full.LinkedChatID < 0 {
		return nil, errors.New("Telegram returned an invalid linked discussion id")
	}

	candidates, err := fetchChannelHistory(ctx, runner, meta, channel, opts)
	if err != nil {
		return nil, err
	}

	manifest := bundle.NewManifest()
	manifest.ExporterAccount = peerFromUser(active.User)
	manifest.Channel, err = peerFromChannel(channel)
	if err != nil {
		return nil, err
	}
	manifest.Discussion = discussion
	manifest.Range.Requested = opts.requestedRange()

	usedSenders := map[string]bool{}
	if linked != nil {
		for _, post := range candidates {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			postValue, thread, ok, err := exportThread(ctx, runner, meta, channel, linked, post)
			if err != nil {
				return nil, err
			}
			if !ok {
				continue
			}
			for _, message := range thread.Messages {
				usedSenders[message.SenderRef] = true
			}
			manifest.Posts = append(manifest.Posts, postValue)
			manifest.Threads = append(manifest.Threads, thread)
		}
	}
	sort.Slice(manifest.Posts, func(i, j int) bool { return manifest.Posts[i].ID < manifest.Posts[j].ID })
	sort.Slice(manifest.Threads, func(i, j int) bool { return manifest.Threads[i].PostID < manifest.Threads[j].PostID })
	if err := refreshMinimalSenders(ctx, runner, meta, usedSenders); err != nil {
		return nil, err
	}
	manifest.Authors, err = buildAuthors(meta, usedSenders)
	if err != nil {
		return nil, err
	}
	manifest.AvatarFiles, err = acquireAvatars(ctx, runner, meta, manifest.Authors, opts.Limits)
	if err != nil {
		return nil, err
	}
	manifest.Range.Coverage = bundle.ComputeCoverage(manifest.Posts)
	manifest.ExportedAt = now().Unix()
	if err := bundle.Validate(manifest); err != nil {
		return nil, fmt.Errorf("exported manifest failed contract validation: %w", err)
	}
	return manifest, nil
}

func validateExportOptions(opts ExportOptions) error {
	for _, violation := range opts.requestedRange().Violations() {
		switch violation.Kind {
		case bundle.RangeTimeInvalid:
			return fmt.Errorf("%s must be a Unix timestamp between 0 and %d", violation.Field, bundle.MaxSafeInteger)
		case bundle.RangePostIDInvalid:
			return fmt.Errorf("%s must be between 1 and %d", violation.Field, bundle.MaxSafeInteger)
		case bundle.RangeSinceAfterUntil:
			return errors.New("--since must not be later than --until")
		case bundle.RangeMinAfterMax:
			return errors.New("--min-post-id must not be greater than --max-post-id")
		}
	}
	return nil
}

func (o ExportOptions) requestedRange() bundle.RequestedRange {
	return bundle.RequestedRange{
		Since:     cloneInt64(o.Since),
		Until:     cloneInt64(o.Until),
		MinPostID: cloneInt64(o.MinPostID),
		MaxPostID: cloneInt64(o.MaxPostID),
	}
}

func sleepWithContext(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return ctx.Err()
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}

type rpcRunner struct {
	api        *tg.Client
	sleep      func(context.Context, time.Duration) error
	maxRetries int
}

func (r *rpcRunner) do(ctx context.Context, call func(context.Context) error) error {
	waits := 0
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		err := call(ctx)
		if err == nil {
			return nil
		}
		wait, ok := tgerr.AsFloodWait(err)
		if !ok {
			return err
		}
		if waits >= r.maxRetries {
			return fmt.Errorf("Telegram rate limit persisted after %d retries (FloodWait %s)", r.maxRetries, wait)
		}
		waits++
		if sleepErr := r.sleep(ctx, wait); sleepErr != nil {
			return fmt.Errorf("wait for Telegram FloodWait: %w", sleepErr)
		}
	}
}

func (r *rpcRunner) resolveUsername(ctx context.Context, username string) (*tg.ContactsResolvedPeer, error) {
	var result *tg.ContactsResolvedPeer
	err := r.do(ctx, func(ctx context.Context) error {
		var callErr error
		result, callErr = r.api.ContactsResolveUsername(ctx, &tg.ContactsResolveUsernameRequest{Username: username})
		return callErr
	})
	return result, err
}

func (r *rpcRunner) fullChannel(ctx context.Context, channel tg.InputChannelClass) (*tg.MessagesChatFull, error) {
	var result *tg.MessagesChatFull
	err := r.do(ctx, func(ctx context.Context) error {
		var callErr error
		result, callErr = r.api.ChannelsGetFullChannel(ctx, channel)
		return callErr
	})
	return result, err
}

func (r *rpcRunner) history(ctx context.Context, req *tg.MessagesGetHistoryRequest) (tg.MessagesMessagesClass, error) {
	var result tg.MessagesMessagesClass
	err := r.do(ctx, func(ctx context.Context) error {
		var callErr error
		result, callErr = r.api.MessagesGetHistory(ctx, req)
		return callErr
	})
	return result, err
}

func (r *rpcRunner) replies(ctx context.Context, req *tg.MessagesGetRepliesRequest) (tg.MessagesMessagesClass, error) {
	var result tg.MessagesMessagesClass
	err := r.do(ctx, func(ctx context.Context) error {
		var callErr error
		result, callErr = r.api.MessagesGetReplies(ctx, req)
		return callErr
	})
	return result, err
}

func (r *rpcRunner) discussionMessage(ctx context.Context, req *tg.MessagesGetDiscussionMessageRequest) (*tg.MessagesDiscussionMessage, error) {
	var result *tg.MessagesDiscussionMessage
	err := r.do(ctx, func(ctx context.Context) error {
		var callErr error
		result, callErr = r.api.MessagesGetDiscussionMessage(ctx, req)
		return callErr
	})
	return result, err
}

// metadata collects Users and Chats returned by every RPC so effective
// senders and author profiles can be resolved without guessing identities.
type metadata struct {
	users    map[int64]*tg.User
	channels map[int64]*tg.Channel
	chats    map[int64]*tg.Chat
	// avatarUnavailable records effective sender refs whose minimal metadata
	// could not be refreshed into authoritative portrait facts.
	avatarUnavailable map[string]bool
}

func newMetadata() *metadata {
	return &metadata{
		users:             map[int64]*tg.User{},
		channels:          map[int64]*tg.Channel{},
		chats:             map[int64]*tg.Chat{},
		avatarUnavailable: map[string]bool{},
	}
}

func (m *metadata) markAvatarUnavailable(ref string) {
	if m.avatarUnavailable == nil {
		m.avatarUnavailable = map[string]bool{}
	}
	m.avatarUnavailable[ref] = true
}

func (m *metadata) avatarForcedUnavailable(ref string) bool {
	return m.avatarUnavailable[ref]
}

func (m *metadata) addUsers(users []tg.UserClass) {
	for _, raw := range users {
		user, ok := raw.(*tg.User)
		if !ok || user == nil || user.ID <= 0 {
			continue
		}
		// Store a private copy so untrusted minimal photo facts can be cleared
		// without mutating shared fixture or decoded RPC rows.
		incoming := *user
		if incoming.Min && !incoming.ApplyMinPhoto {
			incoming.Photo = &tg.UserProfilePhotoEmpty{}
		}
		existing := m.users[user.ID]
		if existing == nil {
			m.users[user.ID] = &incoming
			continue
		}
		// A non-min row is authoritative over a minimal row, including an
		// explicit empty photo. Never backfill its photo from min metadata.
		if existing.Min && !incoming.Min {
			m.users[user.ID] = &incoming
			continue
		}
		switch {
		case !incoming.Min:
			// Both rows are authoritative; a missing photo on the existing
			// non-min row may be filled by the newer non-min row.
			if !hasUserPhotoValue(existing.Photo) && hasUserPhotoValue(incoming.Photo) {
				existing.Photo = incoming.Photo
			}
		case existing.Min && incoming.ApplyMinPhoto:
			// A min user may supply its photo only with ApplyMinPhoto set,
			// and only while no non-min row has become authoritative.
			existing.Photo = incoming.Photo
		}
		if existing.FirstName == "" {
			existing.FirstName = incoming.FirstName
		}
		if existing.LastName == "" {
			existing.LastName = incoming.LastName
		}
		if existing.Username == "" {
			existing.Username = incoming.Username
		}
		existing.Bot = existing.Bot || incoming.Bot
	}
}

func (m *metadata) addUser(user *tg.User) {
	if user != nil {
		m.addUsers([]tg.UserClass{user})
	}
}

func (m *metadata) addChats(chats []tg.ChatClass) {
	for _, raw := range chats {
		switch chat := raw.(type) {
		case *tg.Channel:
			if chat == nil || chat.ID <= 0 {
				continue
			}
			incoming := *chat
			if incoming.Min {
				// A min channel row has no apply-min-photo signal, so its
				// photo can never be treated as authoritative.
				incoming.Photo = &tg.ChatPhotoEmpty{}
			}
			existing := m.channels[chat.ID]
			if existing == nil {
				m.channels[chat.ID] = &incoming
				continue
			}
			// A non-min channel row is authoritative over a minimal one,
			// including an explicit empty photo: never backfill from min data.
			if existing.Min && !incoming.Min {
				m.channels[chat.ID] = &incoming
				continue
			}
			if !incoming.Min && !hasChatPhotoValue(existing.Photo) && hasChatPhotoValue(incoming.Photo) {
				existing.Photo = incoming.Photo
			}
			if existing.Title == "" {
				existing.Title = incoming.Title
			}
			if existing.Username == "" {
				existing.Username = incoming.Username
			}
			if !incoming.Min {
				existing.Broadcast = existing.Broadcast || incoming.Broadcast
				existing.Megagroup = existing.Megagroup || incoming.Megagroup
				if incoming.AccessHash != 0 {
					existing.AccessHash = incoming.AccessHash
				}
			}
		case *tg.Chat:
			if chat == nil || chat.ID <= 0 {
				continue
			}
			existing := m.chats[chat.ID]
			if existing == nil {
				m.chats[chat.ID] = chat
				continue
			}
			if !hasChatPhotoValue(existing.Photo) && hasChatPhotoValue(chat.Photo) {
				existing.Photo = chat.Photo
			}
			if existing.Title == "" {
				existing.Title = chat.Title
			}
		}
	}
}

func hasUserPhotoValue(photo tg.UserProfilePhotoClass) bool {
	value, ok := photo.(*tg.UserProfilePhoto)
	return ok && value != nil && value.PhotoID > 0
}

func hasChatPhotoValue(photo tg.ChatPhotoClass) bool {
	value, ok := photo.(*tg.ChatPhoto)
	return ok && value != nil && value.PhotoID > 0
}

func resolveChannel(ctx context.Context, runner *rpcRunner, meta *metadata, username string) (*tg.Channel, error) {
	resolved, err := runner.resolveUsername(ctx, username)
	if err != nil {
		return nil, fmt.Errorf("resolve public channel @%s: %w", username, err)
	}
	if resolved == nil {
		return nil, fmt.Errorf("Telegram returned no result for @%s", username)
	}
	meta.addChats(resolved.Chats)
	meta.addUsers(resolved.Users)
	peer, ok := resolved.Peer.(*tg.PeerChannel)
	if !ok || peer == nil || peer.ChannelID <= 0 {
		return nil, fmt.Errorf("@%s does not identify a broadcast channel", username)
	}
	channel := meta.channels[peer.ChannelID]
	if channel == nil {
		return nil, fmt.Errorf("Telegram returned no metadata for @%s", username)
	}
	if !channel.Broadcast || channel.Megagroup {
		return nil, fmt.Errorf("@%s is not a broadcast channel", username)
	}
	return channel, nil
}

func fetchFullChannel(ctx context.Context, runner *rpcRunner, meta *metadata, channel *tg.Channel) (*tg.ChannelFull, *tg.Channel, error) {
	result, err := runner.fullChannel(ctx, &tg.InputChannel{ChannelID: channel.ID, AccessHash: channel.AccessHash})
	if err != nil {
		return nil, nil, fmt.Errorf("read full channel metadata: %w", err)
	}
	if result == nil {
		return nil, nil, errors.New("Telegram returned no full channel metadata")
	}
	meta.addChats(result.Chats)
	meta.addUsers(result.Users)
	full, ok := result.FullChat.(*tg.ChannelFull)
	if !ok || full == nil {
		return nil, nil, errors.New("Telegram returned no full metadata for the selected broadcast channel")
	}
	if updated := meta.channels[channel.ID]; updated != nil && !updated.Min && updated.AccessHash != 0 {
		channel = updated
	}
	return full, channel, nil
}

type messageBatch struct {
	messages []tg.MessageClass
	users    []tg.UserClass
	chats    []tg.ChatClass
	complete bool
}

func unpackMessages(result tg.MessagesMessagesClass) (messageBatch, error) {
	switch value := result.(type) {
	case *tg.MessagesMessages:
		if value == nil {
			return messageBatch{}, errors.New("Telegram returned an empty messages response")
		}
		return messageBatch{messages: value.Messages, users: value.Users, chats: value.Chats, complete: true}, nil
	case *tg.MessagesMessagesSlice:
		if value == nil {
			return messageBatch{}, errors.New("Telegram returned an empty messages response")
		}
		return messageBatch{messages: value.Messages, users: value.Users, chats: value.Chats}, nil
	case *tg.MessagesChannelMessages:
		if value == nil {
			return messageBatch{}, errors.New("Telegram returned an empty messages response")
		}
		return messageBatch{messages: value.Messages, users: value.Users, chats: value.Chats}, nil
	default:
		return messageBatch{}, fmt.Errorf("Telegram returned an unexpected messages response %T", result)
	}
}

func fetchChannelHistory(ctx context.Context, runner *rpcRunner, meta *metadata, channel *tg.Channel, opts ExportOptions) ([]*tg.Message, error) {
	peer := &tg.InputPeerChannel{ChannelID: channel.ID, AccessHash: channel.AccessHash}
	requested := opts.requestedRange()
	candidates := map[int]*tg.Message{}
	cursor := 0
	seen := map[int]bool{}
	const maxTLInt = math.MaxInt32

	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		request := &tg.MessagesGetHistoryRequest{
			Peer:     peer,
			OffsetID: cursor,
			Limit:    historyPageLimit,
		}
		if opts.MaxPostID != nil && *opts.MaxPostID < maxTLInt {
			request.MaxID = int(*opts.MaxPostID) + 1
		}
		if opts.MinPostID != nil && *opts.MinPostID > 1 && *opts.MinPostID-1 <= maxTLInt {
			request.MinID = int(*opts.MinPostID) - 1
		}
		if opts.Until != nil && *opts.Until < maxTLInt {
			request.OffsetDate = int(*opts.Until) + 1
		}
		result, err := runner.history(ctx, request)
		if err != nil {
			return nil, fmt.Errorf("read channel history: %w", err)
		}
		batch, err := unpackMessages(result)
		if err != nil {
			return nil, fmt.Errorf("read channel history: %w", err)
		}
		meta.addChats(batch.chats)
		meta.addUsers(batch.users)
		if len(batch.messages) == 0 {
			break
		}
		pageMinID := 0
		pageMinDate := 0
		hasDate := false
		for _, raw := range batch.messages {
			if raw == nil {
				continue
			}
			id := raw.GetID()
			if id > 0 && (pageMinID == 0 || id < pageMinID) {
				pageMinID = id
			}
			if date, ok := messageDate(raw); ok {
				if !hasDate || date < pageMinDate {
					pageMinDate = date
					hasDate = true
				}
			}
			message, ok := raw.(*tg.Message)
			if !ok || message == nil {
				continue
			}
			// Only original broadcast-channel posts are candidates; regular
			// non-post or service/empty records from the channel peer stay out.
			if !message.Post {
				continue
			}
			if requested.Contains(int64(message.ID), int64(message.Date)) {
				candidates[message.ID] = message
			}
		}
		if pageMinID == 0 {
			break
		}
		if cursor != 0 && pageMinID >= cursor {
			return nil, fmt.Errorf("channel history pagination did not advance (cursor %d, page minimum %d)", cursor, pageMinID)
		}
		if seen[pageMinID] {
			return nil, fmt.Errorf("channel history pagination loop detected at cursor %d", pageMinID)
		}
		seen[pageMinID] = true
		cursor = pageMinID
		if batch.complete {
			break
		}
		if opts.Since != nil && hasDate && int64(pageMinDate) < *opts.Since {
			break
		}
		if opts.MinPostID != nil && int64(pageMinID) <= *opts.MinPostID {
			break
		}
	}

	posts := make([]*tg.Message, 0, len(candidates))
	for _, message := range candidates {
		posts = append(posts, message)
	}
	sort.Slice(posts, func(i, j int) bool { return posts[i].ID < posts[j].ID })
	return posts, nil
}

func messageDate(raw tg.MessageClass) (int, bool) {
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

func exportThread(
	ctx context.Context,
	runner *rpcRunner,
	meta *metadata,
	channel *tg.Channel,
	linked *tg.Channel,
	post *tg.Message,
) (bundle.Post, bundle.Thread, bool, error) {
	var zeroPost bundle.Post
	var zeroThread bundle.Thread

	discussion, err := runner.discussionMessage(ctx, &tg.MessagesGetDiscussionMessageRequest{
		Peer:  &tg.InputPeerChannel{ChannelID: channel.ID, AccessHash: channel.AccessHash},
		MsgID: post.ID,
	})
	if err != nil {
		// Telegram answers MSG_ID_INVALID for a valid channel post that has no
		// comment thread. That is an absent thread, not a failed export.
		if tgerr.Is(err, "MSG_ID_INVALID") {
			return zeroPost, zeroThread, false, nil
		}
		return zeroPost, zeroThread, false, fmt.Errorf("discover the discussion thread for post %d: %w", post.ID, err)
	}
	if discussion == nil {
		return zeroPost, zeroThread, false, nil
	}
	meta.addChats(discussion.Chats)
	meta.addUsers(discussion.Users)

	root := chooseNativeRoot(discussion.Messages, post.ID, channel, linked, meta)
	if root == nil {
		return zeroPost, zeroThread, false, nil
	}
	channelRef := bundle.ChannelRef(channel.ID)
	rootSender, err := senderRef(root, meta, channel.ID)
	if err != nil {
		return zeroPost, zeroThread, false, fmt.Errorf("resolve automatic-forward root sender for post %d: %w", post.ID, err)
	}
	if rootSender != channelRef {
		return zeroPost, zeroThread, false, fmt.Errorf("automatic-forward root for post %d is not sent by the selected channel", post.ID)
	}
	if replyToMsgID(root) != 0 {
		return zeroPost, zeroThread, false, fmt.Errorf("automatic-forward root for post %d has a reply target", post.ID)
	}

	comments, err := fetchThreadComments(ctx, runner, meta, linked, root.ID)
	if err != nil {
		return zeroPost, zeroThread, false, err
	}
	byID := make(map[int]*tg.Message, len(comments)+1)
	for _, message := range comments {
		if _, exists := byID[message.ID]; !exists {
			byID[message.ID] = message
		}
	}
	// messages.getReplies returns the current comment thread; Telegram may
	// omit the root there, so always merge the native root returned for this
	// post. When both carry the root, the native discussion message wins.
	byID[root.ID] = root

	ids := make([]int, 0, len(byID))
	for id := range byID {
		ids = append(ids, id)
	}
	sort.Ints(ids)

	accepted := make([]*tg.Message, 0, len(ids))
	acceptedIDs := map[int]bool{}
	for _, id := range ids {
		message := byID[id]
		if id == root.ID {
			if acceptedIDs[id] {
				continue
			}
			acceptedIDs[id] = true
			accepted = append(accepted, message)
			continue
		}
		parent := replyToMsgID(message)
		if parent <= 0 || parent >= id {
			continue
		}
		if topID := replyToTopID(message); topID > 0 && topID != root.ID {
			continue
		}
		if !acceptedIDs[parent] {
			continue
		}
		acceptedIDs[id] = true
		accepted = append(accepted, message)
	}
	if !acceptedIDs[root.ID] || len(accepted) < 2 {
		return zeroPost, zeroThread, false, nil
	}

	postValue, err := ConvertPost(post)
	if err != nil {
		return zeroPost, zeroThread, false, fmt.Errorf("convert original post %d: %w", post.ID, err)
	}
	thread := bundle.Thread{
		PostID:        int64(post.ID),
		RootMessageID: int64(root.ID),
		Messages:      make([]bundle.ThreadMessage, 0, len(accepted)),
	}
	for _, message := range accepted {
		ref, err := senderRef(message, meta, channel.ID)
		if err != nil {
			return zeroPost, zeroThread, false, fmt.Errorf("resolve sender for discussion message %d: %w", message.ID, err)
		}
		threadMessage, err := convertThreadMessage(message, int64(root.ID), ref)
		if err != nil {
			return zeroPost, zeroThread, false, fmt.Errorf("convert discussion message %d: %w", message.ID, err)
		}
		thread.Messages = append(thread.Messages, threadMessage)
	}
	return postValue, thread, true, nil
}

func chooseNativeRoot(messages []tg.MessageClass, postID int, channel *tg.Channel, linked *tg.Channel, meta *metadata) *tg.Message {
	var best *tg.Message
	channelRef := bundle.ChannelRef(channel.ID)
	for _, raw := range messages {
		message, ok := raw.(*tg.Message)
		if !ok || message == nil {
			continue
		}
		if peer, ok := message.PeerID.(*tg.PeerChannel); ok {
			if peer == nil || peer.ChannelID != linked.ID {
				continue
			}
		} else if message.PeerID != nil {
			continue
		}
		if replyToMsgID(message) != 0 {
			continue
		}
		if message.FwdFrom.ChannelPost != postID {
			continue
		}
		ref, err := senderRef(message, meta, channel.ID)
		if err != nil || ref != channelRef {
			continue
		}
		if best == nil || message.ID < best.ID {
			best = message
		}
	}
	return best
}

func fetchThreadComments(ctx context.Context, runner *rpcRunner, meta *metadata, linked *tg.Channel, rootID int) ([]*tg.Message, error) {
	peer := &tg.InputPeerChannel{ChannelID: linked.ID, AccessHash: linked.AccessHash}
	comments := map[int]*tg.Message{}
	cursor := 0
	seen := map[int]bool{}
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		result, err := runner.replies(ctx, &tg.MessagesGetRepliesRequest{
			Peer:     peer,
			MsgID:    rootID,
			OffsetID: cursor,
			Limit:    historyPageLimit,
		})
		if err != nil {
			return nil, fmt.Errorf("read discussion thread %d: %w", rootID, err)
		}
		batch, err := unpackMessages(result)
		if err != nil {
			return nil, fmt.Errorf("read discussion thread %d: %w", rootID, err)
		}
		meta.addChats(batch.chats)
		meta.addUsers(batch.users)
		if len(batch.messages) == 0 {
			break
		}
		pageMinID := 0
		for _, raw := range batch.messages {
			if raw == nil {
				continue
			}
			id := raw.GetID()
			if id > 0 && (pageMinID == 0 || id < pageMinID) {
				pageMinID = id
			}
			message, ok := raw.(*tg.Message)
			if ok && message != nil {
				if _, exists := comments[message.ID]; !exists {
					comments[message.ID] = message
				}
			}
		}
		if pageMinID == 0 {
			break
		}
		if cursor != 0 && pageMinID >= cursor {
			return nil, fmt.Errorf("discussion thread %d pagination did not advance (cursor %d, page minimum %d)", rootID, cursor, pageMinID)
		}
		if seen[pageMinID] {
			return nil, fmt.Errorf("discussion thread %d pagination loop detected at cursor %d", rootID, pageMinID)
		}
		seen[pageMinID] = true
		cursor = pageMinID
		if batch.complete {
			break
		}
	}
	ordered := make([]*tg.Message, 0, len(comments))
	for _, message := range comments {
		ordered = append(ordered, message)
	}
	sort.Slice(ordered, func(i, j int) bool { return ordered[i].ID < ordered[j].ID })
	return ordered, nil
}

func replyHeader(message *tg.Message) *tg.MessageReplyHeader {
	if message == nil {
		return nil
	}
	header, ok := message.ReplyTo.(*tg.MessageReplyHeader)
	if !ok {
		return nil
	}
	return header
}

func replyToMsgID(message *tg.Message) int {
	if header := replyHeader(message); header != nil {
		if value, ok := header.GetReplyToMsgID(); ok {
			return value
		}
	}
	return 0
}

func replyToTopID(message *tg.Message) int {
	if header := replyHeader(message); header != nil {
		if value, ok := header.GetReplyToTopID(); ok {
			return value
		}
	}
	return 0
}

func senderRef(message *tg.Message, meta *metadata, selectedChannelID int64) (string, error) {
	if message == nil {
		return "", errors.New("missing message")
	}
	switch peer := message.FromID.(type) {
	case *tg.PeerUser:
		if peer == nil || peer.UserID <= 0 {
			return "", fmt.Errorf("message %d has an invalid user sender", message.ID)
		}
		return bundle.UserRef(peer.UserID), nil
	case *tg.PeerChannel:
		if peer == nil || peer.ChannelID <= 0 {
			return "", fmt.Errorf("message %d has an invalid channel sender", message.ID)
		}
		if peer.ChannelID == selectedChannelID {
			return bundle.ChannelRef(peer.ChannelID), nil
		}
		channel := meta.channels[peer.ChannelID]
		if channel == nil {
			return "", fmt.Errorf("Telegram returned no metadata for the channel sender of message %d", message.ID)
		}
		ref, err := classifyChannelPeer(channel)
		if err != nil {
			return "", fmt.Errorf("sender of message %d: %w", message.ID, err)
		}
		return ref, nil
	case *tg.PeerChat:
		if peer == nil || peer.ChatID <= 0 {
			return "", fmt.Errorf("message %d has an invalid chat sender", message.ID)
		}
		return bundle.BasicGroupRef(peer.ChatID), nil
	case nil:
		return "", fmt.Errorf("message %d has no effective sender", message.ID)
	default:
		return "", fmt.Errorf("message %d has an unsupported effective sender %T", message.ID, message.FromID)
	}
}

func buildAuthors(meta *metadata, used map[string]bool) (map[string]bundle.Author, error) {
	authors := make(map[string]bundle.Author, len(used))
	for ref := range used {
		author := bundle.Author{Avatar: bundle.Avatar{State: bundle.AvatarStateUnavailable}}
		kind, id, ok := parseSenderRef(ref)
		if kind == senderUnknown {
			return nil, fmt.Errorf("unsupported sender reference %q", ref)
		}
		if !ok {
			return nil, fmt.Errorf("invalid %s sender reference %q", senderKindLabel(kind), ref)
		}
		switch kind {
		case senderUser:
			user := meta.users[id]
			if user == nil {
				return nil, fmt.Errorf("Telegram did not return profile metadata for sender %s", ref)
			}
			title := userDisplayName(user)
			if title == "" {
				return nil, fmt.Errorf("Telegram profile for sender %s has no display name", ref)
			}
			author.Title = title
			if name := cleanUsername(user.Username); name != "" {
				author.Username = name
			}
			isBot := user.Bot
			author.IsBot = &isBot
		case senderChannel, senderSupergroup:
			channel := meta.channels[id]
			if channel == nil {
				return nil, fmt.Errorf("Telegram did not return metadata for sender %s", ref)
			}
			title := strings.TrimSpace(channel.Title)
			if title == "" {
				return nil, fmt.Errorf("Telegram metadata for sender %s has no title", ref)
			}
			author.Title = title
			if name := cleanUsername(channel.Username); name != "" {
				author.Username = name
			}
		case senderBasicGroup:
			chat := meta.chats[id]
			if chat == nil {
				return nil, fmt.Errorf("Telegram did not return metadata for sender %s", ref)
			}
			title := strings.TrimSpace(chat.Title)
			if title == "" {
				return nil, fmt.Errorf("Telegram metadata for sender %s has no title", ref)
			}
			author.Title = title
		}
		authors[ref] = author
	}
	return authors, nil
}

func parseRefID(ref, prefix string) (int64, bool) {
	raw := strings.TrimPrefix(ref, prefix)
	if raw == "" || strings.ContainsAny(raw, ":-") {
		return 0, false
	}
	var value int64
	for _, c := range raw {
		if c < '0' || c > '9' {
			return 0, false
		}
		value = value*10 + int64(c-'0')
		if value > bundle.MaxSafeInteger {
			return 0, false
		}
	}
	if value <= 0 {
		return 0, false
	}
	return value, true
}

func peerFromUser(user *tg.User) bundle.Peer {
	peer := bundle.Peer{Peer: bundle.UserRef(user.ID)}
	if title := userDisplayName(user); title != "" {
		peer.Title = title
	}
	if name := cleanUsername(user.Username); name != "" {
		peer.Username = name
	}
	return peer
}

func classifyChannelPeer(channel *tg.Channel) (string, error) {
	if channel == nil {
		return "", errors.New("missing channel metadata")
	}
	if channel.Megagroup && channel.Broadcast {
		return "", fmt.Errorf("channel %d has an ambiguous megagroup/broadcast classification", channel.ID)
	}
	if channel.Megagroup {
		return bundle.SupergroupRef(channel.ID), nil
	}
	if channel.Broadcast {
		return bundle.ChannelRef(channel.ID), nil
	}
	return "", fmt.Errorf("channel %d has no megagroup/broadcast classification", channel.ID)
}

func peerFromChannel(channel *tg.Channel) (bundle.Peer, error) {
	ref, err := classifyChannelPeer(channel)
	if err != nil {
		return bundle.Peer{}, err
	}
	if ref != bundle.ChannelRef(channel.ID) {
		return bundle.Peer{}, fmt.Errorf("channel %d is not a broadcast channel", channel.ID)
	}
	peer := bundle.Peer{Peer: ref}
	if title := strings.TrimSpace(channel.Title); title != "" {
		peer.Title = title
	}
	if name := cleanUsername(channel.Username); name != "" {
		peer.Username = name
	}
	return peer, nil
}

func userDisplayName(user *tg.User) string {
	return strings.TrimSpace(strings.TrimSpace(user.FirstName) + " " + strings.TrimSpace(user.LastName))
}

func cleanUsername(raw string) string {
	name := strings.TrimSpace(raw)
	name = strings.TrimPrefix(name, "@")
	if bundle.ValidUsername(name) {
		return name
	}
	return ""
}

func cloneInt64(value *int64) *int64 {
	if value == nil {
		return nil
	}
	copyValue := *value
	return &copyValue
}

// ConvertPost converts a raw channel message into the manifest post shape.
func ConvertPost(message *tg.Message) (bundle.Post, error) {
	if message == nil {
		return bundle.Post{}, errors.New("missing message")
	}
	if message.ID <= 0 || message.Date < 0 {
		return bundle.Post{}, errors.New("message has an invalid id or date")
	}
	content, err := convertContent(message)
	if err != nil {
		return bundle.Post{}, err
	}
	post := bundle.Post{
		ID:              int64(message.ID),
		Date:            int64(message.Date),
		Text:            content.text,
		Caption:         content.caption,
		Entities:        content.entities,
		CaptionEntities: content.captionEntities,
		Media:           content.media,
	}
	if message.EditDate > 0 && message.EditDate >= message.Date {
		post.EditedAt = bundle.Int64Ptr(int64(message.EditDate))
	}
	return post, nil
}

func convertThreadMessage(message *tg.Message, rootID int64, sender string) (bundle.ThreadMessage, error) {
	if message == nil {
		return bundle.ThreadMessage{}, errors.New("missing message")
	}
	if message.ID <= 0 || message.Date < 0 {
		return bundle.ThreadMessage{}, errors.New("message has an invalid id or date")
	}
	content, err := convertContent(message)
	if err != nil {
		return bundle.ThreadMessage{}, err
	}
	threadMessage := bundle.ThreadMessage{
		ID:                  int64(message.ID),
		SenderRef:           sender,
		ThreadRootMessageID: rootID,
		Date:                int64(message.Date),
		Text:                content.text,
		Caption:             content.caption,
		Entities:            content.entities,
		CaptionEntities:     content.captionEntities,
		Media:               content.media,
	}
	if message.ID != int(rootID) {
		parent := replyToMsgID(message)
		if parent > 0 {
			threadMessage.ReplyToMessageID = bundle.Int64Ptr(int64(parent))
		}
	}
	if message.EditDate > 0 && message.EditDate >= message.Date {
		threadMessage.EditedAt = bundle.Int64Ptr(int64(message.EditDate))
	}
	return threadMessage, nil
}

type messageContent struct {
	text            string
	caption         string
	entities        []bundle.Entity
	captionEntities []bundle.Entity
	media           *bundle.Media
}

func convertContent(message *tg.Message) (messageContent, error) {
	marker := MediaMarker(message.Media)
	var content messageContent
	if marker != "" {
		if message.Message != "" {
			content.caption = message.Message
			entities, err := ConvertEntities(message.Entities, message.Message)
			if err != nil {
				return messageContent{}, err
			}
			content.captionEntities = entities
		} else if len(message.Entities) > 0 {
			return messageContent{}, errors.New("media message has entities without a caption")
		}
		content.media = &bundle.Media{Type: marker}
		return content, nil
	}
	if message.Message != "" {
		content.text = message.Message
		entities, err := ConvertEntities(message.Entities, message.Message)
		if err != nil {
			return messageContent{}, err
		}
		content.entities = entities
	} else if len(message.Entities) > 0 {
		return messageContent{}, errors.New("message has entities without text")
	}
	return content, nil
}

// MediaMarker maps a raw media value to a stable lowercase marker. Empty and
// webpage media are not real media and return "".
func MediaMarker(media tg.MessageMediaClass) string {
	if media == nil {
		return ""
	}
	switch value := media.(type) {
	case *tg.MessageMediaEmpty:
		return ""
	case *tg.MessageMediaWebPage:
		return ""
	case *tg.MessageMediaPhoto:
		if value == nil {
			return ""
		}
		return "photo"
	case *tg.MessageMediaDocument:
		if value == nil {
			return ""
		}
		return documentMediaMarker(value.Document)
	case *tg.MessageMediaGeo:
		return "geo"
	case *tg.MessageMediaContact:
		return "contact"
	case *tg.MessageMediaUnsupported:
		return "unsupported"
	case *tg.MessageMediaVenue:
		return "venue"
	case *tg.MessageMediaGame:
		return "game"
	case *tg.MessageMediaInvoice:
		return "invoice"
	case *tg.MessageMediaGeoLive:
		return "geo_live"
	case *tg.MessageMediaPoll:
		return "poll"
	case *tg.MessageMediaDice:
		return "dice"
	case *tg.MessageMediaStory:
		return "story"
	case *tg.MessageMediaGiveaway:
		return "giveaway"
	case *tg.MessageMediaGiveawayResults:
		return "giveaway_results"
	case *tg.MessageMediaPaidMedia:
		return "paid_media"
	case *tg.MessageMediaToDo:
		return "todo"
	case *tg.MessageMediaVideoStream:
		return "video_stream"
	case *tg.MessageMediaWidget:
		return "widget"
	default:
		return "unknown"
	}
}

func documentMediaMarker(document tg.DocumentClass) string {
	doc, ok := document.(*tg.Document)
	if !ok || doc == nil {
		return "document"
	}
	hasVideo, hasAudio, hasSticker, hasAnimated := false, false, false, false
	for _, raw := range doc.Attributes {
		switch attribute := raw.(type) {
		case *tg.DocumentAttributeVideo:
			if attribute != nil {
				hasVideo = true
			}
		case *tg.DocumentAttributeAudio:
			if attribute != nil {
				hasAudio = true
			}
		case *tg.DocumentAttributeSticker:
			if attribute != nil {
				hasSticker = true
			}
		case *tg.DocumentAttributeAnimated:
			hasAnimated = true
		}
	}
	switch {
	case hasVideo:
		return "video"
	case hasAudio:
		return "audio"
	case hasSticker:
		return "sticker"
	case hasAnimated:
		return "gif"
	default:
		return "document"
	}
}

// ConvertEntities maps raw MTProto entities to manifest entities and
// validates their offsets against the UTF-16 length of text.
func ConvertEntities(raw []tg.MessageEntityClass, text string) ([]bundle.Entity, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	textLength := bundle.UTF16Length(text)
	entities := make([]bundle.Entity, 0, len(raw))
	for _, rawEntity := range raw {
		if rawEntity == nil {
			return nil, errors.New("message contains a nil entity")
		}
		offsetLength, ok := rawEntity.(interface {
			GetOffset() int
			GetLength() int
		})
		if !ok {
			return nil, fmt.Errorf("unsupported message entity type %T", rawEntity)
		}
		entityType, err := entityType(rawEntity)
		if err != nil {
			return nil, err
		}
		entity := bundle.Entity{
			Type:   entityType,
			Offset: offsetLength.GetOffset(),
			Length: offsetLength.GetLength(),
		}
		if textLink, ok := rawEntity.(*tg.MessageEntityTextURL); ok {
			if textLink == nil || textLink.URL == "" {
				return nil, errors.New("text_link entity has an empty url")
			}
			entity.URL = textLink.URL
		}
		if entity.Offset < 0 || entity.Length < 1 || entity.Offset+entity.Length > textLength {
			return nil, fmt.Errorf("entity %s range [%d,%d) exceeds the %d UTF-16 unit text", entity.Type, entity.Offset, entity.Offset+entity.Length, textLength)
		}
		entities = append(entities, entity)
	}
	return entities, nil
}

func entityType(entity tg.MessageEntityClass) (string, error) {
	switch entity.(type) {
	case *tg.MessageEntityUnknown:
		return "unknown", nil
	case *tg.MessageEntityMention:
		return "mention", nil
	case *tg.MessageEntityHashtag:
		return "hashtag", nil
	case *tg.MessageEntityBotCommand:
		return "bot_command", nil
	case *tg.MessageEntityURL:
		return "url", nil
	case *tg.MessageEntityEmail:
		return "email", nil
	case *tg.MessageEntityBold:
		return "bold", nil
	case *tg.MessageEntityItalic:
		return "italic", nil
	case *tg.MessageEntityCode:
		return "code", nil
	case *tg.MessageEntityPre:
		return "pre", nil
	case *tg.MessageEntityTextURL:
		return "text_link", nil
	case *tg.MessageEntityMentionName:
		return "mention_name", nil
	case *tg.MessageEntityPhone:
		return "phone", nil
	case *tg.MessageEntityCashtag:
		return "cashtag", nil
	case *tg.MessageEntityUnderline:
		return "underline", nil
	case *tg.MessageEntityStrike:
		return "strike", nil
	case *tg.MessageEntityBankCard:
		return "bank_card", nil
	case *tg.MessageEntitySpoiler:
		return "spoiler", nil
	case *tg.MessageEntityCustomEmoji:
		return "custom_emoji", nil
	case *tg.MessageEntityBlockquote:
		return "blockquote", nil
	case *tg.MessageEntityFormattedDate:
		return "formatted_date", nil
	case *tg.MessageEntityDiffInsert:
		return "diff_insert", nil
	case *tg.MessageEntityDiffReplace:
		return "diff_replace", nil
	case *tg.MessageEntityDiffDelete:
		return "diff_delete", nil
	case *tg.MessageEntityTonAddress:
		return "ton_address", nil
	default:
		return "", fmt.Errorf("unsupported message entity type %T", entity)
	}
}

// NormalizeChannelSelector accepts @username and public t.me/<username>
// links (http or https, with optional scheme-less t.me form). It normalizes
// the username to lowercase, drops query, fragment and trailing slashes, and
// rejects raw numeric ids, private links and invite links.
func NormalizeChannelSelector(raw string) (string, error) {
	value := strings.TrimSpace(raw)
	if value == "" {
		return "", errors.New("channel selector is empty")
	}
	if strings.HasPrefix(value, "@") {
		return normalizeUsernameSelector(strings.TrimPrefix(value, "@"))
	}
	lower := strings.ToLower(value)
	linkLike := strings.HasPrefix(lower, "http://") || strings.HasPrefix(lower, "https://") ||
		strings.HasPrefix(lower, "t.me/") || strings.HasPrefix(lower, "www.t.me/") ||
		strings.HasPrefix(lower, "telegram.me/") || strings.HasPrefix(lower, "www.telegram.me/") ||
		lower == "t.me" || lower == "telegram.me"
	if !linkLike {
		return "", errors.New("channel selector must be @username or a public t.me/<username> link")
	}
	candidate := value
	if !strings.Contains(candidate, "://") {
		candidate = "https://" + candidate
	}
	parsed, err := url.Parse(candidate)
	if err != nil {
		return "", errors.New("channel selector is not a valid public t.me link")
	}
	if scheme := strings.ToLower(parsed.Scheme); scheme != "http" && scheme != "https" {
		return "", errors.New("channel selector link must use http or https")
	}
	if parsed.User != nil {
		return "", errors.New("channel selector is not a valid public t.me link")
	}
	switch strings.ToLower(parsed.Hostname()) {
	case "t.me", "www.t.me", "telegram.me", "www.telegram.me":
	default:
		return "", errors.New("channel selector link must use t.me")
	}
	path := strings.Trim(parsed.Path, "/")
	pathLower := strings.ToLower(path)
	if strings.HasPrefix(path, "+") || pathLower == "joinchat" || strings.HasPrefix(pathLower, "joinchat/") {
		return "", errors.New("invite links are not supported; use a public @username or t.me/<username> link")
	}
	if strings.Contains(path, "/") {
		return "", errors.New("channel selector must be a public t.me/<username> link")
	}
	if path == "" {
		return "", errors.New("channel selector link is missing the public username")
	}
	return normalizeUsernameSelector(path)
}

func normalizeUsernameSelector(raw string) (string, error) {
	username := strings.TrimSpace(raw)
	if strings.ContainsAny(username, "/?#") {
		return "", errors.New("channel selector must name one public username")
	}
	if strings.HasPrefix(username, "+") || strings.EqualFold(username, "joinchat") {
		return "", errors.New("invite links are not supported; use a public @username or t.me/<username> link")
	}
	if !bundle.ValidUsername(username) {
		return "", errors.New("channel selector must be a public @username or t.me/<username> link (raw numeric ids are not accepted)")
	}
	return strings.ToLower(username), nil
}
