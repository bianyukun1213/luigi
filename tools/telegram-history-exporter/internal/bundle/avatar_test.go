package bundle

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

func loadFixtureAvatarFiles(t *testing.T) map[string][]byte {
	t.Helper()
	reader, err := zip.OpenReader(filepath.Join(contractDir, "valid", "complete-public-channel", "bundle.zip"))
	if err != nil {
		t.Fatalf("open valid fixture bundle: %v", err)
	}
	defer func() { _ = reader.Close() }()
	files := map[string][]byte{}
	for _, entry := range reader.File {
		if entry.Name == "manifest.json" {
			continue
		}
		stream, err := entry.Open()
		if err != nil {
			t.Fatalf("open fixture entry %s: %v", entry.Name, err)
		}
		var buf bytes.Buffer
		if _, err := buf.ReadFrom(stream); err != nil {
			t.Fatalf("read fixture entry %s: %v", entry.Name, err)
		}
		if err := stream.Close(); err != nil {
			t.Fatalf("close fixture entry %s: %v", entry.Name, err)
		}
		files[entry.Name] = buf.Bytes()
	}
	if len(files) == 0 {
		t.Fatal("valid fixture bundle contains no avatar files")
	}
	return files
}

func fixtureAvatarManifest(t *testing.T) *Manifest {
	t.Helper()
	manifest := fixtureManifest(t, "complete-public-channel")
	manifest.AvatarFiles = loadFixtureAvatarFiles(t)
	return manifest
}

func readZipEntries(t *testing.T, path string) ([]string, map[string][]byte) {
	t.Helper()
	reader, err := zip.OpenReader(path)
	if err != nil {
		t.Fatalf("open archive %s: %v", path, err)
	}
	defer func() { _ = reader.Close() }()
	names := make([]string, 0, len(reader.File))
	entries := map[string][]byte{}
	for _, entry := range reader.File {
		names = append(names, entry.Name)
		if entry.Method != zip.Store {
			t.Fatalf("entry %s method = %d, want stored", entry.Name, entry.Method)
		}
		if !entry.Modified.Equal(fixedZipTime) {
			t.Fatalf("entry %s timestamp = %v, want fixed 1980-01-01", entry.Name, entry.Modified)
		}
		stream, err := entry.Open()
		if err != nil {
			t.Fatalf("open entry %s: %v", entry.Name, err)
		}
		var buf bytes.Buffer
		if _, err := buf.ReadFrom(stream); err != nil {
			t.Fatalf("read entry %s: %v", entry.Name, err)
		}
		if err := stream.Close(); err != nil {
			t.Fatalf("close entry %s: %v", entry.Name, err)
		}
		entries[entry.Name] = buf.Bytes()
	}
	return names, entries
}

func writeEntries(t *testing.T, path string, entries map[string][]byte) {
	t.Helper()
	names := make([]string, 0, len(entries))
	for name := range entries {
		names = append(names, name)
	}
	sort.Strings(names)
	file, err := os.Create(path)
	if err != nil {
		t.Fatalf("create archive %s: %v", path, err)
	}
	zw := zip.NewWriter(file)
	for _, name := range names {
		header := &zip.FileHeader{Name: name, Method: zip.Store, Modified: fixedZipTime}
		header.SetMode(0o644)
		writer, err := zw.CreateHeader(header)
		if err != nil {
			t.Fatalf("create entry %s: %v", name, err)
		}
		if _, err := writer.Write(entries[name]); err != nil {
			t.Fatalf("write entry %s: %v", name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close zip writer: %v", err)
	}
	if err := file.Close(); err != nil {
		t.Fatalf("close archive: %v", err)
	}
}

func rewriteArchive(t *testing.T, source, target string, mutate func(*Manifest, map[string][]byte)) {
	t.Helper()
	_, entries := readZipEntries(t, source)
	manifest, err := DecodeManifest(entries["manifest.json"])
	if err != nil {
		t.Fatalf("decode source manifest: %v", err)
	}
	mutate(manifest, entries)
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	enc.SetIndent("", "  ")
	if err := enc.Encode(manifest); err != nil {
		t.Fatalf("encode mutated manifest: %v", err)
	}
	entries["manifest.json"] = buf.Bytes()
	writeEntries(t, target, entries)
}

func syntheticAvatarBytes(mediaType string, size int) []byte {
	var prefix []byte
	switch mediaType {
	case "image/jpeg":
		prefix = []byte{0xFF, 0xD8, 0xFF}
	case "image/png":
		prefix = []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A}
	case "image/gif":
		prefix = []byte("GIF89a")
	case "image/webp":
		prefix = []byte{'R', 'I', 'F', 'F', 0x10, 0x00, 0x00, 0x00, 'W', 'E', 'B', 'P'}
	}
	if size <= len(prefix) {
		return append([]byte(nil), prefix[:size]...)
	}
	out := make([]byte, size)
	copy(out, prefix)
	for i := len(prefix); i < size; i++ {
		out[i] = byte((i*17 + 3) & 0xFF)
	}
	return out
}

func TestPublishWritesSortedDistinctAvatarEntriesAndVerifyAccepts(t *testing.T) {
	manifest := fixtureAvatarManifest(t)
	availablePaths := map[string]bool{}
	availableAuthors := 0
	for _, author := range manifest.Authors {
		if author.Avatar.State == AvatarStateAvailable {
			availableAuthors++
			availablePaths[author.Avatar.Path] = true
		}
	}
	if availableAuthors <= len(availablePaths) || len(availablePaths) != len(manifest.AvatarFiles) {
		t.Fatalf("fixture does not exercise duplicate sharing: authors=%d paths=%d files=%d",
			availableAuthors, len(availablePaths), len(manifest.AvatarFiles))
	}

	path := filepath.Join(t.TempDir(), "avatars.zip")
	if err := Publish(context.Background(), path, manifest, false, Limits{}); err != nil {
		t.Fatalf("publish avatar bundle: %v", err)
	}
	if _, err := VerifyArchive(path, Limits{}); err != nil {
		t.Fatalf("verify avatar bundle: %v", err)
	}
	names, entries := readZipEntries(t, path)
	wantNames := []string{"manifest.json"}
	for name := range manifest.AvatarFiles {
		wantNames = append(wantNames, name)
	}
	sort.Strings(wantNames)
	if strings.Join(names, "|") != strings.Join(wantNames, "|") {
		t.Fatalf("archive entry names = %v, want %v", names, wantNames)
	}
	if len(names) != len(availablePaths)+1 {
		t.Fatalf("archive has %d entries, want manifest plus %d distinct avatars", len(names), len(availablePaths))
	}
	for name, want := range manifest.AvatarFiles {
		if got := entries[name]; !bytes.Equal(got, want) {
			t.Fatalf("archive entry %s bytes differ from provided avatar bytes", name)
		}
		if !availablePaths[name] {
			t.Fatalf("archive contains avatar entry %q that no available author references", name)
		}
	}
}

func TestPublishRejectsMissingUnreferencedAndMismatchedAvatarPayloads(t *testing.T) {
	mutations := []struct {
		name   string
		mutate func(*Manifest)
	}{
		{"missing avatar bytes", func(m *Manifest) {
			for name := range m.AvatarFiles {
				delete(m.AvatarFiles, name)
				break
			}
		}},
		{"unreferenced avatar bytes", func(m *Manifest) {
			m.AvatarFiles["avatars/"+strings.Repeat("0", 64)+".png"] = syntheticAvatarBytes("image/png", 12)
		}},
		{"invalid avatar bytes", func(m *Manifest) {
			for name := range m.AvatarFiles {
				m.AvatarFiles[name] = []byte("this-is-not-an-image")
				break
			}
		}},
		{"declared size mismatch", func(m *Manifest) {
			for key, author := range m.Authors {
				if author.Avatar.State == AvatarStateAvailable {
					author.Avatar.Size++
					m.Authors[key] = author
					break
				}
			}
		}},
		{"declared path mismatch", func(m *Manifest) {
			for key, author := range m.Authors {
				if author.Avatar.State == AvatarStateAvailable {
					author.Avatar.Path = "avatars/" + strings.Repeat("a", 64) + ".png"
					m.Authors[key] = author
					break
				}
			}
		}},
	}
	for _, tc := range mutations {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "bundle.zip")
			manifest := fixtureAvatarManifest(t)
			tc.mutate(manifest)
			err := Publish(context.Background(), path, manifest, false, Limits{})
			if err == nil {
				t.Fatalf("publish accepted %s", tc.name)
			}
			entries, readErr := os.ReadDir(dir)
			if readErr != nil {
				t.Fatalf("read output dir: %v", readErr)
			}
			if len(entries) != 0 {
				t.Fatalf("%s left output files: %v", tc.name, entries)
			}
		})
	}
}

func TestVerifyArchiveRejectsTamperedAvatarContentAndReferences(t *testing.T) {
	base := filepath.Join(t.TempDir(), "base.zip")
	if err := Publish(context.Background(), base, fixtureAvatarManifest(t), false, Limits{}); err != nil {
		t.Fatalf("publish baseline: %v", err)
	}
	if _, err := VerifyArchive(base, Limits{}); err != nil {
		t.Fatalf("baseline verification: %v", err)
	}
	_, baseEntries := readZipEntries(t, base)
	var avatarPath string
	for name := range baseEntries {
		if strings.HasPrefix(name, "avatars/") {
			avatarPath = name
			break
		}
	}
	if avatarPath == "" {
		t.Fatal("baseline has no avatar entries")
	}

	cases := []struct {
		name   string
		mutate func(*Manifest, map[string][]byte)
	}{
		{"tampered avatar bytes", func(_ *Manifest, entries map[string][]byte) {
			data := append([]byte(nil), entries[avatarPath]...)
			data[len(data)-1] ^= 0xFF
			entries[avatarPath] = data
		}},
		{"tampered avatar hash declaration", func(m *Manifest, _ map[string][]byte) {
			for key, author := range m.Authors {
				if author.Avatar.State == AvatarStateAvailable {
					// Keep structural validity by using a different hash/path and
					// adding no such entry: the archive is missing it.
					author.Avatar.SHA256 = strings.Repeat("b", 64)
					author.Avatar.Path = "avatars/" + strings.Repeat("b", 64) + ".png"
					if author.Avatar.MediaType != "image/png" {
						author.Avatar.MediaType = "image/png"
						author.Avatar.Path = "avatars/" + strings.Repeat("b", 64) + ".png"
					}
					m.Authors[key] = author
					break
				}
			}
		}},
		{"path mismatch", func(m *Manifest, _ map[string][]byte) {
			for key, author := range m.Authors {
				if author.Avatar.State == AvatarStateAvailable {
					author.Avatar.Path = "avatars/" + author.Avatar.SHA256 + ".gif"
					if author.Avatar.MediaType == "image/gif" {
						author.Avatar.Path = "avatars/" + author.Avatar.SHA256 + ".png"
					}
					m.Authors[key] = author
					break
				}
			}
		}},
		{"size mismatch", func(m *Manifest, _ map[string][]byte) {
			for key, author := range m.Authors {
				if author.Avatar.State == AvatarStateAvailable {
					author.Avatar.Size++
					m.Authors[key] = author
					break
				}
			}
		}},
		{"media type mismatch", func(m *Manifest, entries map[string][]byte) {
			for key, author := range m.Authors {
				if author.Avatar.State == AvatarStateAvailable && author.Avatar.MediaType == "image/png" {
					oldPath := author.Avatar.Path
					author.Avatar.MediaType = "image/jpeg"
					author.Avatar.Path = "avatars/" + author.Avatar.SHA256 + ".jpg"
					m.Authors[key] = author
					entries[author.Avatar.Path] = entries[oldPath]
					delete(entries, oldPath)
					break
				}
			}
		}},
		{"unreferenced avatar", func(_ *Manifest, entries map[string][]byte) {
			entries["avatars/"+strings.Repeat("c", 64)+".png"] = syntheticAvatarBytes("image/png", 12)
		}},
		{"missing avatar", func(_ *Manifest, entries map[string][]byte) {
			delete(entries, avatarPath)
		}},
		{"unexpected entry", func(_ *Manifest, entries map[string][]byte) {
			entries["extra.txt"] = []byte("unexpected")
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			target := filepath.Join(t.TempDir(), "mutated.zip")
			rewriteArchive(t, base, target, tc.mutate)
			if _, err := VerifyArchive(target, Limits{}); err == nil {
				t.Fatalf("VerifyArchive accepted %s", tc.name)
			}
		})
	}
}

func TestAvatarBudgetsEnforcedByPublishAndVerify(t *testing.T) {
	manifest := fixtureAvatarManifest(t)
	var totalBytes int64
	for _, data := range manifest.AvatarFiles {
		totalBytes += int64(len(data))
	}
	entryCount := int64(len(manifest.AvatarFiles) + 1)

	base := filepath.Join(t.TempDir(), "base.zip")
	if err := Publish(context.Background(), base, manifest, false, Limits{}); err != nil {
		t.Fatalf("publish baseline: %v", err)
	}

	budgetCases := []struct {
		name   string
		limits Limits
	}{
		{"total avatar bytes", Limits{MaxTotalAvatarBytes: totalBytes - 1}},
		{"archive bytes", Limits{MaxArchiveBytes: 64}},
		{"manifest bytes", Limits{MaxManifestBytes: 64}},
		{"entries", Limits{MaxEntries: entryCount - 1}},
		{"per avatar bytes", Limits{MaxAvatarBytes: 1}},
	}
	for _, tc := range budgetCases {
		t.Run("publish "+tc.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "bundle.zip")
			err := Publish(context.Background(), path, manifest, false, tc.limits)
			if err == nil || !IsBudgetError(err) {
				t.Fatalf("Publish with %s error = %v, want BudgetError", tc.name, err)
			}
			for _, want := range []string{"size budget", "narrow the post range", "--since/--until/--min-post-id/--max-post-id"} {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("budget error lacks %q: %v", want, err)
				}
			}
			entries, readErr := os.ReadDir(dir)
			if readErr != nil {
				t.Fatalf("read output dir: %v", readErr)
			}
			if len(entries) != 0 {
				t.Fatalf("budget failure left files: %v", entries)
			}
		})
		t.Run("verify "+tc.name, func(t *testing.T) {
			if _, err := VerifyArchive(base, tc.limits); err == nil || !IsBudgetError(err) {
				t.Fatalf("VerifyArchive with %s error = %v, want BudgetError", tc.name, err)
			}
		})
	}

	// Exact tightened budgets still accept the baseline.
	exact := Limits{MaxTotalAvatarBytes: totalBytes, MaxEntries: entryCount}
	exactPath := filepath.Join(t.TempDir(), "exact.zip")
	if err := Publish(context.Background(), exactPath, manifest, false, exact); err != nil {
		t.Fatalf("Publish at exact tightened budgets failed: %v", err)
	}
	if _, err := VerifyArchive(exactPath, exact); err != nil {
		t.Fatalf("VerifyArchive at exact tightened budgets failed: %v", err)
	}
}

func TestInspectAvatarBoundariesAndPublishRejectsProvidedOversize(t *testing.T) {
	if _, ok := InspectAvatar(nil, MaxAvatarBytes); ok {
		t.Fatal("empty bytes were accepted as an avatar")
	}
	if _, ok := InspectAvatar([]byte("not-an-image"), MaxAvatarBytes); ok {
		t.Fatal("unsupported bytes were accepted as an avatar")
	}
	exactBytes := syntheticAvatarBytes("image/png", int(MaxAvatarBytes))
	exactAvatar, ok := InspectAvatar(exactBytes, MaxAvatarBytes)
	if !ok || exactAvatar.Size != MaxAvatarBytes || exactAvatar.Path != "avatars/"+exactAvatar.SHA256+".png" {
		t.Fatalf("exact 1 MiB avatar rejected or misaddressed: ok=%v avatar=%+v", ok, exactAvatar)
	}
	overBytes := syntheticAvatarBytes("image/png", int(MaxAvatarBytes)+1)
	if _, ok := InspectAvatar(overBytes, MaxAvatarBytes); ok {
		t.Fatal("1 MiB + 1 avatar bytes were accepted")
	}

	singleAvailable := func(t *testing.T, data []byte, avatar Avatar) *Manifest {
		t.Helper()
		manifest := fixtureManifest(t, "complete-public-channel")
		for key, author := range manifest.Authors {
			if key == "user:510000001" {
				author.Avatar = avatar
				manifest.Authors[key] = author
			} else {
				author.Avatar = Avatar{State: AvatarStateNone}
				manifest.Authors[key] = author
			}
		}
		manifest.AvatarFiles = map[string][]byte{avatar.Path: data}
		return manifest
	}

	exactManifest := singleAvailable(t, exactBytes, exactAvatar)
	exactPath := filepath.Join(t.TempDir(), "exact.zip")
	if err := Publish(context.Background(), exactPath, exactManifest, false, Limits{}); err != nil {
		t.Fatalf("publish exact 1 MiB avatar: %v", err)
	}
	if _, err := VerifyArchive(exactPath, Limits{}); err != nil {
		t.Fatalf("verify exact 1 MiB avatar: %v", err)
	}
	names, _ := readZipEntries(t, exactPath)
	if len(names) != 2 || names[0] != exactAvatar.Path || names[1] != "manifest.json" {
		t.Fatalf("exact avatar archive entries = %v", names)
	}
	if _, err := VerifyArchive(exactPath, Limits{MaxAvatarBytes: MaxAvatarBytes - 1}); err == nil || !IsBudgetError(err) {
		t.Fatalf("VerifyArchive accepted 1 MiB avatar under a smaller limit: %v", err)
	}

	digest := sha256.Sum256(overBytes)
	overHash := hex.EncodeToString(digest[:])
	overAvatar := Avatar{
		State:     AvatarStateAvailable,
		MediaType: "image/png",
		SHA256:    overHash,
		Size:      int64(len(overBytes)),
		Path:      "avatars/" + overHash + ".png",
	}
	overManifest := singleAvailable(t, overBytes, overAvatar)
	overDir := t.TempDir()
	overPath := filepath.Join(overDir, "over.zip")
	if err := Publish(context.Background(), overPath, overManifest, false, Limits{}); err == nil {
		t.Fatal("Publish accepted 1 MiB + 1 avatar bytes")
	}
	entries, err := os.ReadDir(overDir)
	if err != nil || len(entries) != 0 {
		t.Fatalf("oversize avatar publish left files: %v (err %v)", entries, err)
	}
}

func TestLimitsEffectiveClampsToContractMaximaAndKeepsTightenedBudgets(t *testing.T) {
	defaults := DefaultLimits()
	wantDefaults := Limits{
		MaxArchiveBytes:     64 << 20,
		MaxManifestBytes:    64 << 20,
		MaxTotalAvatarBytes: 64 << 20,
		MaxAvatarBytes:      1 << 20,
		MaxEntries:          10000,
	}
	if defaults != wantDefaults {
		t.Fatalf("DefaultLimits = %+v, want %+v", defaults, wantDefaults)
	}

	oversized := Limits{
		MaxArchiveBytes:     defaults.MaxArchiveBytes * 4,
		MaxManifestBytes:    defaults.MaxManifestBytes * 4,
		MaxTotalAvatarBytes: defaults.MaxTotalAvatarBytes * 4,
		MaxAvatarBytes:      defaults.MaxAvatarBytes * 4,
		MaxEntries:          defaults.MaxEntries * 4,
	}
	if got := oversized.Effective(); got != defaults {
		t.Fatalf("oversized Effective = %+v, want clamped defaults %+v", got, defaults)
	}
	if got := oversized.withDefaults(); got != defaults {
		t.Fatalf("oversized withDefaults = %+v, want clamped defaults %+v", got, defaults)
	}

	negative := Limits{
		MaxArchiveBytes:     -1,
		MaxManifestBytes:    -1,
		MaxTotalAvatarBytes: -1,
		MaxAvatarBytes:      -1,
		MaxEntries:          -1,
	}
	if got := negative.Effective(); got != defaults {
		t.Fatalf("negative Effective = %+v, want defaults %+v", got, defaults)
	}

	tightened := Limits{
		MaxArchiveBytes:     defaults.MaxArchiveBytes - 1,
		MaxManifestBytes:    defaults.MaxManifestBytes - 1,
		MaxTotalAvatarBytes: defaults.MaxTotalAvatarBytes - 1,
		MaxAvatarBytes:      defaults.MaxAvatarBytes - 1,
		MaxEntries:          defaults.MaxEntries - 1,
	}
	if got := tightened.Effective(); got != tightened {
		t.Fatalf("tightened Effective = %+v, want unchanged %+v", got, tightened)
	}

	// A caller-provided oversized per-avatar budget must not let a payload
	// above the v2 contract ceiling reach the output.
	overBytes := syntheticAvatarBytes("image/png", int(MaxAvatarBytes)+1)
	digest := sha256.Sum256(overBytes)
	overHash := hex.EncodeToString(digest[:])
	overAvatar := Avatar{
		State:     AvatarStateAvailable,
		MediaType: "image/png",
		SHA256:    overHash,
		Size:      int64(len(overBytes)),
		Path:      "avatars/" + overHash + ".png",
	}
	manifest := fixtureManifest(t, "complete-public-channel")
	for key, author := range manifest.Authors {
		if key == "user:510000001" {
			author.Avatar = overAvatar
		} else {
			author.Avatar = Avatar{State: AvatarStateNone}
		}
		manifest.Authors[key] = author
	}
	manifest.AvatarFiles = map[string][]byte{overAvatar.Path: overBytes}
	overDir := t.TempDir()
	overPath := filepath.Join(overDir, "over.zip")
	err := Publish(context.Background(), overPath, manifest, false, Limits{
		MaxArchiveBytes:     1 << 40,
		MaxManifestBytes:    1 << 40,
		MaxTotalAvatarBytes: 1 << 40,
		MaxAvatarBytes:      MaxAvatarBytes * 16,
		MaxEntries:          1 << 20,
	})
	if err == nil {
		t.Fatal("Publish allowed an over-contract avatar under oversized custom limits")
	}
	if entries, readErr := os.ReadDir(overDir); readErr != nil || len(entries) != 0 {
		t.Fatalf("over-contract publish left files: %v (err %v)", entries, readErr)
	}

	// Tightened budgets remain usable for output that fits them.
	small := fixtureAvatarManifest(t)
	smallPath := filepath.Join(t.TempDir(), "tight.zip")
	if err := Publish(context.Background(), smallPath, small, false, tightened); err != nil {
		t.Fatalf("Publish with tightened limits failed: %v", err)
	}
	if _, err := VerifyArchive(smallPath, tightened); err != nil {
		t.Fatalf("VerifyArchive with tightened limits failed: %v", err)
	}
}
