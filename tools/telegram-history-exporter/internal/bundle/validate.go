package bundle

import (
	"fmt"
	"sort"
	"strings"
	"unicode/utf16"
)

// UTF16Length returns the length of s in UTF-16 code units, matching
// Telegram entity offsets and JavaScript string lengths.
func UTF16Length(s string) int {
	return len(utf16.Encode([]rune(s)))
}

// Validate checks the manifest against the telegram-history-bundle/v1
// contract rules. It is the producer-side self-check; the archive verifier
// additionally checks entry names, budgets and avatar bytes.
func Validate(m *Manifest) error {
	if m == nil {
		return fmt.Errorf("manifest is nil")
	}
	var issues []string
	add := func(format string, args ...any) {
		issues = append(issues, fmt.Sprintf(format, args...))
	}

	if m.Format != Format {
		add("$.format: expected %q", Format)
	}
	if m.Version != Version {
		add("$.version: expected %d", Version)
	}
	if !validUnixTime(m.ExportedAt) {
		add("$.exportedAt: expected Unix seconds between 0 and %d", MaxSafeInteger)
	}
	if !isTrimmedText(m.Exporter.Name) {
		add("$.exporter.name: expected non-empty trimmed text")
	}
	if !isTrimmedText(m.Exporter.Version) {
		add("$.exporter.version: expected non-empty trimmed text")
	}

	validatePeerFacts := func(path, kind string, id int64, title, username string) {
		if kind != "user" && kind != "channel" && kind != "chat" {
			add("%s.kind: unexpected peer kind %q", path, kind)
		}
		if !validPositiveID(id) {
			add("%s.id: expected positive integer up to %d", path, MaxSafeInteger)
		}
		if title != "" && !isTrimmedText(title) {
			add("%s.title: expected non-empty trimmed text when present", path)
		}
		if username != "" && !ValidUsername(username) {
			add("%s.username: expected a Telegram username without @", path)
		}
	}

	if m.ExporterAccount.Kind != "user" {
		add("$.exporterAccount.kind: expected user")
	}
	validatePeerFacts("$.exporterAccount", m.ExporterAccount.Kind, m.ExporterAccount.ID, m.ExporterAccount.Title, m.ExporterAccount.Username)
	if m.Channel.Kind != "channel" {
		add("$.channel.kind: expected channel")
	}
	validatePeerFacts("$.channel", m.Channel.Kind, m.Channel.ID, m.Channel.Title, m.Channel.Username)
	if m.Discussion != nil {
		if m.Discussion.Kind != "chat" {
			add("$.discussion.kind: expected chat")
		}
		if m.Discussion.ChatType != "supergroup" {
			add("$.discussion.chatType: expected supergroup")
		}
		if !validPositiveID(m.Discussion.ID) {
			add("$.discussion.id: expected positive integer")
		}
		if m.Discussion.Title != "" && !isTrimmedText(m.Discussion.Title) {
			add("$.discussion.title: expected non-empty trimmed text when present")
		}
		if m.Discussion.Username != "" && !ValidUsername(m.Discussion.Username) {
			add("$.discussion.username: expected a Telegram username without @")
		}
	}

	requested := m.Range.Requested
	for name, value := range map[string]*int64{
		"since":     requested.Since,
		"until":     requested.Until,
		"minPostId": requested.MinPostID,
		"maxPostId": requested.MaxPostID,
	} {
		if value == nil {
			continue
		}
		if name == "since" || name == "until" {
			if !validUnixTime(*value) {
				add("$.range.requested.%s: expected Unix seconds or null", name)
			}
		} else if !validPositiveID(*value) {
			add("$.range.requested.%s: expected positive integer or null", name)
		}
	}
	if requested.Since != nil && requested.Until != nil && *requested.Since > *requested.Until {
		add("$.range.requested: since is after until")
	}
	if requested.MinPostID != nil && requested.MaxPostID != nil && *requested.MinPostID > *requested.MaxPostID {
		add("$.range.requested: minPostId is after maxPostId")
	}

	if m.Authors == nil {
		add("$.authors: expected an object keyed by typed id")
	}
	if m.Posts == nil {
		add("$.posts: expected an array")
	}
	if m.Threads == nil {
		add("$.threads: expected an array")
	}

	// Posts.
	postByID := make(map[int64]Post, len(m.Posts))
	previousPostID := int64(0)
	for index, post := range m.Posts {
		path := fmt.Sprintf("$.posts[%d]", index)
		if !validPositiveID(post.ID) {
			add("%s.id: expected positive integer", path)
		}
		if !validUnixTime(post.Date) {
			add("%s.date: expected Unix seconds", path)
		}
		if index > 0 && post.ID <= previousPostID {
			add("%s.id: posts must ascend by distinct id", path)
		}
		previousPostID = post.ID
		if _, duplicate := postByID[post.ID]; duplicate {
			add("%s.id: post id %d repeats", path, post.ID)
		}
		postByID[post.ID] = post
		validateContent(path, post.Date, post.EditedAt, post.Text, post.Caption, post.Entities, post.CaptionEntities, post.Media, add)
		if (requested.Since != nil && post.Date < *requested.Since) ||
			(requested.Until != nil && post.Date > *requested.Until) ||
			(requested.MinPostID != nil && post.ID < *requested.MinPostID) ||
			(requested.MaxPostID != nil && post.ID > *requested.MaxPostID) {
			add("%s: post %d lies outside the requested range", path, post.ID)
		}
	}

	// Coverage.
	coverage := m.Range.Coverage
	if !coverage.Complete {
		add("$.range.coverage.complete: expected true")
	}
	expected := ComputeCoverage(m.Posts)
	checkCoverageBound := func(name string, got, want *int64) {
		if got == nil && want == nil {
			return
		}
		if got == nil || want == nil || *got != *want {
			add("$.range.coverage.%s: does not match the exported posts", name)
		}
	}
	checkCoverageBound("oldestPostId", coverage.OldestPostID, expected.OldestPostID)
	checkCoverageBound("newestPostId", coverage.NewestPostID, expected.NewestPostID)
	checkCoverageBound("oldestPostAt", coverage.OldestPostAt, expected.OldestPostAt)
	checkCoverageBound("newestPostAt", coverage.NewestPostAt, expected.NewestPostAt)

	// Authors.
	referenced := map[string]bool{}
	authorKeys := make([]string, 0, len(m.Authors))
	for key := range m.Authors {
		authorKeys = append(authorKeys, key)
	}
	sort.Strings(authorKeys)
	for _, key := range authorKeys {
		author := m.Authors[key]
		path := "$.authors[" + key + "]"
		kind := ""
		switch {
		case strings.HasPrefix(key, "user:"):
			kind = "user"
		case strings.HasPrefix(key, "channel:"):
			kind = "channel"
		case strings.HasPrefix(key, "chat:"):
			kind = "chat"
		}
		if !ValidTypedID(key) {
			add("%s: invalid typed id key", path)
		}
		if !isTrimmedText(author.Title) {
			add("%s.title: expected required non-empty trimmed text", path)
		}
		if author.Username != "" && !ValidUsername(author.Username) {
			add("%s.username: expected a Telegram username without @", path)
		}
		if author.IsBot != nil && kind != "user" {
			add("%s.isBot: only user authors carry isBot", path)
		}
		validateAvatar(path+".avatar", author.Avatar, add)
	}

	// Threads.
	threadPostIDs := map[int64]bool{}
	allMessageIDs := map[int64]bool{}
	previousThreadPostID := int64(0)
	for threadIndex, thread := range m.Threads {
		path := fmt.Sprintf("$.threads[%d]", threadIndex)
		if !validPositiveID(thread.PostID) {
			add("%s.postId: expected positive integer", path)
		}
		if !validPositiveID(thread.RootMessageID) {
			add("%s.rootMessageId: expected positive integer", path)
		}
		if threadIndex > 0 && thread.PostID <= previousThreadPostID {
			add("%s.postId: threads must ascend by distinct postId", path)
		}
		previousThreadPostID = thread.PostID
		if threadPostIDs[thread.PostID] {
			add("%s.postId: duplicate thread for post %d", path, thread.PostID)
		}
		threadPostIDs[thread.PostID] = true
		if _, ok := postByID[thread.PostID]; !ok {
			add("%s.postId: post %d is absent from posts", path, thread.PostID)
		}
		if len(thread.Messages) < 2 {
			add("%s.messages: expected the root plus at least one comment", path)
		}

		messageByID := map[int64]ThreadMessage{}
		previousMessageID := int64(0)
		for messageIndex, message := range thread.Messages {
			messagePath := fmt.Sprintf("%s.messages[%d]", path, messageIndex)
			if !validPositiveID(message.ID) {
				add("%s.id: expected positive integer", messagePath)
			}
			if messageIndex > 0 && message.ID <= previousMessageID {
				add("%s.id: thread messages must ascend by distinct id", messagePath)
			}
			previousMessageID = message.ID
			if _, duplicate := messageByID[message.ID]; duplicate {
				add("%s.id: discussion message id %d repeats", messagePath, message.ID)
			}
			if allMessageIDs[message.ID] {
				add("%s.id: discussion message id %d repeats in another thread", messagePath, message.ID)
			}
			allMessageIDs[message.ID] = true
			messageByID[message.ID] = message
			if !ValidTypedID(message.SenderRef) {
				add("%s.senderRef: expected a typed peer id", messagePath)
			}
			referenced[message.SenderRef] = true
			if _, ok := m.Authors[message.SenderRef]; !ok {
				add("%s.senderRef: sender %s is absent from authors", messagePath, message.SenderRef)
			}
			if message.ReplyToMessageID != nil && !validPositiveID(*message.ReplyToMessageID) {
				add("%s.replyToMessageId: expected a positive integer or null", messagePath)
			}
			if !validPositiveID(message.ThreadRootMessageID) {
				add("%s.threadRootMessageId: expected positive integer", messagePath)
			}
			if message.ThreadRootMessageID != thread.RootMessageID {
				add("%s.threadRootMessageId: expected the thread root %d", messagePath, thread.RootMessageID)
			}
			if !validUnixTime(message.Date) {
				add("%s.date: expected Unix seconds", messagePath)
			}
			validateContent(messagePath, message.Date, message.EditedAt, message.Text, message.Caption, message.Entities, message.CaptionEntities, message.Media, add)
		}

		root, rootFound := messageByID[thread.RootMessageID]
		if !rootFound {
			add("%s.rootMessageId: no thread message has id %d", path, thread.RootMessageID)
		} else {
			if len(thread.Messages) == 0 || thread.Messages[0].ID != thread.RootMessageID {
				add("%s: the automatic-forward root must be the first message", path)
			}
			if root.ReplyToMessageID != nil {
				add("%s: the automatic-forward root replies to nothing", path)
			}
			if root.SenderRef != ChannelRef(m.Channel.ID) {
				add("%s: the automatic-forward root must be sent by %s", path, ChannelRef(m.Channel.ID))
			}
		}
		for _, message := range thread.Messages {
			if message.ID == thread.RootMessageID {
				continue
			}
			if message.ReplyToMessageID == nil {
				add("%s.messages[id=%d].replyToMessageId: a comment must name its immediate parent", path, message.ID)
				continue
			}
			parent, ok := messageByID[*message.ReplyToMessageID]
			if !ok {
				add("%s.messages[id=%d].replyToMessageId: parent message %d is absent from the same thread", path, message.ID, *message.ReplyToMessageID)
			} else if parent.ID >= message.ID {
				add("%s.messages[id=%d].replyToMessageId: parent %d does not precede message %d", path, message.ID, parent.ID, message.ID)
			}
		}
	}
	for _, post := range m.Posts {
		if !threadPostIDs[post.ID] {
			add("$.posts[id=%d]: post has no thread", post.ID)
		}
	}
	for key := range m.Authors {
		if !referenced[key] {
			add("$.authors[%s]: no thread message uses this sender", key)
		}
	}

	if len(issues) > 0 {
		if len(issues) > 8 {
			issues = append(issues[:8], fmt.Sprintf("... and %d more", len(issues)-8))
		}
		return fmt.Errorf("manifest violates %s/v%d: %s", Format, Version, strings.Join(issues, "; "))
	}
	return nil
}

func validateContent(
	path string,
	date int64,
	editedAt *int64,
	text, caption string,
	entities, captionEntities []Entity,
	media *Media,
	add func(string, ...any),
) {
	if text != "" && caption != "" {
		add("%s: text and caption are mutually exclusive", path)
	}
	if editedAt != nil {
		if !validUnixTime(*editedAt) {
			add("%s.editedAt: expected Unix seconds", path)
		} else if *editedAt < date {
			add("%s.editedAt: precedes date", path)
		}
	}
	validateEntityList := func(field, owner string, list []Entity) {
		if list == nil {
			return
		}
		if len(list) == 0 {
			add("%s.%s: expected a non-empty array when present", path, field)
			return
		}
		if owner == "" {
			add("%s.%s: requires %s", path, field, map[string]string{"entities": "text", "captionEntities": "caption"}[field])
			return
		}
		ownerLength := UTF16Length(owner)
		for index, entity := range list {
			entityPath := fmt.Sprintf("%s.%s[%d]", path, field, index)
			if !ValidEntityType(entity.Type) {
				add("%s.type: expected a lowercase entity type", entityPath)
			}
			if entity.Offset < 0 {
				add("%s.offset: expected a non-negative integer", entityPath)
			}
			if entity.Length < 1 {
				add("%s.length: expected a positive integer", entityPath)
			}
			if entity.Offset+entity.Length > ownerLength {
				add("%s: entity range exceeds the %d UTF-16 unit text", entityPath, ownerLength)
			}
			if entity.Type == "text_link" {
				if entity.URL == "" {
					add("%s.url: text_link requires a url", entityPath)
				}
			} else if entity.URL != "" {
				add("%s.url: only text_link carries a url", entityPath)
			}
		}
	}
	validateEntityList("entities", text, entities)
	validateEntityList("captionEntities", caption, captionEntities)
	if media != nil && !ValidEntityType(media.Type) {
		add("%s.media.type: expected a lowercase media marker", path)
	}
}

func validateAvatar(path string, avatar Avatar, add func(string, ...any)) {
	switch avatar.State {
	case AvatarStateAvailable:
		extension := ""
		switch avatar.MediaType {
		case "image/jpeg":
			extension = "jpg"
		case "image/png":
			extension = "png"
		case "image/webp":
			extension = "webp"
		case "image/gif":
			extension = "gif"
		default:
			add("%s.mediaType: expected image/jpeg, image/png, image/webp or image/gif", path)
		}
		if !isLowerHex64(avatar.SHA256) {
			add("%s.sha256: expected 64 lowercase hex characters", path)
		}
		if avatar.Size < 1 || avatar.Size > MaxAvatarBytes {
			add("%s.size: expected 1..%d", path, MaxAvatarBytes)
		}
		expected := "avatars/" + avatar.SHA256 + "." + extension
		if extension == "" || avatar.Path != expected {
			add("%s.path: expected %s", path, expected)
		}
	case AvatarStateNone, AvatarStateUnavailable:
		if avatar.MediaType != "" || avatar.SHA256 != "" || avatar.Size != 0 || avatar.Path != "" {
			add("%s: %s avatars carry only the state", path, avatar.State)
		}
	default:
		add("%s.state: expected available, none or unavailable", path)
	}
}

func isTrimmedText(value string) bool {
	return value != "" && strings.TrimSpace(value) == value
}

func validUnixTime(value int64) bool {
	return value >= 0 && value <= MaxSafeInteger
}

func validPositiveID(value int64) bool {
	return value >= 1 && value <= MaxSafeInteger
}

func isLowerHex64(value string) bool {
	if len(value) != 64 {
		return false
	}
	for _, c := range value {
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}
