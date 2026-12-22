// Package bundle implements the telegram-history-bundle/v2 manifest model,
// its validation rules and the atomic ZIP archive producer.
package bundle

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"regexp"
	"strconv"
	"strings"
)

const (
	// Format is the bundle format family written by this exporter.
	Format = "telegram-history-bundle"
	// Version is the manifest schema version written by this exporter.
	Version = 2
	// ExporterName is recorded in every manifest.
	ExporterName = "telegram-history-exporter"
	// ExporterVersion is recorded in every manifest.
	ExporterVersion = "0.1.0"

	// MaxSafeInteger is the largest integer that survives a JavaScript
	// number round-trip exactly (2^53 - 1).
	MaxSafeInteger int64 = 9007199254740991
	// ChannelDialogIDBase is the Bot API dialog id offset added to a raw
	// PeerChannel id for supergroups and broadcast channels.
	ChannelDialogIDBase int64 = 1000000000000
	// MaxChannelRawID is the largest raw channel id whose Bot API dialog id
	// (-(ChannelDialogIDBase + raw id)) stays a JSON-safe integer.
	MaxChannelRawID int64 = MaxSafeInteger - ChannelDialogIDBase

	// Budgets from the v2 contract, shared by producer and importer.
	MaxCompressedArchiveBytes int64 = 64 << 20
	MaxManifestBytes          int64 = 64 << 20
	MaxTotalAvatarBytes       int64 = 64 << 20
	MaxAvatarBytes            int64 = 1 << 20
	MaxEntries                int64 = 10000

	AvatarStateAvailable   = "available"
	AvatarStateNone        = "none"
	AvatarStateUnavailable = "unavailable"
)

// Exporter identifies the producing program.
type Exporter struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

// Peer identifies one top-level MTProto peer with its unified typed peer id
// and presentation facts.
type Peer struct {
	Peer     string `json:"peer"`
	Title    string `json:"title,omitempty"`
	Username string `json:"username,omitempty"`
}

// Discussion is the channel's linked discussion supergroup. It shares the
// unified peer shape with the exporter account and selected channel.
type Discussion = Peer

// RequestedRange holds the inclusive requested bounds. A nil pointer is an
// unbounded side and marshals as JSON null.
type RequestedRange struct {
	Since     *int64 `json:"since"`
	Until     *int64 `json:"until"`
	MinPostID *int64 `json:"minPostId"`
	MaxPostID *int64 `json:"maxPostId"`
}

// RangeViolationKind identifies an invalid requested-range condition.
type RangeViolationKind int

const (
	RangeTimeInvalid RangeViolationKind = iota + 1
	RangePostIDInvalid
	RangeSinceAfterUntil
	RangeMinAfterMax
)

// RangeViolation describes one invalid requested-range condition. Field is the
// lower-camel manifest field name for per-field violations and empty for an
// inverted bound pair.
type RangeViolation struct {
	Field string
	Kind  RangeViolationKind
}

// Violations returns every invalid condition in the requested bounds in a
// stable check order: since, until, minPostId, maxPostId, then inverted pairs.
func (r RequestedRange) Violations() []RangeViolation {
	var violations []RangeViolation
	checkTime := func(field string, value *int64) {
		if value != nil && (*value < 0 || *value > MaxSafeInteger) {
			violations = append(violations, RangeViolation{Field: field, Kind: RangeTimeInvalid})
		}
	}
	checkID := func(field string, value *int64) {
		if value != nil && (*value < 1 || *value > MaxSafeInteger) {
			violations = append(violations, RangeViolation{Field: field, Kind: RangePostIDInvalid})
		}
	}
	checkTime("since", r.Since)
	checkTime("until", r.Until)
	checkID("minPostId", r.MinPostID)
	checkID("maxPostId", r.MaxPostID)
	if r.Since != nil && r.Until != nil && *r.Since > *r.Until {
		violations = append(violations, RangeViolation{Kind: RangeSinceAfterUntil})
	}
	if r.MinPostID != nil && r.MaxPostID != nil && *r.MinPostID > *r.MaxPostID {
		violations = append(violations, RangeViolation{Kind: RangeMinAfterMax})
	}
	return violations
}

// Contains reports whether a post with the given id and Unix send date lies
// inside every specified inclusive requested bound.
func (r RequestedRange) Contains(postID, date int64) bool {
	if r.Since != nil && date < *r.Since {
		return false
	}
	if r.Until != nil && date > *r.Until {
		return false
	}
	if r.MinPostID != nil && postID < *r.MinPostID {
		return false
	}
	if r.MaxPostID != nil && postID > *r.MaxPostID {
		return false
	}
	return true
}

// Coverage holds the exact extremes of the exported posts.
type Coverage struct {
	Complete     bool   `json:"complete"`
	OldestPostID *int64 `json:"oldestPostId"`
	NewestPostID *int64 `json:"newestPostId"`
	OldestPostAt *int64 `json:"oldestPostAt"`
	NewestPostAt *int64 `json:"newestPostAt"`
}

// Range pairs the requested bounds with the realised coverage.
type Range struct {
	Requested RequestedRange `json:"requested"`
	Coverage  Coverage       `json:"coverage"`
}

// Avatar is the sender portrait state. Available avatars are content addressed
// by the lowercase SHA-256 of the accepted bytes.
type Avatar struct {
	State     string `json:"state"`
	MediaType string `json:"mediaType,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
	Size      int64  `json:"size,omitempty"`
	Path      string `json:"path,omitempty"`
}

// Author is one distinct effective sender referenced by a thread message.
type Author struct {
	Title    string `json:"title"`
	Username string `json:"username,omitempty"`
	IsBot    *bool  `json:"isBot,omitempty"`
	Avatar   Avatar `json:"avatar"`
}

// Entity is a Telegram message entity in UTF-16 code-unit offsets.
type Entity struct {
	Type   string `json:"type"`
	Offset int    `json:"offset"`
	Length int    `json:"length"`
	URL    string `json:"url,omitempty"`
}

// Media is a media-presence and type marker.
type Media struct {
	Type string `json:"type"`
}

// Post is an original channel post.
type Post struct {
	ID              int64    `json:"id"`
	Date            int64    `json:"date"`
	EditedAt        *int64   `json:"editedAt,omitempty"`
	Text            string   `json:"text,omitempty"`
	Caption         string   `json:"caption,omitempty"`
	Entities        []Entity `json:"entities,omitempty"`
	CaptionEntities []Entity `json:"captionEntities,omitempty"`
	Media           *Media   `json:"media,omitempty"`
}

// ThreadMessage is one message in a discussion thread, including the
// automatic-forward root.
type ThreadMessage struct {
	ID                  int64    `json:"id"`
	SenderRef           string   `json:"senderRef"`
	ReplyToMessageID    *int64   `json:"replyToMessageId"`
	ThreadRootMessageID int64    `json:"threadRootMessageId"`
	Date                int64    `json:"date"`
	EditedAt            *int64   `json:"editedAt,omitempty"`
	Text                string   `json:"text,omitempty"`
	Caption             string   `json:"caption,omitempty"`
	Entities            []Entity `json:"entities,omitempty"`
	CaptionEntities     []Entity `json:"captionEntities,omitempty"`
	Media               *Media   `json:"media,omitempty"`
}

// Thread binds an original channel post to its discussion thread.
type Thread struct {
	PostID        int64           `json:"postId"`
	RootMessageID int64           `json:"rootMessageId"`
	Messages      []ThreadMessage `json:"messages"`
}

// Manifest is the root document of a telegram-history-bundle/v2 archive.
type Manifest struct {
	Format          string            `json:"format"`
	Version         int               `json:"version"`
	ExportedAt      int64             `json:"exportedAt"`
	Exporter        Exporter          `json:"exporter"`
	ExporterAccount Peer              `json:"exporterAccount"`
	Channel         Peer              `json:"channel"`
	Discussion      *Discussion       `json:"discussion"`
	Range           Range             `json:"range"`
	Authors         map[string]Author `json:"authors"`
	Posts           []Post            `json:"posts"`
	Threads         []Thread          `json:"threads"`
	// AvatarFiles carries the bytes for every distinct available avatar path.
	// It is never serialized into manifest.json.
	AvatarFiles map[string][]byte `json:"-"`
}

// NewManifest returns a manifest skeleton with the fixed envelope fields and
// non-nil empty collections, ready to be filled in by the exporter.
func NewManifest() *Manifest {
	return &Manifest{
		Format:     Format,
		Version:    Version,
		Exporter:   Exporter{Name: ExporterName, Version: ExporterVersion},
		Authors:    map[string]Author{},
		Posts:      []Post{},
		Threads:    []Thread{},
		Discussion: nil,
	}
}

var (
	usernamePattern   = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_]{0,63}$`)
	typedIDPattern    = regexp.MustCompile(`^(?:user:[1-9][0-9]*|chat:[1-9][0-9]*|channel:(?:megagroup|broadcast):[1-9][0-9]*)$`)
	entityTypePattern = regexp.MustCompile(`^[a-z][a-z0-9_]*$`)
	avatarNamePattern = regexp.MustCompile(`^avatars/[0-9a-f]{64}\.(jpg|png|webp|gif)$`)
)

// UserRef returns the typed peer id for a raw user id.
func UserRef(id int64) string { return fmt.Sprintf("user:%d", id) }

// ChannelRef returns the typed peer id for a broadcast channel id.
func ChannelRef(id int64) string { return fmt.Sprintf("channel:broadcast:%d", id) }

// SupergroupRef returns the typed peer id for a megagroup channel peer id.
func SupergroupRef(id int64) string { return fmt.Sprintf("channel:megagroup:%d", id) }

// BasicGroupRef returns the typed peer id for a basic group chat id.
func BasicGroupRef(id int64) string { return fmt.Sprintf("chat:%d", id) }

// ValidTypedID reports whether value is a canonical typed peer id with a
// positive JSON-safe raw MTProto id. A channel raw id is additionally bounded
// so its Bot API dialog id stays a JSON-safe integer.
func ValidTypedID(value string) bool {
	if !typedIDPattern.MatchString(value) {
		return false
	}
	rawID := value[strings.LastIndexByte(value, ':')+1:]
	id, err := strconv.ParseInt(rawID, 10, 64)
	if err != nil || id < 1 {
		return false
	}
	if strings.HasPrefix(value, "channel:") {
		return id <= MaxChannelRawID
	}
	return id <= MaxSafeInteger
}

// ValidUsername reports whether value is a canonical Telegram username
// without a leading @.
func ValidUsername(value string) bool { return usernamePattern.MatchString(value) }

// ValidEntityType reports whether value is a valid lowercase marker.
func ValidEntityType(value string) bool { return entityTypePattern.MatchString(value) }

// Int64Ptr returns a pointer to value. It is a convenience for building
// nullable manifest fields.
func Int64Ptr(value int64) *int64 { return &value }

// ComputeCoverage returns the coverage fields for the given posts. The posts
// slice may be in any order; only its values matter.
func ComputeCoverage(posts []Post) Coverage {
	coverage := Coverage{Complete: true}
	for i, post := range posts {
		if i == 0 {
			coverage.OldestPostID = Int64Ptr(post.ID)
			coverage.NewestPostID = Int64Ptr(post.ID)
			coverage.OldestPostAt = Int64Ptr(post.Date)
			coverage.NewestPostAt = Int64Ptr(post.Date)
			continue
		}
		if post.ID < *coverage.OldestPostID {
			coverage.OldestPostID = Int64Ptr(post.ID)
		}
		if post.ID > *coverage.NewestPostID {
			coverage.NewestPostID = Int64Ptr(post.ID)
		}
		if post.Date < *coverage.OldestPostAt {
			coverage.OldestPostAt = Int64Ptr(post.Date)
		}
		if post.Date > *coverage.NewestPostAt {
			coverage.NewestPostAt = Int64Ptr(post.Date)
		}
	}
	return coverage
}

// MarshalManifest validates the manifest, encodes it deterministically as
// indented UTF-8 JSON and enforces the uncompressed manifest budget.
func MarshalManifest(m *Manifest, limits Limits) ([]byte, error) {
	limits = limits.withDefaults()
	if err := Validate(m); err != nil {
		return nil, fmt.Errorf("refusing to write an invalid manifest: %w", err)
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(m); err != nil {
		return nil, fmt.Errorf("encode manifest: %w", err)
	}
	data := buf.Bytes()
	if int64(len(data)) > limits.MaxManifestBytes {
		return nil, budgetError(fmt.Sprintf("manifest is %d bytes, above the %d byte limit", len(data), limits.MaxManifestBytes))
	}
	return data, nil
}

// DecodeManifest strictly decodes one manifest document.
func DecodeManifest(data []byte) (*Manifest, error) {
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	var m Manifest
	if err := dec.Decode(&m); err != nil {
		return nil, err
	}
	var trailing any
	if err := dec.Decode(&trailing); !errors.Is(err, io.EOF) {
		return nil, errors.New("manifest has trailing data")
	}
	return &m, nil
}
