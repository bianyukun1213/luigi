package exporter

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/gotd/td/tg"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/bundle"
)

// avatarDownloadChunkSize is a multiple of 1 KiB as required by
// upload.getFile with precise=true.
const avatarDownloadChunkSize = 64 << 10

var errAvatarTooLarge = errors.New("avatar candidate exceeds the byte limit")

// acquireAvatars fetches one current static portrait for every distinct
// effective sender. Per-author portrait failures are recorded as unavailable;
// context cancellation and archive budget failures are returned.
func acquireAvatars(
	ctx context.Context,
	runner *rpcRunner,
	meta *metadata,
	authors map[string]bundle.Author,
	rawLimits bundle.Limits,
) (map[string][]byte, error) {
	limits := rawLimits.Effective()
	if limits.MaxAvatarBytes > bundle.MaxAvatarBytes {
		limits.MaxAvatarBytes = bundle.MaxAvatarBytes
	}
	refs := make([]string, 0, len(authors))
	for ref := range authors {
		refs = append(refs, ref)
	}
	sort.Strings(refs)

	files := map[string][]byte{}
	var totalBytes int64
	for _, ref := range refs {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		author := authors[ref]
		avatar, data, err := acquireAuthorAvatar(ctx, runner, meta, ref, limits)
		if err != nil {
			return nil, err
		}
		if avatar.State == bundle.AvatarStateAvailable && len(data) > 0 {
			if _, exists := files[avatar.Path]; !exists {
				if totalBytes+int64(len(data)) > limits.MaxTotalAvatarBytes {
					return nil, bundle.NewBudgetError(fmt.Sprintf(
						"avatar bytes would total %d, above the %d byte total limit",
						totalBytes+int64(len(data)), limits.MaxTotalAvatarBytes,
					))
				}
				if int64(len(files)+2) > limits.MaxEntries {
					return nil, bundle.NewBudgetError(fmt.Sprintf(
						"archive would have %d entries, above the %d entry limit",
						len(files)+2, limits.MaxEntries,
					))
				}
				files[avatar.Path] = data
				totalBytes += int64(len(data))
			}
		}
		author.Avatar = avatar
		authors[ref] = author
	}
	return files, nil
}

func avatarAvailable(avatar bundle.Avatar) bool {
	return avatar.State == bundle.AvatarStateAvailable
}

func avatarNone() bundle.Avatar {
	return bundle.Avatar{State: bundle.AvatarStateNone}
}

func avatarUnavailable() bundle.Avatar {
	return bundle.Avatar{State: bundle.AvatarStateUnavailable}
}

func acquireAuthorAvatar(
	ctx context.Context,
	runner *rpcRunner,
	meta *metadata,
	ref string,
	limits bundle.Limits,
) (bundle.Avatar, []byte, error) {
	switch {
	case strings.HasPrefix(ref, "user:"):
		id, ok := parseRefID(ref, "user:")
		if !ok {
			return avatarUnavailable(), nil, nil
		}
		user := meta.users[id]
		if user == nil {
			return avatarUnavailable(), nil, nil
		}
		return acquireUserAvatar(ctx, runner, user, limits)
	case strings.HasPrefix(ref, "channel:"):
		id, ok := parseRefID(ref, "channel:")
		if !ok {
			return avatarUnavailable(), nil, nil
		}
		channel := meta.channels[id]
		if channel == nil {
			return avatarUnavailable(), nil, nil
		}
		return acquireChannelAvatar(ctx, runner, channel, limits)
	case strings.HasPrefix(ref, "chat:supergroup:"):
		id, ok := parseRefID(ref, "chat:supergroup:")
		if !ok {
			return avatarUnavailable(), nil, nil
		}
		channel := meta.channels[id]
		if channel == nil {
			return avatarUnavailable(), nil, nil
		}
		return acquireChannelAvatar(ctx, runner, channel, limits)
	case strings.HasPrefix(ref, "chat:basic:"):
		id, ok := parseRefID(ref, "chat:basic:")
		if !ok {
			return avatarUnavailable(), nil, nil
		}
		chat := meta.chats[id]
		if chat == nil {
			return avatarUnavailable(), nil, nil
		}
		return acquireChatAvatar(ctx, runner, chat, limits)
	default:
		return avatarUnavailable(), nil, nil
	}
}

func acquireUserAvatar(
	ctx context.Context,
	runner *rpcRunner,
	user *tg.User,
	limits bundle.Limits,
) (bundle.Avatar, []byte, error) {
	profilePhoto, ok := user.Photo.(*tg.UserProfilePhoto)
	if !ok || profilePhoto == nil || profilePhoto.PhotoID <= 0 {
		return avatarNone(), nil, nil
	}
	photoID := profilePhoto.PhotoID

	// The current profile photo listing carries static sizes even when the
	// portrait is animated; video sizes are intentionally ignored.
	result, err := runner.userPhotos(ctx, &tg.PhotosGetUserPhotosRequest{
		UserID: &tg.InputUser{UserID: user.ID, AccessHash: user.AccessHash},
		Offset: 0,
		MaxID:  0,
		Limit:  1,
	})
	if err != nil {
		if ctx.Err() != nil {
			return bundle.Avatar{}, nil, ctx.Err()
		}
	} else if result != nil {
		photos := result.GetPhotos()
		if len(photos) > 0 {
			if photo, ok := photos[0].(*tg.Photo); ok && photo != nil && photo.ID > 0 && photo.ID == photoID {
				avatar, data, found, err := tryPhotoSizes(ctx, runner, photo, limits)
				if err != nil {
					return bundle.Avatar{}, nil, err
				}
				if found {
					return avatar, data, nil
				}
			}
		}
	}

	// Fall back to the peer-photo file location when the listing is empty,
	// mismatched or fails, or when none of its static sizes is usable.
	return tryPeerPhoto(ctx, runner, &tg.InputPeerUser{UserID: user.ID, AccessHash: user.AccessHash}, photoID, limits)
}

func acquireChannelAvatar(
	ctx context.Context,
	runner *rpcRunner,
	channel *tg.Channel,
	limits bundle.Limits,
) (bundle.Avatar, []byte, error) {
	photo, ok := channel.Photo.(*tg.ChatPhoto)
	if !ok || photo == nil || photo.PhotoID <= 0 {
		return avatarNone(), nil, nil
	}
	return tryPeerPhoto(
		ctx,
		runner,
		&tg.InputPeerChannel{ChannelID: channel.ID, AccessHash: channel.AccessHash},
		photo.PhotoID,
		limits,
	)
}

func acquireChatAvatar(
	ctx context.Context,
	runner *rpcRunner,
	chat *tg.Chat,
	limits bundle.Limits,
) (bundle.Avatar, []byte, error) {
	photo, ok := chat.Photo.(*tg.ChatPhoto)
	if !ok || photo == nil || photo.PhotoID <= 0 {
		return avatarNone(), nil, nil
	}
	return tryPeerPhoto(ctx, runner, &tg.InputPeerChat{ChatID: chat.ID}, photo.PhotoID, limits)
}

type photoCandidate struct {
	thumbType    string
	area         int64
	declaredSize int64
}

func tryPhotoSizes(
	ctx context.Context,
	runner *rpcRunner,
	photo *tg.Photo,
	limits bundle.Limits,
) (bundle.Avatar, []byte, bool, error) {
	candidates := make([]photoCandidate, 0, len(photo.Sizes))
	for _, raw := range photo.Sizes {
		switch size := raw.(type) {
		case *tg.PhotoSize:
			if size == nil || size.Type == "" {
				continue
			}
			candidates = append(candidates, photoCandidate{
				thumbType:    size.Type,
				area:         int64(size.W) * int64(size.H),
				declaredSize: int64(size.Size),
			})
		case *tg.PhotoSizeProgressive:
			if size == nil || size.Type == "" || len(size.Sizes) == 0 {
				continue
			}
			var declared int64
			for _, value := range size.Sizes {
				if int64(value) > declared {
					declared = int64(value)
				}
			}
			candidates = append(candidates, photoCandidate{
				thumbType:    size.Type,
				area:         int64(size.W) * int64(size.H),
				declaredSize: declared,
			})
		case *tg.PhotoCachedSize:
			if size == nil || size.Type == "" {
				continue
			}
			candidates = append(candidates, photoCandidate{
				thumbType:    size.Type,
				area:         int64(size.W) * int64(size.H),
				declaredSize: int64(len(size.Bytes)),
			})
		}
		// Stripped/path/empty sizes and video sizes are never downloaded.
	}
	sort.SliceStable(candidates, func(i, j int) bool {
		if candidates[i].area != candidates[j].area {
			return candidates[i].area > candidates[j].area
		}
		if candidates[i].declaredSize != candidates[j].declaredSize {
			return candidates[i].declaredSize > candidates[j].declaredSize
		}
		return candidates[i].thumbType < candidates[j].thumbType
	})

	for _, candidate := range candidates {
		if candidate.declaredSize > 0 && candidate.declaredSize > limits.MaxAvatarBytes {
			continue
		}
		location := &tg.InputPhotoFileLocation{
			ID:            photo.ID,
			AccessHash:    photo.AccessHash,
			FileReference: photo.FileReference,
			ThumbSize:     candidate.thumbType,
		}
		data, err := downloadAvatarFile(ctx, runner, location, candidate.declaredSize, limits.MaxAvatarBytes)
		if err != nil {
			if ctx.Err() != nil {
				return bundle.Avatar{}, nil, false, ctx.Err()
			}
			continue
		}
		if avatar, ok := bundle.InspectAvatar(data, limits.MaxAvatarBytes); ok {
			return avatar, data, true, nil
		}
	}
	return bundle.Avatar{}, nil, false, nil
}

func tryPeerPhoto(
	ctx context.Context,
	runner *rpcRunner,
	peer tg.InputPeerClass,
	photoID int64,
	limits bundle.Limits,
) (bundle.Avatar, []byte, error) {
	for _, big := range []bool{true, false} {
		location := &tg.InputPeerPhotoFileLocation{Big: big, Peer: peer, PhotoID: photoID}
		data, err := downloadAvatarFile(ctx, runner, location, 0, limits.MaxAvatarBytes)
		if err != nil {
			if ctx.Err() != nil {
				return bundle.Avatar{}, nil, ctx.Err()
			}
			continue
		}
		if avatar, ok := bundle.InspectAvatar(data, limits.MaxAvatarBytes); ok {
			return avatar, data, nil
		}
	}
	return avatarUnavailable(), nil, nil
}

func downloadAvatarFile(
	ctx context.Context,
	runner *rpcRunner,
	location tg.InputFileLocationClass,
	declaredSize int64,
	maxBytes int64,
) ([]byte, error) {
	if declaredSize > maxBytes {
		return nil, errAvatarTooLarge
	}
	var out []byte
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		request := &tg.UploadGetFileRequest{
			Precise:  true,
			Location: location,
			Offset:   int64(len(out)),
			Limit:    avatarDownloadChunkSize,
		}
		result, err := runner.uploadFile(ctx, request)
		if err != nil {
			return nil, err
		}
		file, ok := result.(*tg.UploadFile)
		if !ok || file == nil {
			return nil, errors.New("upload.getFile returned no file bytes")
		}
		chunk := file.Bytes
		if len(chunk) == 0 {
			break
		}
		if int64(len(out))+int64(len(chunk)) > maxBytes {
			return nil, errAvatarTooLarge
		}
		out = append(out, chunk...)
		if declaredSize > 0 {
			if int64(len(out)) > declaredSize {
				return nil, errors.New("avatar bytes exceed their declared size")
			}
			if int64(len(out)) == declaredSize {
				break
			}
		} else if len(chunk) < avatarDownloadChunkSize {
			break
		}
	}
	if len(out) == 0 {
		return nil, errors.New("avatar download returned no bytes")
	}
	if declaredSize > 0 && int64(len(out)) != declaredSize {
		return nil, errors.New("avatar bytes do not match their declared size")
	}
	return out, nil
}

func (r *rpcRunner) userPhotos(ctx context.Context, req *tg.PhotosGetUserPhotosRequest) (tg.PhotosPhotosClass, error) {
	var result tg.PhotosPhotosClass
	err := r.do(ctx, func(ctx context.Context) error {
		var callErr error
		result, callErr = r.api.PhotosGetUserPhotos(ctx, req)
		return callErr
	})
	return result, err
}

func (r *rpcRunner) uploadFile(ctx context.Context, req *tg.UploadGetFileRequest) (tg.UploadFileClass, error) {
	var result tg.UploadFileClass
	err := r.do(ctx, func(ctx context.Context) error {
		var callErr error
		result, callErr = r.api.UploadGetFile(ctx, req)
		return callErr
	})
	return result, err
}
