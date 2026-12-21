package exporter

import (
	"testing"

	"github.com/gotd/td/tg"
)

func metadataTestUser(id int64, min, applyMinPhoto bool, photo tg.UserProfilePhotoClass) *tg.User {
	user := &tg.User{ID: id, AccessHash: 99, FirstName: "Synthetic", Min: min, ApplyMinPhoto: applyMinPhoto, Photo: photo}
	user.SetFlags()
	return user
}

func metadataTestChannel(id int64, min bool, photo tg.ChatPhotoClass) *tg.Channel {
	channel := &tg.Channel{ID: id, AccessHash: 98, Title: "Synthetic", Broadcast: true, Min: min, Photo: photo}
	channel.SetFlags()
	return channel
}

func userPhotoID(user *tg.User) int64 {
	if user == nil {
		return 0
	}
	photo, ok := user.Photo.(*tg.UserProfilePhoto)
	if !ok || photo == nil {
		return 0
	}
	return photo.PhotoID
}

func channelPhotoID(channel *tg.Channel) int64 {
	if channel == nil {
		return 0
	}
	photo, ok := channel.Photo.(*tg.ChatPhoto)
	if !ok || photo == nil {
		return 0
	}
	return photo.PhotoID
}

func TestMetadataMergeNeverUsesStaleMinUserPhotos(t *testing.T) {
	t.Run("non-min photo wins over min in either order", func(t *testing.T) {
		current := metadataTestUser(501, false, false, &tg.UserProfilePhoto{PhotoID: 11})
		stale := metadataTestUser(501, true, false, &tg.UserProfilePhoto{PhotoID: 22})
		for _, order := range [][]*tg.User{{stale, current}, {current, stale}} {
			meta := newMetadata()
			for _, user := range order {
				meta.addUser(user)
			}
			if got := userPhotoID(meta.users[501]); got != 11 {
				t.Fatalf("merged photo id = %d, want current non-min photo 11", got)
			}
		}
	})

	t.Run("non-min empty photo is authoritative over min photos", func(t *testing.T) {
		currentEmpty := metadataTestUser(502, false, false, &tg.UserProfilePhotoEmpty{})
		stale := metadataTestUser(502, true, false, &tg.UserProfilePhoto{PhotoID: 22})
		for _, order := range [][]*tg.User{{stale, currentEmpty}, {currentEmpty, stale}} {
			meta := newMetadata()
			for _, user := range order {
				meta.addUser(user)
			}
			if got := userPhotoID(meta.users[502]); got != 0 {
				t.Fatalf("merged photo id = %d, want no photo from an authoritative empty non-min row", got)
			}
		}
	})

	t.Run("min photo is ignored unless ApplyMinPhoto is set", func(t *testing.T) {
		meta := newMetadata()
		meta.addUser(metadataTestUser(503, true, false, &tg.UserProfilePhoto{PhotoID: 22}))
		if got := userPhotoID(meta.users[503]); got != 0 {
			t.Fatalf("untrusted min photo id = %d, want ignored", got)
		}

		trusted := newMetadata()
		trusted.addUser(metadataTestUser(503, true, true, &tg.UserProfilePhoto{PhotoID: 33}))
		if got := userPhotoID(trusted.users[503]); got != 33 {
			t.Fatalf("ApplyMinPhoto min photo id = %d, want 33", got)
		}
		trusted.addUser(metadataTestUser(503, false, false, &tg.UserProfilePhotoEmpty{}))
		if got := userPhotoID(trusted.users[503]); got != 0 {
			t.Fatalf("non-min empty row did not supersede trusted min photo: id %d", got)
		}
	})

	t.Run("later min row does not overwrite a refreshed non-min photo", func(t *testing.T) {
		meta := newMetadata()
		meta.addUser(metadataTestUser(504, false, false, &tg.UserProfilePhoto{PhotoID: 44}))
		meta.addUser(metadataTestUser(504, true, true, &tg.UserProfilePhoto{PhotoID: 55}))
		if got := userPhotoID(meta.users[504]); got != 44 {
			t.Fatalf("merged photo id = %d, want authoritative non-min 44", got)
		}
	})
}

func TestMetadataMergeNeverUsesMinChannelPhotos(t *testing.T) {
	meta := newMetadata()
	meta.addChats([]tg.ChatClass{metadataTestChannel(601, true, &tg.ChatPhoto{PhotoID: 77})})
	if got := channelPhotoID(meta.channels[601]); got != 0 {
		t.Fatalf("min-only channel photo id = %d, want ignored", got)
	}

	current := metadataTestChannel(601, false, &tg.ChatPhoto{PhotoID: 88})
	meta.addChats([]tg.ChatClass{current})
	if got := channelPhotoID(meta.channels[601]); got != 88 {
		t.Fatalf("refreshed channel photo id = %d, want 88", got)
	}
	meta.addChats([]tg.ChatClass{metadataTestChannel(601, true, &tg.ChatPhoto{PhotoID: 99})})
	if got := channelPhotoID(meta.channels[601]); got != 88 {
		t.Fatalf("channel photo id after later min row = %d, want authoritative 88", got)
	}

	empty := newMetadata()
	emptyCurrent := metadataTestChannel(602, false, &tg.ChatPhotoEmpty{})
	empty.addChats([]tg.ChatClass{emptyCurrent})
	empty.addChats([]tg.ChatClass{metadataTestChannel(602, true, &tg.ChatPhoto{PhotoID: 77})})
	if got := channelPhotoID(empty.channels[602]); got != 0 {
		t.Fatalf("min channel photo backfilled an authoritative empty non-min photo: id %d", got)
	}
}
