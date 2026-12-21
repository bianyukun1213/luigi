package bundle

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

// Limits carries the bundle budgets. A zero field falls back to the v1
// contract default, so tests can tighten individual limits.
type Limits struct {
	MaxArchiveBytes     int64
	MaxManifestBytes    int64
	MaxTotalAvatarBytes int64
	MaxAvatarBytes      int64
	MaxEntries          int64
}

// DefaultLimits returns the budgets fixed by the v1 contract.
func DefaultLimits() Limits {
	return Limits{
		MaxArchiveBytes:     MaxCompressedArchiveBytes,
		MaxManifestBytes:    MaxManifestBytes,
		MaxTotalAvatarBytes: MaxTotalAvatarBytes,
		MaxAvatarBytes:      MaxAvatarBytes,
		MaxEntries:          MaxEntries,
	}
}

func (l Limits) withDefaults() Limits {
	defaults := DefaultLimits()
	if l.MaxArchiveBytes <= 0 {
		l.MaxArchiveBytes = defaults.MaxArchiveBytes
	}
	if l.MaxManifestBytes <= 0 {
		l.MaxManifestBytes = defaults.MaxManifestBytes
	}
	if l.MaxTotalAvatarBytes <= 0 {
		l.MaxTotalAvatarBytes = defaults.MaxTotalAvatarBytes
	}
	if l.MaxAvatarBytes <= 0 {
		l.MaxAvatarBytes = defaults.MaxAvatarBytes
	}
	if l.MaxEntries <= 0 {
		l.MaxEntries = defaults.MaxEntries
	}
	return l
}

// Effective returns the limits with zero fields replaced by the v1 defaults.
func (l Limits) Effective() Limits {
	return l.withDefaults()
}

// BudgetError reports that a produced bundle would exceed a contract budget.
type BudgetError struct {
	Detail string
}

func (e *BudgetError) Error() string {
	return fmt.Sprintf("bundle exceeds the size budget: %s; narrow the post range with --since/--until/--min-post-id/--max-post-id and try again", e.Detail)
}

func budgetError(detail string) error {
	return &BudgetError{Detail: detail}
}

// NewBudgetError reports a produced bundle budget overflow with operator
// guidance to narrow the post range.
func NewBudgetError(detail string) error {
	return budgetError(detail)
}

// IsBudgetError reports whether err is a bundle budget failure.
func IsBudgetError(err error) bool {
	var target *BudgetError
	return errors.As(err, &target)
}

var fixedZipTime = time.Date(1980, 1, 1, 0, 0, 0, 0, time.UTC)

// buildArchive renders the ZIP archive for the manifest. Entries are
// manifest.json plus every distinct referenced avatar file, sorted by name and
// stored with a fixed timestamp so identical inputs produce identical bytes.
func buildArchive(m *Manifest, limits Limits) ([]byte, error) {
	limits = limits.withDefaults()
	manifestJSON, err := MarshalManifest(m, limits)
	if err != nil {
		return nil, err
	}
	if err := validateAvatarPayloads(m, limits); err != nil {
		return nil, err
	}
	type archiveEntry struct {
		name string
		data []byte
	}
	entries := make([]archiveEntry, 0, len(m.AvatarFiles)+1)
	for path, data := range m.AvatarFiles {
		entries = append(entries, archiveEntry{name: path, data: data})
	}
	entries = append(entries, archiveEntry{name: "manifest.json", data: manifestJSON})
	if int64(len(entries)) > limits.MaxEntries {
		return nil, budgetError(fmt.Sprintf("archive would have %d entries, above the %d entry limit", len(entries), limits.MaxEntries))
	}
	// Sort by name across all entries, matching the shared contract artifacts.
	for i := 1; i < len(entries); i++ {
		for j := i; j > 0 && entries[j].name < entries[j-1].name; j-- {
			entries[j], entries[j-1] = entries[j-1], entries[j]
		}
	}
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for _, item := range entries {
		header := &zip.FileHeader{
			Name:     item.name,
			Method:   zip.Store,
			Modified: fixedZipTime,
		}
		header.SetMode(0o644)
		writer, err := zw.CreateHeader(header)
		if err != nil {
			return nil, fmt.Errorf("build archive entry %s: %w", item.name, err)
		}
		if _, err := writer.Write(item.data); err != nil {
			return nil, fmt.Errorf("write archive entry %s: %w", item.name, err)
		}
	}
	if err := zw.Close(); err != nil {
		return nil, fmt.Errorf("finish bundle archive: %w", err)
	}
	if int64(buf.Len()) > limits.MaxArchiveBytes {
		return nil, budgetError(fmt.Sprintf("compressed archive is %d bytes, above the %d byte limit", buf.Len(), limits.MaxArchiveBytes))
	}
	return buf.Bytes(), nil
}

// validateAvatarPayloads verifies that AvatarFiles holds exactly the distinct
// available avatar paths referenced by authors, that every payload satisfies
// its declared content address, and that the configured budgets hold.
func validateAvatarPayloads(m *Manifest, limits Limits) error {
	if m == nil {
		return errors.New("manifest is nil")
	}
	authorKeys := make([]string, 0, len(m.Authors))
	for key := range m.Authors {
		authorKeys = append(authorKeys, key)
	}
	sortStrings(authorKeys)
	referenced := map[string]bool{}
	var total int64
	for _, key := range authorKeys {
		avatar := m.Authors[key].Avatar
		if avatar.State != AvatarStateAvailable {
			continue
		}
		path := avatar.Path
		data, ok := m.AvatarFiles[path]
		if !ok {
			return fmt.Errorf("author %s declares avatar %s but no avatar bytes were provided", key, path)
		}
		referenced[path] = true
		if int64(len(data)) > limits.MaxAvatarBytes {
			return budgetError(fmt.Sprintf("avatar %s is %d bytes, above the %d byte limit", path, len(data), limits.MaxAvatarBytes))
		}
		actual, ok := InspectAvatar(data, limits.MaxAvatarBytes)
		if !ok {
			return fmt.Errorf("avatar %s for author %s is not a valid image", path, key)
		}
		if actual.MediaType != avatar.MediaType || actual.SHA256 != avatar.SHA256 ||
			actual.Size != avatar.Size || actual.Path != path {
			return fmt.Errorf("author %s declares avatar metadata that does not match %s", key, path)
		}
	}
	for path := range m.AvatarFiles {
		if !referenced[path] {
			return fmt.Errorf("avatar file %q is not referenced by any available author", path)
		}
	}
	for path := range referenced {
		total += int64(len(m.AvatarFiles[path]))
		if total > limits.MaxTotalAvatarBytes {
			return budgetError(fmt.Sprintf("avatar bytes total %d, above the %d byte total limit", total, limits.MaxTotalAvatarBytes))
		}
	}
	return nil
}

func sortStrings(values []string) {
	for i := 1; i < len(values); i++ {
		for j := i; j > 0 && values[j] < values[j-1]; j-- {
			values[j], values[j-1] = values[j-1], values[j]
		}
	}
}

// PrecheckOutput verifies that path can be the final output location. It
// refuses an existing regular file unless force is set, and refuses
// directories either way.
func PrecheckOutput(path string, force bool) error {
	if strings.TrimSpace(path) == "" {
		return errors.New("output path is empty")
	}
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fmt.Errorf("inspect output path: %w", err)
	}
	if info.IsDir() {
		return fmt.Errorf("output path %s is a directory", path)
	}
	if !force {
		return fmt.Errorf("output %s already exists; pass --force to replace it", path)
	}
	return nil
}

// Publish writes the manifest as an archive to a temporary file in the
// destination directory, reopens and verifies that archive, flushes it to
// disk and only then atomically renames it to path. A failure or cancellation
// removes the temporary file and leaves any existing output untouched.
func Publish(ctx context.Context, path string, m *Manifest, force bool, limits Limits) error {
	limits = limits.withDefaults()
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := PrecheckOutput(path, force); err != nil {
		return err
	}
	archive, err := buildArchive(m, limits)
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	dir := filepath.Dir(path)
	if dir == "" {
		dir = "."
	}
	temp, err := os.CreateTemp(dir, "."+filepath.Base(path)+".tmp-*")
	if err != nil {
		return fmt.Errorf("create temporary bundle in destination directory: %w", err)
	}
	tempPath := temp.Name()
	published := false
	defer func() {
		if !published {
			_ = os.Remove(tempPath)
		}
	}()

	if err := temp.Chmod(0o600); err != nil {
		_ = temp.Close()
		return fmt.Errorf("protect temporary bundle: %w", err)
	}
	if _, err := temp.Write(archive); err != nil {
		_ = temp.Close()
		return fmt.Errorf("write temporary bundle: %w", err)
	}
	if err := temp.Sync(); err != nil {
		_ = temp.Close()
		return fmt.Errorf("flush temporary bundle: %w", err)
	}
	if err := temp.Close(); err != nil {
		return fmt.Errorf("close temporary bundle: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}

	if _, err := VerifyArchive(tempPath, limits); err != nil {
		return fmt.Errorf("refusing to publish an invalid bundle: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// Re-check at publish time so a file that appeared while the export was
	// running is still protected unless --force was given.
	if err := PrecheckOutput(path, force); err != nil {
		return err
	}
	if err := os.Rename(tempPath, path); err != nil {
		return fmt.Errorf("publish bundle: %w", err)
	}
	published = true
	return nil
}

// VerifyArchive reopens a produced archive and checks its entry set, budgets,
// manifest validity and referenced avatar bytes.
func VerifyArchive(path string, limits Limits) (*Manifest, error) {
	limits = limits.withDefaults()
	info, err := os.Stat(path)
	if err != nil {
		return nil, fmt.Errorf("inspect bundle archive: %w", err)
	}
	if info.IsDir() {
		return nil, fmt.Errorf("bundle archive %s is a directory", path)
	}
	if info.Size() > limits.MaxArchiveBytes {
		return nil, budgetError(fmt.Sprintf("compressed archive is %d bytes, above the %d byte limit", info.Size(), limits.MaxArchiveBytes))
	}
	reader, err := zip.OpenReader(path)
	if err != nil {
		return nil, fmt.Errorf("open bundle archive: %w", err)
	}
	defer func() { _ = reader.Close() }()

	if int64(len(reader.File)) > limits.MaxEntries {
		return nil, budgetError(fmt.Sprintf("archive has %d entries, above the %d entry limit", len(reader.File), limits.MaxEntries))
	}
	entries := make(map[string]*zip.File, len(reader.File))
	for _, entry := range reader.File {
		if err := validateEntry(entry); err != nil {
			return nil, err
		}
		if _, duplicate := entries[entry.Name]; duplicate {
			return nil, fmt.Errorf("archive entry %q appears more than once", entry.Name)
		}
		entries[entry.Name] = entry
	}

	manifestEntry, ok := entries["manifest.json"]
	if !ok {
		return nil, errors.New("archive is missing the root manifest.json")
	}
	if manifestEntry.UncompressedSize64 > uint64(limits.MaxManifestBytes) {
		return nil, budgetError(fmt.Sprintf("manifest is %d bytes, above the %d byte limit", manifestEntry.UncompressedSize64, limits.MaxManifestBytes))
	}
	manifestJSON, err := readEntry(manifestEntry, limits.MaxManifestBytes)
	if err != nil {
		return nil, fmt.Errorf("read manifest: %w", err)
	}
	if !utf8.Valid(manifestJSON) {
		return nil, errors.New("manifest is not valid UTF-8")
	}
	manifest, err := DecodeManifest(manifestJSON)
	if err != nil {
		return nil, fmt.Errorf("manifest is not a valid v1 manifest: %w", err)
	}
	if err := Validate(manifest); err != nil {
		return nil, err
	}

	type avatarAuthor struct {
		key    string
		avatar Avatar
		path   string
	}
	var referenced []avatarAuthor
	referencedPaths := map[string]bool{}
	for key, author := range manifest.Authors {
		if author.Avatar.State != AvatarStateAvailable {
			continue
		}
		expectedPath := "avatars/" + author.Avatar.SHA256 + avatarExtension(author.Avatar.MediaType)
		if author.Avatar.Path != expectedPath {
			return nil, fmt.Errorf("author %s avatar path does not match its content address", key)
		}
		referenced = append(referenced, avatarAuthor{key: key, avatar: author.Avatar, path: expectedPath})
		referencedPaths[expectedPath] = true
	}

	for name := range entries {
		if name == "manifest.json" {
			continue
		}
		if !referencedPaths[name] {
			if avatarNamePattern.MatchString(name) {
				return nil, fmt.Errorf("archive contains unreferenced avatar %q", name)
			}
			return nil, fmt.Errorf("archive contains unexpected entry %q", name)
		}
	}

	// Every author declares its own size/hash/media type and must match the
	// stored bytes, even when several authors share one content-addressed file.
	avatarData := map[string][]byte{}
	for _, item := range referenced {
		entry, ok := entries[item.path]
		if !ok {
			return nil, fmt.Errorf("archive is missing referenced avatar %q", item.path)
		}
		avatar := item.avatar
		if avatar.Size > limits.MaxAvatarBytes {
			return nil, budgetError(fmt.Sprintf("avatar %s is %d bytes, above the %d byte limit", item.path, avatar.Size, limits.MaxAvatarBytes))
		}
		data, cached := avatarData[item.path]
		if !cached {
			var err error
			data, err = readEntry(entry, limits.MaxAvatarBytes)
			if err != nil {
				return nil, fmt.Errorf("read avatar %s: %w", item.path, err)
			}
			avatarData[item.path] = data
		}
		if int64(len(data)) != avatar.Size {
			return nil, fmt.Errorf("author %s declares %d avatar bytes but %s holds %d", item.key, avatar.Size, item.path, len(data))
		}
		if actual, ok := InspectAvatar(data, limits.MaxAvatarBytes); !ok {
			return nil, fmt.Errorf("avatar %s is not a valid image", item.path)
		} else if actual.SHA256 != avatar.SHA256 {
			return nil, fmt.Errorf("avatar %s bytes do not match the sha256 declared by author %s", item.path, item.key)
		} else if actual.MediaType != avatar.MediaType {
			return nil, fmt.Errorf("avatar %s bytes do not match the media type declared by author %s", item.path, item.key)
		}
	}
	var totalAvatarBytes int64
	for _, data := range avatarData {
		totalAvatarBytes += int64(len(data))
		if totalAvatarBytes > limits.MaxTotalAvatarBytes {
			return nil, budgetError(fmt.Sprintf("avatar bytes exceed the %d byte total limit", limits.MaxTotalAvatarBytes))
		}
	}
	return manifest, nil
}

func validateEntry(entry *zip.File) error {
	name := entry.Name
	if name == "" || strings.ContainsRune(name, 0) || strings.Contains(name, "\\") {
		return fmt.Errorf("archive contains an unsafe entry name %q", name)
	}
	if strings.HasPrefix(name, "/") || hasDrivePrefix(name) {
		return fmt.Errorf("archive contains an absolute entry name %q", name)
	}
	for _, segment := range strings.Split(name, "/") {
		if segment == "" || segment == ".." || segment == "." {
			return fmt.Errorf("archive contains an unsafe entry name %q", name)
		}
	}
	if entry.Flags&0x1 != 0 {
		return fmt.Errorf("archive entry %q is encrypted", name)
	}
	mode := entry.Mode()
	if entry.FileInfo().IsDir() {
		return fmt.Errorf("archive contains directory entry %q", name)
	}
	if mode&os.ModeSymlink != 0 {
		return fmt.Errorf("archive contains symlink entry %q", name)
	}
	if mode.Type() != 0 && !mode.IsRegular() {
		return fmt.Errorf("archive contains non-regular entry %q", name)
	}
	return nil
}

func hasDrivePrefix(name string) bool {
	if len(name) < 2 || name[1] != ':' {
		return false
	}
	first := name[0]
	return (first >= 'A' && first <= 'Z') || (first >= 'a' && first <= 'z')
}

func readEntry(entry *zip.File, limit int64) ([]byte, error) {
	reader, err := entry.Open()
	if err != nil {
		return nil, err
	}
	defer func() { _ = reader.Close() }()
	data, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, budgetError(fmt.Sprintf("entry %s exceeds the %d byte limit", entry.Name, limit))
	}
	return data, nil
}

func avatarExtension(mediaType string) string {
	switch mediaType {
	case "image/jpeg":
		return ".jpg"
	case "image/png":
		return ".png"
	case "image/webp":
		return ".webp"
	case "image/gif":
		return ".gif"
	default:
		return ".unknown"
	}
}

func sniffImageMediaType(data []byte) string {
	switch {
	case len(data) >= 3 && data[0] == 0xFF && data[1] == 0xD8 && data[2] == 0xFF:
		return "image/jpeg"
	case len(data) >= 8 && bytes.Equal(data[:8], []byte{0x89, 'P', 'N', 'G', 0x0D, 0x0A, 0x1A, 0x0A}):
		return "image/png"
	case len(data) >= 6 && (string(data[:6]) == "GIF87a" || string(data[:6]) == "GIF89a"):
		return "image/gif"
	case len(data) >= 12 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		return "image/webp"
	default:
		return ""
	}
}
