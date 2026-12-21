package cli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strconv"
	"strings"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/bundle"
	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/exporter"
)

const exportUsage = `Usage: telegram-history-exporter export [--channel SELECTOR] --output PATH [options]

  --channel SELECTOR   Public broadcast channel: @username or t.me/<username>
                       Without --channel, an interactive terminal offers the
                       account's joined broadcast channels, public and private.
  --output PATH        Bundle ZIP to write (required)
  --session PATH       Reopen an encrypted named session, or create one when absent.
                       Without --session the authorization stays in memory only.
  --since UNIX         Inclusive lower bound on original channel-post send time
  --until UNIX         Inclusive upper bound on original channel-post send time
  --min-post-id N      Inclusive lower bound on original channel-post id
  --max-post-id N      Inclusive upper bound on original channel-post id
  --force              Replace an existing output file atomically
  --method qr|phone    Authorization method when a login is needed (default: qr)

--since/--until and --min-post-id/--max-post-id combine as an intersection.
Every selected channel post contributes its complete current comment thread;
comment timestamps never truncate a thread. Posts without a comment thread are
omitted. An existing output is refused unless --force is given; a failed run
never replaces a previous bundle or leaves a temporary file behind.

Without --channel, an interactive terminal lists only the account's joined
broadcast channels. Enter a number to select, text to filter by title or
username, or q/quit to cancel; EOF and Ctrl-C also cancel without writing a
bundle. The dialog list and access hashes stay in memory and never appear in a
bundle, summary, filename or error.

Application credentials and the session passphrase come from environment
variables; phone, code and two-factor values come from a no-echo prompt. No
credential is accepted as a command argument.
`

type optionalInt64 struct {
	set   bool
	value int64
}

func (o *optionalInt64) String() string {
	if !o.set {
		return ""
	}
	return strconv.FormatInt(o.value, 10)
}

func (o *optionalInt64) Set(raw string) error {
	value, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	if err != nil {
		return errors.New("expected an integer")
	}
	o.set = true
	o.value = value
	return nil
}

func (o *optionalInt64) ptr() *int64 {
	if !o.set {
		return nil
	}
	value := o.value
	return &value
}

func (a *App) runExport(ctx context.Context, args []string) int {
	fs := flag.NewFlagSet("export", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	channelFlag := fs.String("channel", "", "public channel selector")
	outputFlag := fs.String("output", "", "bundle output path")
	sessionFlag := fs.String("session", "", "encrypted session path")
	methodFlag := fs.String("method", string(exporter.MethodQR), "qr or phone")
	forceFlag := fs.Bool("force", false, "replace an existing output")
	var (
		since     optionalInt64
		until     optionalInt64
		minPostID optionalInt64
		maxPostID optionalInt64
	)
	fs.Var(&since, "since", "inclusive lower bound on original channel-post time")
	fs.Var(&until, "until", "inclusive upper bound on original channel-post time")
	fs.Var(&minPostID, "min-post-id", "inclusive lower bound on original channel-post id")
	fs.Var(&maxPostID, "max-post-id", "inclusive upper bound on original channel-post id")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Fprint(a.Stdout, exportUsage)
			return 0
		}
		a.printOptionError("export", err)
		fmt.Fprint(a.Stderr, exportUsage)
		return 2
	}
	if fs.NArg() != 0 {
		a.errorf("export does not accept positional arguments")
		return 2
	}
	method := exporter.Method(strings.TrimSpace(*methodFlag))
	if method != exporter.MethodQR && method != exporter.MethodPhone {
		a.errorf("--method must be qr or phone")
		return 2
	}
	channelProvided := false
	fs.Visit(func(f *flag.Flag) {
		if f.Name == "channel" {
			channelProvided = true
		}
	})
	if channelProvided {
		if _, err := exporter.NormalizeChannelSelector(*channelFlag); err != nil {
			a.errorf("invalid --channel: %v", err)
			return 2
		}
	}
	if !channelProvided {
		if a.Prompt == nil || !a.Prompt.Interactive() {
			a.errorf("export requires --channel @username or a public t.me/<username> link when no interactive terminal is available for channel selection")
			return 2
		}
		if _, ok := a.Prompt.(LinePrompter); !ok {
			a.errorf("export requires --channel @username or a public t.me/<username> link when the interactive terminal cannot read channel selection input")
			return 2
		}
	}
	if strings.TrimSpace(*outputFlag) == "" {
		a.errorf("export requires --output PATH")
		return 2
	}

	if since.set && (since.value < 0 || since.value > bundle.MaxSafeInteger) {
		a.errorf("--since must be a Unix timestamp between 0 and %d", bundle.MaxSafeInteger)
		return 2
	}
	if until.set && (until.value < 0 || until.value > bundle.MaxSafeInteger) {
		a.errorf("--until must be a Unix timestamp between 0 and %d", bundle.MaxSafeInteger)
		return 2
	}
	if minPostID.set && (minPostID.value < 1 || minPostID.value > bundle.MaxSafeInteger) {
		a.errorf("--min-post-id must be a positive integer up to %d", bundle.MaxSafeInteger)
		return 2
	}
	if maxPostID.set && (maxPostID.value < 1 || maxPostID.value > bundle.MaxSafeInteger) {
		a.errorf("--max-post-id must be a positive integer up to %d", bundle.MaxSafeInteger)
		return 2
	}
	if since.set && until.set && since.value > until.value {
		a.errorf("--since must not be later than --until")
		return 2
	}
	if minPostID.set && maxPostID.set && minPostID.value > maxPostID.value {
		a.errorf("--min-post-id must not be greater than --max-post-id")
		return 2
	}
	if a.checkContext(ctx) {
		return 1
	}

	// Refuse an existing output before any account work or prompting.
	if err := bundle.PrecheckOutput(*outputFlag, *forceFlag); err != nil {
		a.printError(err)
		return 1
	}

	apiID, apiHash, err := a.applicationCredentials()
	if err != nil {
		a.printError(err)
		return 1
	}
	storage, _, err := a.prepareSessionStorage(ctx, *sessionFlag)
	if err != nil {
		if a.printSessionOpenError(err) {
			return 1
		}
		a.printError(err)
		return 1
	}

	var manifest *bundle.Manifest
	selectionCancelled := false
	_, err = exporter.Login(ctx, exporter.LoginRequest{
		APIID:          apiID,
		APIHash:        apiHash,
		Method:         method,
		SessionStorage: storage,
		ClientOptions:  a.ClientOptions,
		Credentials:    &cliCredentials{app: a},
		ShowQR:         a.showQR,
	}, func(ctx context.Context, active *exporter.Authorized) error {
		options := exporter.ExportOptions{
			Since:               since.ptr(),
			Until:               until.ptr(),
			MinPostID:           minPostID.ptr(),
			MaxPostID:           maxPostID.ptr(),
			Now:                 a.Now,
			Sleep:               a.Sleep,
			MaxFloodWaitRetries: a.MaxFloodWaitRetries,
		}
		var exported *bundle.Manifest
		var exportErr error
		if channelProvided {
			options.ChannelSelector = *channelFlag
			exported, exportErr = exporter.Export(ctx, active, options)
		} else {
			channels, listErr := exporter.ListJoinedChannels(ctx, active, exporter.DialogOptions{
				Sleep:               a.Sleep,
				MaxFloodWaitRetries: a.MaxFloodWaitRetries,
			})
			if listErr != nil {
				return listErr
			}
			selected, chooseErr := a.chooseJoinedChannel(ctx, channels)
			if chooseErr != nil {
				if errors.Is(chooseErr, errChannelSelectionCancelled) {
					selectionCancelled = true
				}
				return chooseErr
			}
			exported, exportErr = exporter.ExportSelected(ctx, active, &selected, options)
		}
		if exportErr != nil {
			return exportErr
		}
		manifest = exported
		return nil
	})
	if err != nil {
		if selectionCancelled {
			fmt.Fprintln(a.Stderr, "export cancelled: no channel was selected; no bundle was written")
			return 1
		}
		if a.printSessionOpenError(err) {
			return 1
		}
		a.printError(err)
		return 1
	}
	if manifest == nil {
		if ctxErr := ctx.Err(); ctxErr != nil {
			a.errorf("cancelled: %v", ctxErr)
			return 1
		}
		a.errorf("export finished without producing a manifest")
		return 1
	}
	if err := bundle.Publish(ctx, *outputFlag, manifest, *forceFlag, a.Limits); err != nil {
		a.printError(err)
		return 1
	}
	messageCount := 0
	for _, thread := range manifest.Threads {
		messageCount += len(thread.Messages)
	}
	summaryName := cleanDisplayText(manifest.Channel.Title)
	if name := cleanDisplayText(manifest.Channel.Username); name != "" {
		summaryName = "@" + name
	}
	if summaryName == "" {
		summaryName = "selected channel"
	}
	fmt.Fprintf(a.Stdout, "Exported %s to %s (%d posts, %d threads, %d messages).\n",
		summaryName, *outputFlag, len(manifest.Posts), len(manifest.Threads), messageCount)
	return 0
}
