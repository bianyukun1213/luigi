package cli

import (
	"errors"
	"fmt"
	"io"
	"os"

	"golang.org/x/term"
)

// TerminalPrompter reads secrets from a real terminal with echo disabled.
type TerminalPrompter struct {
	in  *os.File
	out io.Writer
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
