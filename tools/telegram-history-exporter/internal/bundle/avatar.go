package bundle

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
)

type avatarImageFormat struct {
	mediaType string
	extension string
	matches   func([]byte) bool
}

// avatarImageFormats is the single source of truth for accepted avatar media
// types, their file extensions and the magic bytes that identify them.
var avatarImageFormats = []avatarImageFormat{
	{
		mediaType: "image/jpeg",
		extension: "jpg",
		matches: func(data []byte) bool {
			return len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF
		},
	},
	{
		mediaType: "image/png",
		extension: "png",
		matches: func(data []byte) bool {
			return len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A})
		},
	},
	{
		mediaType: "image/gif",
		extension: "gif",
		matches: func(data []byte) bool {
			return len(data) >= 6 && (string(data[:6]) == "GIF87a" || string(data[:6]) == "GIF89a")
		},
	},
	{
		mediaType: "image/webp",
		extension: "webp",
		matches: func(data []byte) bool {
			return len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP"
		},
	},
}

func avatarFormatForMediaType(mediaType string) (avatarImageFormat, bool) {
	for _, format := range avatarImageFormats {
		if format.mediaType == mediaType {
			return format, true
		}
	}
	return avatarImageFormat{}, false
}

func sniffAvatarFormat(data []byte) (avatarImageFormat, bool) {
	for _, format := range avatarImageFormats {
		if format.matches(data) {
			return format, true
		}
	}
	return avatarImageFormat{}, false
}

// InspectAvatar validates raw avatar bytes against the v1 avatar contract and
// returns the content-addressed manifest fields for accepted bytes. maxBytes
// tightens (or, above the contract ceiling, is capped at) the 1 MiB per-avatar
// limit. The media type is derived from magic bytes only.
func InspectAvatar(data []byte, maxBytes int64) (Avatar, bool) {
	if maxBytes <= 0 || maxBytes > MaxAvatarBytes {
		maxBytes = MaxAvatarBytes
	}
	if len(data) == 0 || int64(len(data)) > maxBytes {
		return Avatar{}, false
	}
	format, ok := sniffAvatarFormat(data)
	if !ok {
		return Avatar{}, false
	}
	digest := sha256.Sum256(data)
	hash := hex.EncodeToString(digest[:])
	return Avatar{
		State:     AvatarStateAvailable,
		MediaType: format.mediaType,
		SHA256:    hash,
		Size:      int64(len(data)),
		Path:      "avatars/" + hash + "." + format.extension,
	}, true
}
