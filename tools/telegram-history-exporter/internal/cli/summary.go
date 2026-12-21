package cli

import (
	"fmt"
	"strings"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/bundle"
)

// formatExportSummary renders the concise success summary. It includes only
// counts, identifiers, timestamps, the channel's public presentation facts and
// per-state avatar counts; message bodies, avatar bytes and credentials never
// enter it.
func formatExportSummary(m *bundle.Manifest, outputPath string) string {
	messageCount := 0
	for _, thread := range m.Threads {
		messageCount += len(thread.Messages)
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Exported %d posts, %d threads, %d messages to %s.\n",
		len(m.Posts), len(m.Threads), messageCount, outputPath)
	title := strings.TrimSpace(m.Channel.Title)
	if title == "" {
		title = "Untitled channel"
	}
	if m.Channel.Username != "" {
		fmt.Fprintf(&b, "Channel: %s (@%s)\n", title, m.Channel.Username)
	} else {
		fmt.Fprintf(&b, "Channel: %s (private)\n", title)
	}
	coverage := m.Range.Coverage
	if len(m.Posts) == 0 || coverage.OldestPostID == nil || coverage.NewestPostID == nil ||
		coverage.OldestPostAt == nil || coverage.NewestPostAt == nil {
		fmt.Fprintln(&b, "Coverage: complete; empty snapshot; posts null..null; times null..null.")
	} else {
		fmt.Fprintf(&b, "Coverage: complete; posts %d..%d; times %d..%d.\n",
			*coverage.OldestPostID, *coverage.NewestPostID, *coverage.OldestPostAt, *coverage.NewestPostAt)
	}
	var available, none, unavailable int
	for _, author := range m.Authors {
		switch author.Avatar.State {
		case bundle.AvatarStateAvailable:
			available++
		case bundle.AvatarStateNone:
			none++
		case bundle.AvatarStateUnavailable:
			unavailable++
		}
	}
	fmt.Fprintf(&b, "Avatars: %d available, %d none, %d unavailable.\n", available, none, unavailable)
	return b.String()
}
