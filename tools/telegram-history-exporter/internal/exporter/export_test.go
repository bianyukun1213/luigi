package exporter

import (
	"testing"

	"github.com/gotd/td/tg"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/bundle"
)

func documentWith(attributes ...tg.DocumentAttributeClass) *tg.MessageMediaDocument {
	doc := &tg.Document{ID: 1, AccessHash: 2, MimeType: "application/octet-stream", Size: 3, Attributes: attributes}
	doc.SetFlags()
	media := &tg.MessageMediaDocument{Document: doc}
	media.SetFlags()
	return media
}

func TestMediaMarkerMapping(t *testing.T) {
	tests := []struct {
		name  string
		media tg.MessageMediaClass
		want  string
	}{
		{"nil", nil, ""},
		{"empty", &tg.MessageMediaEmpty{}, ""},
		{"webpage", &tg.MessageMediaWebPage{}, ""},
		{"photo", &tg.MessageMediaPhoto{}, "photo"},
		{"video document", documentWith(&tg.DocumentAttributeVideo{}), "video"},
		{"video note", documentWith(&tg.DocumentAttributeVideo{RoundMessage: true}), "video"},
		{"audio", documentWith(&tg.DocumentAttributeAudio{}), "audio"},
		{"voice", documentWith(&tg.DocumentAttributeAudio{Voice: true}), "audio"},
		{"sticker", documentWith(&tg.DocumentAttributeSticker{Alt: "x"}), "sticker"},
		{"animated", documentWith(&tg.DocumentAttributeAnimated{}), "gif"},
		{"plain document", documentWith(), "document"},
		{"nil document", &tg.MessageMediaDocument{}, "document"},
		{"poll", &tg.MessageMediaPoll{}, "poll"},
		{"geo", &tg.MessageMediaGeo{}, "geo"},
		{"dice", &tg.MessageMediaDice{}, "dice"},
		{"contact", &tg.MessageMediaContact{}, "contact"},
		{"venue", &tg.MessageMediaVenue{}, "venue"},
		{"game", &tg.MessageMediaGame{}, "game"},
		{"invoice", &tg.MessageMediaInvoice{}, "invoice"},
		{"geo live", &tg.MessageMediaGeoLive{}, "geo_live"},
		{"story", &tg.MessageMediaStory{}, "story"},
		{"giveaway", &tg.MessageMediaGiveaway{}, "giveaway"},
		{"giveaway results", &tg.MessageMediaGiveawayResults{}, "giveaway_results"},
		{"paid media", &tg.MessageMediaPaidMedia{}, "paid_media"},
		{"todo", &tg.MessageMediaToDo{}, "todo"},
		{"video stream", &tg.MessageMediaVideoStream{}, "video_stream"},
		{"widget", &tg.MessageMediaWidget{}, "widget"},
		{"unsupported", &tg.MessageMediaUnsupported{}, "unsupported"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := MediaMarker(tc.media); got != tc.want {
				t.Fatalf("MediaMarker = %q, want %q", got, tc.want)
			}
		})
	}
}

func setMessageFlags(message *tg.Message) *tg.Message {
	message.SetFlags()
	return message
}

func TestConvertPostTextCaptionMediaOnlyAndWebPage(t *testing.T) {
	t.Run("text with entities and edit", func(t *testing.T) {
		message := setMessageFlags(&tg.Message{
			ID:       401,
			Date:     1797900000,
			Message:  "hello world",
			Entities: []tg.MessageEntityClass{&tg.MessageEntityBold{Offset: 0, Length: 5}, &tg.MessageEntityURL{Offset: 6, Length: 5}},
			EditDate: 1797900050,
		})
		post, err := ConvertPost(message)
		if err != nil {
			t.Fatalf("ConvertPost: %v", err)
		}
		if post.Text != "hello world" || post.Caption != "" || post.Media != nil {
			t.Fatalf("unexpected content: %+v", post)
		}
		if len(post.Entities) != 2 || post.Entities[0].Type != "bold" || post.Entities[1].Type != "url" || post.Entities[0].URL != "" {
			t.Fatalf("unexpected entities: %+v", post.Entities)
		}
		if post.EditedAt == nil || *post.EditedAt != 1797900050 {
			t.Fatalf("unexpected editedAt: %v", post.EditedAt)
		}
	})

	t.Run("caption with entities and video", func(t *testing.T) {
		message := setMessageFlags(&tg.Message{
			ID:       402,
			Date:     1797901000,
			Message:  "watch this",
			Entities: []tg.MessageEntityClass{&tg.MessageEntityTextURL{Offset: 0, Length: 5, URL: "https://example.test/watch"}},
			Media:    documentWith(&tg.DocumentAttributeVideo{}),
		})
		post, err := ConvertPost(message)
		if err != nil {
			t.Fatalf("ConvertPost: %v", err)
		}
		if post.Text != "" || post.Caption != "watch this" || post.Media == nil || post.Media.Type != "video" {
			t.Fatalf("unexpected content: %+v", post)
		}
		if len(post.Entities) != 0 || len(post.CaptionEntities) != 1 || post.CaptionEntities[0].Type != "text_link" || post.CaptionEntities[0].URL != "https://example.test/watch" {
			t.Fatalf("unexpected caption entities: %+v", post.CaptionEntities)
		}
	})

	t.Run("media only has marker and no body", func(t *testing.T) {
		message := setMessageFlags(&tg.Message{ID: 403, Date: 100, Media: &tg.MessageMediaPhoto{}})
		post, err := ConvertPost(message)
		if err != nil {
			t.Fatalf("ConvertPost: %v", err)
		}
		if post.Text != "" || post.Caption != "" || post.Media == nil || post.Media.Type != "photo" {
			t.Fatalf("unexpected media-only post: %+v", post)
		}
	})

	t.Run("webpage preview stays text", func(t *testing.T) {
		message := setMessageFlags(&tg.Message{
			ID:       404,
			Date:     100,
			Message:  "read https://example.test",
			Media:    &tg.MessageMediaWebPage{},
			Entities: []tg.MessageEntityClass{&tg.MessageEntityURL{Offset: 5, Length: 20}},
		})
		post, err := ConvertPost(message)
		if err != nil {
			t.Fatalf("ConvertPost: %v", err)
		}
		if post.Text != "read https://example.test" || post.Caption != "" || post.Media != nil {
			t.Fatalf("webpage preview was treated as media: %+v", post)
		}
		if len(post.Entities) != 1 || post.Entities[0].Type != "url" {
			t.Fatalf("unexpected entities: %+v", post.Entities)
		}
	})

	t.Run("edit date before date is omitted", func(t *testing.T) {
		message := setMessageFlags(&tg.Message{ID: 405, Date: 200, Message: "x", EditDate: 100})
		post, err := ConvertPost(message)
		if err != nil {
			t.Fatalf("ConvertPost: %v", err)
		}
		if post.EditedAt != nil {
			t.Fatalf("editedAt %d should have been omitted", *post.EditedAt)
		}
	})

	t.Run("entities without body fail", func(t *testing.T) {
		message := setMessageFlags(&tg.Message{ID: 406, Date: 100, Media: &tg.MessageMediaPhoto{}, Entities: []tg.MessageEntityClass{&tg.MessageEntityBold{Offset: 0, Length: 1}}})
		if _, err := ConvertPost(message); err == nil {
			t.Fatal("entities without caption were accepted")
		}
	})
}

func TestConvertEntitiesUsesUTF16OffsetsAndValidatesRanges(t *testing.T) {
	text := "🎉abc"
	if bundle.UTF16Length(text) != 5 {
		t.Fatalf("UTF16Length = %d, want 5", bundle.UTF16Length(text))
	}
	entities, err := ConvertEntities([]tg.MessageEntityClass{
		&tg.MessageEntityBold{Offset: 0, Length: 2},
		&tg.MessageEntityTextURL{Offset: 3, Length: 2, URL: "https://example.test"},
	}, text)
	if err != nil {
		t.Fatalf("ConvertEntities: %v", err)
	}
	if len(entities) != 2 || entities[0].Type != "bold" || entities[0].URL != "" {
		t.Fatalf("unexpected entities: %+v", entities)
	}
	if entities[1].Type != "text_link" || entities[1].URL != "https://example.test" || entities[1].Offset != 3 || entities[1].Length != 2 {
		t.Fatalf("unexpected text_link: %+v", entities[1])
	}
	// Offset 4 is inside the UTF-16 text but past the rune count (4). It is
	// valid because Telegram and the contract count UTF-16 code units.
	if _, err := ConvertEntities([]tg.MessageEntityClass{&tg.MessageEntityItalic{Offset: 4, Length: 1}}, text); err != nil {
		t.Fatalf("valid UTF-16 entity rejected: %v", err)
	}
	if _, err := ConvertEntities([]tg.MessageEntityClass{&tg.MessageEntityItalic{Offset: 5, Length: 1}}, text); err == nil {
		t.Fatal("out-of-range UTF-16 entity was accepted")
	}
	if _, err := ConvertEntities([]tg.MessageEntityClass{&tg.MessageEntityTextURL{Offset: 0, Length: 1}}, text); err == nil {
		t.Fatal("text_link without url was accepted")
	}
	if _, err := ConvertEntities([]tg.MessageEntityClass{&tg.MessageEntityBold{Offset: -1, Length: 1}}, text); err == nil {
		t.Fatal("negative entity offset was accepted")
	}
	if _, err := ConvertEntities([]tg.MessageEntityClass{&tg.MessageEntityBold{Offset: 0, Length: 0}}, text); err == nil {
		t.Fatal("zero-length entity was accepted")
	}
}

func TestConvertEntitiesCoversEntityTypeNames(t *testing.T) {
	raw := []tg.MessageEntityClass{
		&tg.MessageEntityUnknown{Offset: 0, Length: 1},
		&tg.MessageEntityMention{Offset: 0, Length: 1},
		&tg.MessageEntityHashtag{Offset: 0, Length: 1},
		&tg.MessageEntityBotCommand{Offset: 0, Length: 1},
		&tg.MessageEntityURL{Offset: 0, Length: 1},
		&tg.MessageEntityEmail{Offset: 0, Length: 1},
		&tg.MessageEntityBold{Offset: 0, Length: 1},
		&tg.MessageEntityItalic{Offset: 0, Length: 1},
		&tg.MessageEntityCode{Offset: 0, Length: 1},
		&tg.MessageEntityPre{Offset: 0, Length: 1},
		&tg.MessageEntityTextURL{Offset: 0, Length: 1, URL: "https://example.test"},
		&tg.MessageEntityMentionName{Offset: 0, Length: 1, UserID: 1},
		&tg.MessageEntityPhone{Offset: 0, Length: 1},
		&tg.MessageEntityCashtag{Offset: 0, Length: 1},
		&tg.MessageEntityUnderline{Offset: 0, Length: 1},
		&tg.MessageEntityStrike{Offset: 0, Length: 1},
		&tg.MessageEntityBankCard{Offset: 0, Length: 1},
		&tg.MessageEntitySpoiler{Offset: 0, Length: 1},
		&tg.MessageEntityCustomEmoji{Offset: 0, Length: 1, DocumentID: 1},
		&tg.MessageEntityBlockquote{Offset: 0, Length: 1},
		&tg.MessageEntityFormattedDate{Offset: 0, Length: 1},
		&tg.MessageEntityDiffInsert{Offset: 0, Length: 1},
		&tg.MessageEntityDiffReplace{Offset: 0, Length: 1},
		&tg.MessageEntityDiffDelete{Offset: 0, Length: 1},
		&tg.MessageEntityTonAddress{Offset: 0, Length: 1},
	}
	want := []string{
		"unknown", "mention", "hashtag", "bot_command", "url", "email", "bold", "italic", "code", "pre",
		"text_link", "mention_name", "phone", "cashtag", "underline", "strike", "bank_card", "spoiler",
		"custom_emoji", "blockquote", "formatted_date", "diff_insert", "diff_replace", "diff_delete", "ton_address",
	}
	converted, err := ConvertEntities(raw, "x")
	if err != nil {
		t.Fatalf("ConvertEntities: %v", err)
	}
	if len(converted) != len(want) {
		t.Fatalf("converted %d entities, want %d", len(converted), len(want))
	}
	for i, name := range want {
		if converted[i].Type != name {
			t.Fatalf("entity %d type = %q, want %q", i, converted[i].Type, name)
		}
		if name == "text_link" {
			if converted[i].URL == "" {
				t.Fatal("text_link lost its url")
			}
		} else if converted[i].URL != "" {
			t.Fatalf("entity %q carries a url", name)
		}
	}
}

func TestThreadMessageReplyRootAndEditedRules(t *testing.T) {
	root := setMessageFlags(&tg.Message{ID: 70, Date: 100, Message: "root", FromID: &tg.PeerChannel{ChannelID: 1}})
	rootMessage, err := convertThreadMessage(root, 70, "channel:broadcast:1")
	if err != nil {
		t.Fatalf("convert root: %v", err)
	}
	if rootMessage.ReplyToMessageID != nil {
		t.Fatalf("root replyToMessageId = %d, want nil", *rootMessage.ReplyToMessageID)
	}
	if rootMessage.ThreadRootMessageID != 70 {
		t.Fatalf("root threadRootMessageId = %d, want 70", rootMessage.ThreadRootMessageID)
	}

	replyHeader := &tg.MessageReplyHeader{ReplyToMsgID: 70}
	replyHeader.SetFlags()
	reply := setMessageFlags(&tg.Message{
		ID:       71,
		Date:     100,
		Message:  "comment",
		FromID:   &tg.PeerUser{UserID: 5},
		ReplyTo:  replyHeader,
		EditDate: 120,
	})
	replyMessage, err := convertThreadMessage(reply, 70, "user:5")
	if err != nil {
		t.Fatalf("convert reply: %v", err)
	}
	if replyMessage.ReplyToMessageID == nil || *replyMessage.ReplyToMessageID != 70 {
		t.Fatalf("reply parent = %v, want 70", replyMessage.ReplyToMessageID)
	}
	if replyMessage.ThreadRootMessageID != 70 {
		t.Fatalf("reply thread root = %d, want 70", replyMessage.ThreadRootMessageID)
	}
	if replyMessage.EditedAt == nil || *replyMessage.EditedAt != 120 {
		t.Fatalf("reply editedAt = %v, want 120", replyMessage.EditedAt)
	}

	nestedHeader := &tg.MessageReplyHeader{ReplyToMsgID: 71, ReplyToTopID: 70}
	nestedHeader.SetFlags()
	nested := setMessageFlags(&tg.Message{ID: 72, Date: 100, Message: "nested", ReplyTo: nestedHeader})
	nestedMessage, err := convertThreadMessage(nested, 70, "user:6")
	if err != nil {
		t.Fatalf("convert nested: %v", err)
	}
	if nestedMessage.ReplyToMessageID == nil || *nestedMessage.ReplyToMessageID != 71 {
		t.Fatalf("nested immediate parent = %v, want 71", nestedMessage.ReplyToMessageID)
	}
}

func TestNormalizeChannelSelector(t *testing.T) {
	valid := map[string]string{
		"@Synthetic_Channel":                                "synthetic_channel",
		"  @synthetic_channel  ":                            "synthetic_channel",
		"https://t.me/Synthetic_Channel/?utm_source=x#frag": "synthetic_channel",
		"http://t.me/synthetic_channel":                     "synthetic_channel",
		"t.me/Synthetic_Channel/":                           "synthetic_channel",
		"www.t.me/Synthetic_Channel":                        "synthetic_channel",
		"https://telegram.me/Synthetic_Channel":             "synthetic_channel",
	}
	for raw, want := range valid {
		got, err := NormalizeChannelSelector(raw)
		if err != nil {
			t.Fatalf("NormalizeChannelSelector(%q): %v", raw, err)
		}
		if got != want {
			t.Fatalf("NormalizeChannelSelector(%q) = %q, want %q", raw, got, want)
		}
	}
	invalid := []string{
		"",
		"   ",
		"12345",
		"@12345",
		"https://t.me/12345",
		"https://t.me/+invite-hash",
		"t.me/+invite-hash",
		"https://t.me/joinchat/abcdef",
		"t.me/joinchat",
		"https://example.com/channel",
		"https://t.me/synthetic_channel/123",
		"https://t.me/c/123/4",
		"synthetic_channel",
		"https://t.me/",
		"ftp://t.me/synthetic_channel",
		"https://t.me/joinchat",
	}
	for _, raw := range invalid {
		if got, err := NormalizeChannelSelector(raw); err == nil {
			t.Fatalf("NormalizeChannelSelector(%q) = %q, want error", raw, got)
		}
	}
}
