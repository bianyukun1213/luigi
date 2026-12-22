package exporter

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/gotd/td/tg"
)

// metadataRefreshBatchSize bounds how many peers one refresh RPC requests.
const metadataRefreshBatchSize = 100

type senderKind int

const (
	senderUnknown senderKind = iota
	senderUser
	senderChannel
	senderSupergroup
	senderBasicGroup
)

// parseSenderRef splits a canonical typed sender reference into its kind and
// raw peer id. An unknown prefix returns senderUnknown; a known prefix with an
// invalid id returns the kind with ok=false.
func parseSenderRef(ref string) (senderKind, int64, bool) {
	switch {
	case strings.HasPrefix(ref, "user:"):
		id, ok := parseRefID(ref, "user:")
		return senderUser, id, ok
	case strings.HasPrefix(ref, "channel:megagroup:"):
		id, ok := parseRefID(ref, "channel:megagroup:")
		return senderSupergroup, id, ok
	case strings.HasPrefix(ref, "channel:broadcast:"):
		id, ok := parseRefID(ref, "channel:broadcast:")
		return senderChannel, id, ok
	case strings.HasPrefix(ref, "chat:"):
		id, ok := parseRefID(ref, "chat:")
		return senderBasicGroup, id, ok
	default:
		return senderUnknown, 0, false
	}
}

func senderKindLabel(kind senderKind) string {
	switch kind {
	case senderUser:
		return "user"
	case senderChannel:
		return "channel"
	case senderSupergroup:
		return "supergroup"
	case senderBasicGroup:
		return "basic group"
	default:
		return "unknown"
	}
}

// refreshMinimalSenders obtains current non-minimal metadata for every
// effective sender that is still represented only by a min row. Refreshed rows
// feed both author facts and avatar acquisition. A non-context refresh failure
// keeps the sender's text profile and marks only its avatar unavailable;
// context cancellation propagates to the caller.
func refreshMinimalSenders(ctx context.Context, runner *rpcRunner, meta *metadata, used map[string]bool) error {
	userRefs := map[int64][]string{}
	channelRefs := map[int64][]string{}
	for ref := range used {
		kind, id, ok := parseSenderRef(ref)
		if !ok {
			continue
		}
		switch kind {
		case senderUser:
			if user := meta.users[id]; user != nil && user.Min {
				userRefs[id] = append(userRefs[id], ref)
			}
		case senderChannel, senderSupergroup:
			if channel := meta.channels[id]; channel != nil && channel.Min {
				channelRefs[id] = append(channelRefs[id], ref)
			}
		}
	}

	userIDs := make([]int64, 0, len(userRefs))
	for id := range userRefs {
		userIDs = append(userIDs, id)
	}
	sort.Slice(userIDs, func(i, j int) bool { return userIDs[i] < userIDs[j] })
	for start := 0; start < len(userIDs); start += metadataRefreshBatchSize {
		end := start + metadataRefreshBatchSize
		if end > len(userIDs) {
			end = len(userIDs)
		}
		ids := userIDs[start:end]
		inputs := make([]tg.InputUserClass, 0, len(ids))
		refreshIDs := make([]int64, 0, len(ids))
		for _, id := range ids {
			user := meta.users[id]
			if user == nil || user.AccessHash == 0 {
				for _, ref := range userRefs[id] {
					meta.markAvatarUnavailable(ref)
				}
				continue
			}
			refreshIDs = append(refreshIDs, id)
			inputs = append(inputs, &tg.InputUser{UserID: id, AccessHash: user.AccessHash})
		}
		if len(inputs) == 0 {
			continue
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		users, err := runner.getUsers(ctx, inputs)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			markUsersAvatarUnavailable(meta, refreshIDs, userRefs)
			continue
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		meta.addUsers(users)
		for _, id := range refreshIDs {
			user := meta.users[id]
			if user == nil || (user.Min && !user.ApplyMinPhoto) {
				for _, ref := range userRefs[id] {
					meta.markAvatarUnavailable(ref)
				}
			}
		}
	}

	channelIDs := make([]int64, 0, len(channelRefs))
	for id := range channelRefs {
		channelIDs = append(channelIDs, id)
	}
	sort.Slice(channelIDs, func(i, j int) bool { return channelIDs[i] < channelIDs[j] })
	for start := 0; start < len(channelIDs); start += metadataRefreshBatchSize {
		end := start + metadataRefreshBatchSize
		if end > len(channelIDs) {
			end = len(channelIDs)
		}
		ids := channelIDs[start:end]
		inputs := make([]tg.InputChannelClass, 0, len(ids))
		refreshIDs := make([]int64, 0, len(ids))
		for _, id := range ids {
			channel := meta.channels[id]
			if channel == nil || channel.AccessHash == 0 {
				for _, ref := range channelRefs[id] {
					meta.markAvatarUnavailable(ref)
				}
				continue
			}
			refreshIDs = append(refreshIDs, id)
			inputs = append(inputs, &tg.InputChannel{ChannelID: id, AccessHash: channel.AccessHash})
		}
		if len(inputs) == 0 {
			continue
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		chats, err := runner.getChannels(ctx, inputs)
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			markChannelsAvatarUnavailable(meta, refreshIDs, channelRefs)
			continue
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		meta.addChats(chats)
		for _, id := range refreshIDs {
			channel := meta.channels[id]
			if channel == nil || channel.Min {
				for _, ref := range channelRefs[id] {
					meta.markAvatarUnavailable(ref)
				}
			}
		}
	}
	return nil
}

func markUsersAvatarUnavailable(meta *metadata, ids []int64, refs map[int64][]string) {
	for _, id := range ids {
		// A min user with ApplyMinPhoto still carries a trustworthy photo
		// fact when the refresh RPC itself fails.
		if user := meta.users[id]; user != nil && user.Min && user.ApplyMinPhoto {
			continue
		}
		for _, ref := range refs[id] {
			meta.markAvatarUnavailable(ref)
		}
	}
}

func markChannelsAvatarUnavailable(meta *metadata, ids []int64, refs map[int64][]string) {
	for _, id := range ids {
		for _, ref := range refs[id] {
			meta.markAvatarUnavailable(ref)
		}
	}
}

func (r *rpcRunner) getUsers(ctx context.Context, ids []tg.InputUserClass) ([]tg.UserClass, error) {
	var result []tg.UserClass
	err := r.do(ctx, func(ctx context.Context) error {
		var callErr error
		result, callErr = r.api.UsersGetUsers(ctx, ids)
		return callErr
	})
	return result, err
}

func (r *rpcRunner) getChannels(ctx context.Context, ids []tg.InputChannelClass) ([]tg.ChatClass, error) {
	var result tg.MessagesChatsClass
	err := r.do(ctx, func(ctx context.Context) error {
		var callErr error
		result, callErr = r.api.ChannelsGetChannels(ctx, ids)
		return callErr
	})
	if err != nil {
		return nil, err
	}
	switch value := result.(type) {
	case *tg.MessagesChats:
		if value != nil {
			return value.Chats, nil
		}
	case *tg.MessagesChatsSlice:
		if value != nil {
			return value.Chats, nil
		}
	}
	return nil, fmt.Errorf("Telegram returned an unexpected channels response %T", result)
}
