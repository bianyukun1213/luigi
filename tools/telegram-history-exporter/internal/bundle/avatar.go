package bundle

import (
	"crypto/sha256"
	"encoding/hex"
)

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
	mediaType := sniffImageMediaType(data)
	if mediaType == "" {
		return Avatar{}, false
	}
	digest := sha256.Sum256(data)
	hash := hex.EncodeToString(digest[:])
	return Avatar{
		State:     AvatarStateAvailable,
		MediaType: mediaType,
		SHA256:    hash,
		Size:      int64(len(data)),
		Path:      "avatars/" + hash + avatarExtension(mediaType),
	}, true
}
