package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/exporter"
)

// LinePrompter reads one visible line of interactive input. The production
// TerminalPrompter implements it; tests supply scripted line readers.
type LinePrompter interface {
	ReadLine(ctx context.Context, prompt string) (string, error)
}

var errChannelSelectionCancelled = errors.New("channel selection was cancelled")

// chooseJoinedChannel presents the joined broadcast channels and reads a
// selection. Displayed numbers always refer to the currently displayed list,
// so selecting a number after a search maps to the matching entry.
func (a *App) chooseJoinedChannel(ctx context.Context, channels []exporter.JoinedChannel) (exporter.JoinedChannel, error) {
	var zero exporter.JoinedChannel
	linePrompter, ok := a.Prompt.(LinePrompter)
	if a.Prompt == nil || !a.Prompt.Interactive() || !ok {
		return zero, errors.New("no interactive terminal is available for channel selection; pass --channel @username")
	}
	if len(channels) == 0 {
		return zero, errors.New("the exporter account has not joined any broadcast channels")
	}
	current := channels
	a.displayChannels("Joined broadcast channels:", current)
	for {
		if err := ctx.Err(); err != nil {
			return zero, err
		}
		line, err := linePrompter.ReadLine(ctx, "Select a channel by number, search by title or username, or enter q to cancel: ")
		if err != nil {
			if ctxErr := ctx.Err(); ctxErr != nil {
				return zero, ctxErr
			}
			if errors.Is(err, io.EOF) {
				return zero, errChannelSelectionCancelled
			}
			return zero, fmt.Errorf("read channel selection: %w", err)
		}
		answer := strings.TrimSpace(line)
		if answer == "" {
			current = channels
			a.displayChannels("Joined broadcast channels:", current)
			continue
		}
		if strings.EqualFold(answer, "q") || strings.EqualFold(answer, "quit") {
			return zero, errChannelSelectionCancelled
		}
		if number, err := strconv.Atoi(answer); err == nil {
			if number >= 1 && number <= len(current) {
				chosen := current[number-1]
				fmt.Fprintf(a.Stdout, "Selected channel: %s\n", formatChannelChoice(chosen))
				return chosen, nil
			}
			fmt.Fprintf(a.Stdout, "Invalid selection: enter a number between 1 and %d, a search term, or q to cancel.\n", len(current))
			continue
		}
		matches := filterJoinedChannels(channels, answer)
		if len(matches) == 0 {
			fmt.Fprintln(a.Stdout, "No joined broadcast channels match that search.")
			current = channels
			a.displayChannels("Joined broadcast channels:", current)
			continue
		}
		current = matches
		a.displayChannels("Matching joined broadcast channels:", current)
	}
}

func filterJoinedChannels(channels []exporter.JoinedChannel, query string) []exporter.JoinedChannel {
	needle := strings.ToLower(strings.TrimSpace(query))
	usernameNeedle := strings.TrimPrefix(needle, "@")
	matches := make([]exporter.JoinedChannel, 0)
	for _, channel := range channels {
		title := strings.ToLower(channel.Title)
		username := strings.ToLower(channel.Username)
		if strings.Contains(title, needle) {
			matches = append(matches, channel)
			continue
		}
		if username != "" && (strings.Contains(username, usernameNeedle) || strings.Contains("@"+username, needle)) {
			matches = append(matches, channel)
		}
	}
	return matches
}

func (a *App) displayChannels(header string, channels []exporter.JoinedChannel) {
	fmt.Fprintln(a.Stdout, header)
	for index, channel := range channels {
		fmt.Fprintf(a.Stdout, "%d. %s\n", index+1, formatChannelChoice(channel))
	}
}

func formatChannelChoice(channel exporter.JoinedChannel) string {
	title := cleanDisplayText(channel.Title)
	if title == "" {
		title = "untitled channel"
	}
	if username := cleanDisplayText(channel.Username); username != "" {
		return fmt.Sprintf("%s (@%s)", title, username)
	}
	return fmt.Sprintf("%s (private)", title)
}

// cleanDisplayText strips control characters from operator-visible channel
// metadata so a title cannot rewrite terminal lines or inject escapes.
func cleanDisplayText(value string) string {
	var builder strings.Builder
	for _, r := range value {
		if r == '\n' || r == '\r' || r == '\t' || unicode.IsControl(r) {
			builder.WriteRune(' ')
			continue
		}
		builder.WriteRune(r)
	}
	return strings.TrimSpace(builder.String())
}
