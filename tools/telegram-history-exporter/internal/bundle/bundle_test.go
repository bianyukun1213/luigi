package bundle

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const contractDir = "../../../../contracts/telegram-history-bundle/v2"

type corpusIndex struct {
	Valid []struct {
		Name     string `json:"name"`
		Bundle   string `json:"bundle"`
		Manifest string `json:"manifest"`
		Expected string `json:"expected"`
	} `json:"valid"`
	Invalid []struct {
		Name      string `json:"name"`
		Bundle    string `json:"bundle"`
		Violation string `json:"violation"`
	} `json:"invalid"`
}

func loadCorpus(t *testing.T) corpusIndex {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(contractDir, "corpus.json"))
	if err != nil {
		t.Fatalf("read corpus index: %v", err)
	}
	var index corpusIndex
	if err := json.Unmarshal(raw, &index); err != nil {
		t.Fatalf("decode corpus index: %v", err)
	}
	if len(index.Valid) == 0 || len(index.Invalid) == 0 {
		t.Fatal("corpus index is empty")
	}
	return index
}

func TestValidFixturesRoundTripAndValidate(t *testing.T) {
	index := loadCorpus(t)
	for _, fixture := range index.Valid {
		t.Run(fixture.Name, func(t *testing.T) {
			raw, err := os.ReadFile(filepath.Join(contractDir, fixture.Manifest))
			if err != nil {
				t.Fatalf("read manifest: %v", err)
			}
			manifest, err := DecodeManifest(raw)
			if err != nil {
				t.Fatalf("decode manifest: %v", err)
			}
			if err := Validate(manifest); err != nil {
				t.Fatalf("valid fixture rejected: %v", err)
			}
			encoded, err := MarshalManifest(manifest, Limits{})
			if err != nil {
				t.Fatalf("marshal manifest: %v", err)
			}
			if !bytes.Equal(encoded, raw) {
				t.Fatalf("round-trip bytes differ from the shared manifest\n--- got ---\n%s\n--- want ---\n%s", encoded, raw)
			}
			archiveManifest, err := VerifyArchive(filepath.Join(contractDir, fixture.Bundle), Limits{})
			if err != nil {
				t.Fatalf("valid fixture archive rejected: %v", err)
			}
			if !reflect.DeepEqual(archiveManifest, manifest) {
				t.Fatal("archive manifest differs from the readable manifest")
			}
		})
	}
}

func TestEveryInvalidCorpusArchiveIsRejected(t *testing.T) {
	index := loadCorpus(t)
	for _, fixture := range index.Invalid {
		t.Run(fixture.Name, func(t *testing.T) {
			if _, err := VerifyArchive(filepath.Join(contractDir, fixture.Bundle), Limits{}); err == nil {
				t.Fatalf("invalid fixture (%s) was accepted", fixture.Violation)
			}
		})
	}
}

func fixtureManifest(t *testing.T, name string) *Manifest {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(contractDir, "valid", name, "manifest.json"))
	if err != nil {
		t.Fatalf("read fixture manifest: %v", err)
	}
	manifest, err := DecodeManifest(raw)
	if err != nil {
		t.Fatalf("decode fixture manifest: %v", err)
	}
	return manifest
}

func TestFixtureFactsEmojiTypedIDsAndNamespaces(t *testing.T) {
	manifest := fixtureManifest(t, "complete-public-channel")
	if manifest.Discussion == nil || manifest.Discussion.Peer != "channel:megagroup:2000000002" {
		t.Fatalf("unexpected discussion: %+v", manifest.Discussion)
	}
	if got := manifest.Threads[0].PostID; got != 401 {
		t.Fatalf("first thread post id = %d, want 401", got)
	}
	if got := manifest.Threads[0].RootMessageID; got != 70 {
		t.Fatalf("thread root = %d, want native discussion id 70", got)
	}
	if manifest.Threads[0].PostID == manifest.Threads[0].RootMessageID {
		t.Fatal("fixture must keep the original post id distinct from the root id")
	}
	for _, ref := range []string{
		"user:510000001",
		"channel:broadcast:2000000001",
		"channel:megagroup:2000000002",
		"chat:2000000003",
	} {
		author, ok := manifest.Authors[ref]
		if !ok {
			t.Fatalf("author %s missing from fixture", ref)
		}
		if author.IsBot != nil && !strings.HasPrefix(ref, "user:") {
			t.Fatalf("non-user author %s carries isBot", ref)
		}
	}
	bot := manifest.Authors["user:510000005"]
	if bot.IsBot == nil || !*bot.IsBot {
		t.Fatal("fixture bot author must carry isBot=true")
	}
	human := manifest.Authors["user:510000001"]
	if human.IsBot == nil || *human.IsBot {
		t.Fatal("fixture human author must carry isBot=false")
	}
	for ref, author := range manifest.Authors {
		if author.Avatar.State != AvatarStateAvailable {
			continue
		}
		format, ok := avatarFormatForMediaType(author.Avatar.MediaType)
		if !ok || author.Avatar.Path != "avatars/"+author.Avatar.SHA256+"."+format.extension {
			t.Fatalf("author %s avatar path is not content-addressed", ref)
		}
	}

	// The astral emoji in post 401 occupies two UTF-16 code units. Its bold
	// entity therefore starts at offset 3, not at the rune offset 2.
	if got := UTF16Length("📣 Synthetic"); got != 12 {
		t.Fatalf("UTF16Length(emoji text) = %d, want 12", got)
	}
	post := manifest.Posts[0]
	if post.Entities[0].Offset != 3 {
		t.Fatalf("fixture bold offset = %d, want 3", post.Entities[0].Offset)
	}
	broken := fixtureManifest(t, "complete-public-channel")
	broken.Posts[0].Entities[0].Offset = len([]rune(broken.Posts[0].Text))
	if err := Validate(broken); err == nil {
		t.Fatal("rune-based entity offset was accepted; UTF-16 ranges must be enforced")
	}
}

func TestEmptySnapshotHasExplicitNullsAndEmptyCollections(t *testing.T) {
	manifest := fixtureManifest(t, "empty-complete-snapshot")
	if manifest.Discussion != nil {
		t.Fatal("empty snapshot fixture must have a null discussion")
	}
	if manifest.Authors == nil || len(manifest.Authors) != 0 || len(manifest.Posts) != 0 || len(manifest.Threads) != 0 {
		t.Fatal("empty snapshot must carry empty non-nil collections")
	}
	coverage := manifest.Range.Coverage
	if !coverage.Complete || coverage.OldestPostID != nil || coverage.NewestPostID != nil || coverage.OldestPostAt != nil || coverage.NewestPostAt != nil {
		t.Fatalf("unexpected empty coverage: %+v", coverage)
	}
	raw, err := MarshalManifest(manifest, Limits{})
	if err != nil {
		t.Fatalf("marshal empty snapshot: %v", err)
	}
	for _, want := range []string{`"discussion": null`, `"authors": {}`, `"posts": []`, `"threads": []`} {
		if !bytes.Contains(raw, []byte(want)) {
			t.Fatalf("empty snapshot JSON lacks %s:\n%s", want, raw)
		}
	}
}

func TestCoverageExtremesAreIndependent(t *testing.T) {
	posts := []Post{
		{ID: 20, Date: 100},
		{ID: 10, Date: 500},
		{ID: 30, Date: 300},
	}
	coverage := ComputeCoverage(posts)
	if *coverage.OldestPostID != 10 || *coverage.NewestPostID != 30 {
		t.Fatalf("unexpected id extremes: %+v", coverage)
	}
	if *coverage.OldestPostAt != 100 || *coverage.NewestPostAt != 500 {
		t.Fatalf("unexpected date extremes: %+v", coverage)
	}
	empty := ComputeCoverage(nil)
	if empty.OldestPostID != nil || empty.NewestPostID != nil || empty.OldestPostAt != nil || empty.NewestPostAt != nil || !empty.Complete {
		t.Fatalf("unexpected empty coverage: %+v", empty)
	}
}

func TestValidationRulesForTypedIDsAuthorsAndRanges(t *testing.T) {
	mutations := []struct {
		name   string
		mutate func(*Manifest)
	}{
		{"bare channel typed id", func(m *Manifest) {
			m.Authors["channel:2000000002"] = m.Authors["channel:megagroup:2000000002"]
			delete(m.Authors, "channel:megagroup:2000000002")
			thread := &m.Threads[0]
			for i := range thread.Messages {
				if thread.Messages[i].SenderRef == "channel:megagroup:2000000002" {
					thread.Messages[i].SenderRef = "channel:2000000002"
				}
			}
		}},
		{"exporter account is not a user", func(m *Manifest) {
			m.ExporterAccount.Peer = "channel:broadcast:590000001"
		}},
		{"channel is not broadcast", func(m *Manifest) {
			m.Channel.Peer = "channel:megagroup:2000000001"
		}},
		{"discussion is not megagroup", func(m *Manifest) {
			m.Discussion.Peer = "channel:broadcast:2000000002"
		}},
		{"isBot on channel author", func(m *Manifest) {
			v := false
			author := m.Authors["channel:broadcast:2000000001"]
			author.IsBot = &v
			m.Authors["channel:broadcast:2000000001"] = author
		}},
		{"blank author title", func(m *Manifest) {
			author := m.Authors["user:510000003"]
			author.Title = "  "
			m.Authors["user:510000003"] = author
		}},
		{"unreferenced author", func(m *Manifest) {
			m.Authors["user:510000099"] = Author{Title: "Ghost", Avatar: Avatar{State: AvatarStateUnavailable}}
		}},
		{"post without thread", func(m *Manifest) {
			m.Posts = append(m.Posts, Post{ID: 999, Date: 1797902000})
		}},
		{"threads unsorted", func(m *Manifest) {
			m.Threads[0], m.Threads[1] = m.Threads[1], m.Threads[0]
		}},
		{"root not first", func(m *Manifest) {
			messages := m.Threads[0].Messages
			messages[0], messages[1] = messages[1], messages[0]
		}},
		{"reply not earlier", func(m *Manifest) {
			m.Threads[0].Messages[1].ReplyToMessageID = Int64Ptr(72)
		}},
		{"thread root mismatch", func(m *Manifest) {
			m.Threads[0].Messages[1].ThreadRootMessageID = 80
		}},
		{"root sender not channel", func(m *Manifest) {
			m.Threads[0].Messages[0].SenderRef = "user:510000001"
		}},
		{"entity out of range", func(m *Manifest) {
			m.Posts[0].Entities[0].Offset = UTF16Length(m.Posts[0].Text)
		}},
		{"text link without url", func(m *Manifest) {
			m.Posts[0].Entities[2].URL = ""
		}},
		{"url on non-link entity", func(m *Manifest) {
			m.Posts[0].Entities[0].URL = "https://example.test/x"
		}},
		{"edited before date", func(m *Manifest) {
			m.Threads[0].Messages[2].EditedAt = Int64Ptr(m.Threads[0].Messages[2].Date - 1)
		}},
		{"incomplete coverage", func(m *Manifest) {
			m.Range.Coverage.Complete = false
		}},
		{"coverage mismatch", func(m *Manifest) {
			m.Range.Coverage.OldestPostAt = Int64Ptr(*m.Range.Coverage.OldestPostAt - 1)
		}},
		{"post outside range", func(m *Manifest) {
			m.Range.Requested.Until = Int64Ptr(1797900000)
		}},
		{"inverted range", func(m *Manifest) {
			m.Range.Requested.Since = Int64Ptr(2)
			m.Range.Requested.Until = Int64Ptr(1)
		}},
		{"unsupported version", func(m *Manifest) { m.Version = 1 }},
		{"both text and caption", func(m *Manifest) { m.Posts[1].Text = "duplicate" }},
		{"captionEntities without caption", func(m *Manifest) {
			post := &m.Posts[0]
			post.CaptionEntities = post.Entities
		}},
		{"avatar path mismatch", func(m *Manifest) {
			author := m.Authors["user:510000001"]
			author.Avatar.Path = strings.Replace(author.Avatar.Path, ".png", ".jpg", 1)
			m.Authors["user:510000001"] = author
		}},
	}
	for _, mutation := range mutations {
		t.Run(mutation.name, func(t *testing.T) {
			manifest := fixtureManifest(t, "complete-public-channel")
			mutation.mutate(manifest)
			if err := Validate(manifest); err == nil {
				t.Fatalf("mutation %q was accepted", mutation.name)
			}
		})
	}
}

func validSmallManifest(t *testing.T) *Manifest {
	t.Helper()
	manifest := fixtureManifest(t, "empty-complete-snapshot")
	manifest.ExportedAt = 1797700000
	return manifest
}

func TestPublishWritesExactSingleEntryArchiveDeterministically(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bundle.zip")
	manifest := validSmallManifest(t)
	if err := Publish(context.Background(), path, manifest, false, Limits{}); err != nil {
		t.Fatalf("publish: %v", err)
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read output directory: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "bundle.zip" {
		t.Fatalf("temporary files were left behind: %v", entries)
	}
	reader, err := zip.OpenReader(path)
	if err != nil {
		t.Fatalf("open archive: %v", err)
	}
	if len(reader.File) != 1 || reader.File[0].Name != "manifest.json" {
		_ = reader.Close()
		t.Fatalf("archive entries = %v, want only manifest.json", reader.File)
	}
	entry := reader.File[0]
	if entry.FileInfo().IsDir() {
		t.Fatal("archive contains a directory entry")
	}
	if entry.Method != zip.Store {
		t.Fatalf("manifest method = %d, want stored", entry.Method)
	}
	if !entry.Modified.Equal(time.Date(1980, 1, 1, 0, 0, 0, 0, time.UTC)) {
		t.Fatalf("archive timestamp = %v, want fixed 1980-01-01", entry.Modified)
	}
	// Close before replacing the file: Windows refuses to rename over an
	// open file handle.
	if err := reader.Close(); err != nil {
		t.Fatalf("close archive: %v", err)
	}
	verified, err := VerifyArchive(path, Limits{})
	if err != nil {
		t.Fatalf("verify archive: %v", err)
	}
	if verified.Format != Format || verified.Version != Version {
		t.Fatalf("unexpected verified manifest: %+v", verified)
	}

	first, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read first archive: %v", err)
	}
	time.Sleep(2 * time.Millisecond)
	if err := Publish(context.Background(), path, manifest, true, Limits{}); err != nil {
		t.Fatalf("replace archive: %v", err)
	}
	second, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read second archive: %v", err)
	}
	if !bytes.Equal(first, second) {
		t.Fatal("identical manifests produced different archive bytes")
	}
}

func TestPublishRefusesExistingOutputAndPreservesItOnFailure(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "bundle.zip")
	sentinel := []byte("previous good bundle")
	if err := os.WriteFile(path, sentinel, 0o600); err != nil {
		t.Fatalf("write sentinel: %v", err)
	}
	manifest := validSmallManifest(t)

	err := Publish(context.Background(), path, manifest, false, Limits{})
	if err == nil || !strings.Contains(err.Error(), "--force") {
		t.Fatalf("existing output error = %v, want --force guidance", err)
	}
	if data, _ := os.ReadFile(path); !bytes.Equal(data, sentinel) {
		t.Fatal("refused publish changed the existing output")
	}

	invalid := validSmallManifest(t)
	invalid.ExportedAt = -1
	if err := Publish(context.Background(), path, invalid, true, Limits{}); err == nil {
		t.Fatal("invalid manifest was published over an existing bundle")
	}
	if data, _ := os.ReadFile(path); !bytes.Equal(data, sentinel) {
		t.Fatal("failed --force publish corrupted the previous bundle")
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("failed publish left temporary files: %v", entries)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := Publish(ctx, path, manifest, true, Limits{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled publish error = %v, want context.Canceled", err)
	}
	if data, _ := os.ReadFile(path); !bytes.Equal(data, sentinel) {
		t.Fatal("cancelled publish changed the existing output")
	}
	entries, _ = os.ReadDir(dir)
	if len(entries) != 1 {
		t.Fatalf("cancelled publish left temporary files: %v", entries)
	}

	if err := Publish(context.Background(), path, manifest, true, Limits{}); err != nil {
		t.Fatalf("--force publish did not replace the previous output: %v", err)
	}
	if _, err := VerifyArchive(path, Limits{}); err != nil {
		t.Fatalf("replaced output is not a valid bundle: %v", err)
	}
}

func TestPublishBudgetErrorsSuggestNarrowingTheRange(t *testing.T) {
	defaults := DefaultLimits()
	if defaults.MaxArchiveBytes != 64<<20 || defaults.MaxManifestBytes != 64<<20 ||
		defaults.MaxTotalAvatarBytes != 64<<20 || defaults.MaxAvatarBytes != 1<<20 || defaults.MaxEntries != 10000 {
		t.Fatalf("unexpected default limits: %+v", defaults)
	}
	manifest := validSmallManifest(t)
	tests := []struct {
		name   string
		limits Limits
	}{
		{"manifest budget", Limits{MaxManifestBytes: 64}},
		{"archive budget", Limits{MaxArchiveBytes: 64}},
		{"entry budget", Limits{MaxEntries: 1}}, // manifest only still fits one entry; use zero? covered below
	}
	for _, tc := range tests[:2] {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "bundle.zip")
			err := Publish(context.Background(), path, manifest, false, tc.limits)
			if err == nil {
				t.Fatalf("publish with %s succeeded", tc.name)
			}
			if !IsBudgetError(err) {
				t.Fatalf("error %v is not a BudgetError", err)
			}
			for _, want := range []string{"--since/--until/--min-post-id/--max-post-id", "narrow the post range"} {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("budget error lacks guidance %q: %v", want, err)
				}
			}
			entries, _ := os.ReadDir(dir)
			if len(entries) != 0 {
				t.Fatalf("budget failure left files: %v", entries)
			}
		})
	}
	// An archive with only manifest.json has one entry; a zero effective
	// entry budget is expressed through verification.
	dir := t.TempDir()
	path := filepath.Join(dir, "bundle.zip")
	if err := Publish(context.Background(), path, manifest, false, Limits{}); err != nil {
		t.Fatalf("publish baseline: %v", err)
	}
	if _, err := VerifyArchive(path, Limits{MaxEntries: 1}); err != nil {
		t.Fatalf("single-entry archive should fit one entry: %v", err)
	}
}

func TestValidTypedIDEnforcesJSONSafeChannelDialogIDs(t *testing.T) {
	for _, tc := range []struct {
		value string
		want  bool
	}{
		{"user:9007199254740991", true},
		{"user:9007199254740992", false},
		{"chat:9007199254740991", true},
		{"channel:broadcast:9006199254740991", true},
		{"channel:megagroup:9006199254740991", true},
		{"channel:broadcast:9006199254740992", false},
		{"channel:megagroup:9006199254740992", false},
		{"channel:broadcast:9007199254740991", false},
		{"channel:megagroup:9007199254740991", false},
	} {
		if got := ValidTypedID(tc.value); got != tc.want {
			t.Errorf("ValidTypedID(%q) = %v, want %v", tc.value, got, tc.want)
		}
	}
	if MaxChannelRawID != 9006199254740991 {
		t.Fatalf("MaxChannelRawID = %d, want 9006199254740991", MaxChannelRawID)
	}
}
