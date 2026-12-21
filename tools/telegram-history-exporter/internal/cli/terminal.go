package cli

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"

	"golang.org/x/term"
)

// TerminalPrompter reads secrets from a real terminal with echo disabled.
type TerminalPrompter struct {
	in    *os.File
	out   io.Writer
	lines *bufio.Reader
}

// NewTerminalPrompter creates a no-echo prompt bound to terminal input.
func NewTerminalPrompter(in *os.File, out io.Writer) *TerminalPrompter {
	return &TerminalPrompter{in: in, out: out}
}

// Interactive reports whether stdin is a terminal suitable for hidden input.
func (p *TerminalPrompter) Interactive() bool {
	return p != nil && p.in != nil && term.IsTerminal(int(p.in.Fd()))
}

// ReadSecret prints prompt, reads without echo, and emits a newline because
// the entered value itself is not echoed by the terminal.
func (p *TerminalPrompter) ReadSecret(prompt string) (string, error) {
	if !p.Interactive() {
		return "", errors.New("no interactive terminal is available")
	}
	if _, err := fmt.Fprint(p.out, prompt); err != nil {
		return "", err
	}
	value, err := term.ReadPassword(int(p.in.Fd()))
	_, _ = fmt.Fprintln(p.out)
	if err != nil {
		return "", err
	}
	return string(value), nil
}

// ReadLine prints prompt and reads one visible line from the terminal. The
// read runs in a goroutine so context cancellation (Ctrl-C) can end the
// chooser even while the terminal waits for input; the process exits after
// cancellation.
func (p *TerminalPrompter) ReadLine(ctx context.Context, prompt string) (string, error) {
	if !p.Interactive() {
		return "", errors.New("no interactive terminal is available")
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if p.out != nil {
		if _, err := fmt.Fprint(p.out, prompt); err != nil {
			return "", err
		}
	}
	if p.lines == nil {
		p.lines = bufio.NewReader(p.in)
	}
	type lineResult struct {
		line string
		err  error
	}
	done := make(chan lineResult, 1)
	go func() {
		line, err := p.lines.ReadString('\n')
		done <- lineResult{line: line, err: err}
	}()
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case result := <-done:
		if result.err != nil {
			if errors.Is(result.err, io.EOF) && result.line != "" {
				return strings.TrimRight(result.line, "\r\n"), nil
			}
			return "", result.err
		}
		return strings.TrimRight(result.line, "\r\n"), nil
	}
}
