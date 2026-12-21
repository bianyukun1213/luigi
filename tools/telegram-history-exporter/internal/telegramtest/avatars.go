package telegramtest

import (
	"github.com/gotd/td/tg"
	"github.com/gotd/td/tgerr"
	"github.com/gotd/td/tgtest"
)

// AvatarLocationKind distinguishes an InputPhotoFileLocation (a user photo
// size) from an InputPeerPhotoFileLocation (a peer portrait, Big or small).
type AvatarLocationKind string

const (
	AvatarLocationPhoto AvatarLocationKind = "photo"
	AvatarLocationPeer  AvatarLocationKind = "peer"
)

// AvatarFileKey identifies one profile-photo download location so tests can
// provide distinct bytes or errors per photo, size type, peer and Big flag.
type AvatarFileKey struct {
	Kind      AvatarLocationKind
	PhotoID   int64
	ThumbSize string
	PeerKind  string
	PeerID    int64
	Big       bool
}

// AvatarMedia is the complete synthetic file served for one avatar location.
// Err makes upload.getFile return that RPC error. CDNRedirect makes it return
// an upload.fileCdnRedirect response, which the exporter must treat as an
// unavailable candidate.
type AvatarMedia struct {
	Bytes       []byte
	Err         *tgerr.Error
	CDNRedirect bool
}

// AvatarRequest is the decoded upload.getFile request passed to UploadFile
// hooks and recorded in RequestRecord.
type AvatarRequest struct {
	Kind       AvatarLocationKind
	PhotoID    int64
	AccessHash int64
	ThumbSize  string
	PeerKind   string
	PeerID     int64
	Big        bool
	Offset     int64
	Limit      int
	Precise    bool
}

func (s *Server) registerAvatars(d *tgtest.Dispatcher) {
	handle := func(id uint32, name string, fn func(*tgtest.Server, *tgtest.Request) error) {
		d.HandleFunc(id, func(server *tgtest.Server, req *tgtest.Request) error {
			return s.dispatch(name, server, req, fn)
		})
	}

	handle(tg.PhotosGetUserPhotosRequestTypeID, "photos.getUserPhotos", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.PhotosGetUserPhotosRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		var userID int64
		if input, ok := r.UserID.(*tg.InputUser); ok && input != nil {
			userID = input.UserID
		}
		s.recordRequest(RequestRecord{
			Method:   "photos.getUserPhotos",
			UserID:   userID,
			OffsetID: r.Offset,
			MaxID:    int(r.MaxID),
			Limit:    r.Limit,
		})
		cfg := s.historyConfig()
		if cfg == nil {
			return server.SendErr(req, tgerr.New(400, "USER_ID_INVALID"))
		}
		if err := cfg.UserPhotoErrors[userID]; err != nil {
			return server.SendErr(req, err)
		}
		if result, ok := cfg.UserPhotosResult[userID]; ok {
			return server.SendResult(req, result)
		}
		photos := cfg.UserPhotos[userID]
		if photos == nil {
			photos = []tg.PhotoClass{}
		}
		return server.SendResult(req, &tg.PhotosPhotos{
			Photos: photos,
			Users:  []tg.UserClass{},
		})
	})

	handle(tg.UploadGetFileRequestTypeID, "upload.getFile", func(server *tgtest.Server, req *tgtest.Request) error {
		var r tg.UploadGetFileRequest
		if err := r.Decode(req.Buf); err != nil {
			return err
		}
		info := AvatarRequest{Offset: r.Offset, Limit: r.Limit, Precise: r.Precise}
		key := AvatarFileKey{}
		switch location := r.Location.(type) {
		case *tg.InputPhotoFileLocation:
			if location != nil {
				info.Kind = AvatarLocationPhoto
				info.PhotoID = location.ID
				info.AccessHash = location.AccessHash
				info.ThumbSize = location.ThumbSize
				key = AvatarFileKey{Kind: AvatarLocationPhoto, PhotoID: location.ID, ThumbSize: location.ThumbSize}
			}
		case *tg.InputPeerPhotoFileLocation:
			if location != nil {
				info.Kind = AvatarLocationPeer
				info.PhotoID = location.PhotoID
				info.Big = location.Big
				key = AvatarFileKey{Kind: AvatarLocationPeer, PhotoID: location.PhotoID, Big: location.Big}
				switch peer := location.Peer.(type) {
				case *tg.InputPeerUser:
					if peer != nil {
						info.PeerKind, info.PeerID, info.AccessHash = "user", peer.UserID, peer.AccessHash
					}
				case *tg.InputPeerChannel:
					if peer != nil {
						info.PeerKind, info.PeerID, info.AccessHash = "channel", peer.ChannelID, peer.AccessHash
					}
				case *tg.InputPeerChat:
					if peer != nil {
						info.PeerKind, info.PeerID = "chat", peer.ChatID
					}
				default:
					info.PeerKind = "other"
				}
				key.PeerKind, key.PeerID = info.PeerKind, info.PeerID
			}
		}
		s.recordRequest(RequestRecord{
			Method:       "upload.getFile",
			PhotoID:      info.PhotoID,
			ThumbSize:    info.ThumbSize,
			Big:          info.Big,
			PeerKind:     info.PeerKind,
			PeerID:       info.PeerID,
			UploadOffset: r.Offset,
			UploadLimit:  r.Limit,
			Precise:      r.Precise,
		})
		cfg := s.historyConfig()
		if cfg == nil {
			return server.SendErr(req, tgerr.New(400, "LOCATION_INVALID"))
		}
		if r.Limit <= 0 || r.Limit > 1<<20 {
			return server.SendErr(req, tgerr.New(400, "LIMIT_INVALID"))
		}
		if r.Precise && (r.Offset%1024 != 0 || int64(r.Limit)%1024 != 0) {
			return server.SendErr(req, tgerr.New(400, "OFFSET_INVALID"))
		}
		var media AvatarMedia
		found := false
		if cfg.UploadFile != nil {
			media = cfg.UploadFile(info)
			found = true
		} else if configured, ok := cfg.PhotoFiles[key]; ok {
			media = configured
			found = true
		}
		if !found {
			return server.SendErr(req, tgerr.New(400, "LOCATION_INVALID"))
		}
		if media.Err != nil {
			return server.SendErr(req, media.Err)
		}
		if media.CDNRedirect {
			return server.SendResult(req, &tg.UploadFileCDNRedirect{
				DCID:          2,
				FileToken:     []byte("fake-cdn-file-token"),
				EncryptionKey: make([]byte, 32),
				EncryptionIv:  make([]byte, 16),
				FileHashes:    []tg.FileHash{{Offset: 0, Limit: r.Limit, Hash: make([]byte, 16)}},
			})
		}
		if r.Offset < 0 || r.Offset > int64(len(media.Bytes)) {
			return server.SendErr(req, tgerr.New(400, "OFFSET_INVALID"))
		}
		start := int(r.Offset)
		end := start + r.Limit
		if end > len(media.Bytes) {
			end = len(media.Bytes)
		}
		chunk := append([]byte(nil), media.Bytes[start:end]...)
		return server.SendResult(req, &tg.UploadFile{
			Type:  &tg.StorageFilePartial{},
			Mtime: 1700000000,
			Bytes: chunk,
		})
	})
}

// SyntheticAvatar returns synthetic bytes with a valid magic prefix for the
// media type plus a marker, suitable for deterministic exporter tests.
func SyntheticAvatar(mediaType, marker string) []byte {
	prefix := syntheticAvatarPrefix(mediaType)
	return append(prefix, []byte(marker)...)
}

// SyntheticAvatarOfSize returns deterministic bytes of exactly size bytes
// starting with a valid magic prefix for mediaType.
func SyntheticAvatarOfSize(mediaType string, size int) []byte {
	if size <= 0 {
		return nil
	}
	prefix := syntheticAvatarPrefix(mediaType)
	if size <= len(prefix) {
		return append([]byte(nil), prefix[:size]...)
	}
	out := make([]byte, size)
	copy(out, prefix)
	for i := len(prefix); i < size; i++ {
		out[i] = byte((i*31 + 7) & 0xFF)
	}
	return out
}

func syntheticAvatarPrefix(mediaType string) []byte {
	switch mediaType {
	case "image/jpeg":
		return []byte{0xFF, 0xD8, 0xFF}
	case "image/png":
		return []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A}
	case "image/gif":
		return []byte("GIF89a")
	case "image/webp":
		return []byte{'R', 'I', 'F', 'F', 0x10, 0x00, 0x00, 0x00, 'W', 'E', 'B', 'P'}
	default:
		return []byte("synthetic-not-an-image:")
	}
}

// SyntheticPhotoSize builds a static photoSize candidate.
func SyntheticPhotoSize(typ string, width, height, size int) *tg.PhotoSize {
	return &tg.PhotoSize{Type: typ, W: width, H: height, Size: size}
}

// SyntheticPhoto builds a tg.Photo with the given static sizes. VideoSizes
// may be assigned before the server encodes it if an animated fixture is
// needed.
func SyntheticPhoto(photoID int64, sizes ...tg.PhotoSizeClass) *tg.Photo {
	photo := &tg.Photo{
		ID:            photoID,
		AccessHash:    photoID*13 + 7,
		FileReference: []byte("synthetic-file-reference"),
		Date:          1700000000,
		Sizes:         sizes,
		DCID:          2,
	}
	photo.SetFlags()
	return photo
}

// SyntheticUserPhoto builds a current user profile photo marker.
func SyntheticUserPhoto(photoID int64) *tg.UserProfilePhoto {
	photo := &tg.UserProfilePhoto{PhotoID: photoID, DCID: 2}
	photo.SetFlags()
	return photo
}

// SyntheticAnimatedUserPhoto builds an animated user profile photo marker.
func SyntheticAnimatedUserPhoto(photoID int64) *tg.UserProfilePhoto {
	photo := &tg.UserProfilePhoto{HasVideo: true, PhotoID: photoID, DCID: 2}
	photo.SetFlags()
	return photo
}

// SyntheticChatPhoto builds a chat/channel profile photo marker.
func SyntheticChatPhoto(photoID int64, hasVideo bool) *tg.ChatPhoto {
	photo := &tg.ChatPhoto{HasVideo: hasVideo, PhotoID: photoID, DCID: 2}
	photo.SetFlags()
	return photo
}
