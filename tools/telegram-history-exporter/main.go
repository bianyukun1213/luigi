package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"

	"github.com/gotd/td/telegram"

	"github.com/bianyukun1213/luigi/tools/telegram-history-exporter/internal/cli"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	prompt := cli.NewTerminalPrompter(os.Stdin, os.Stderr)
	app := cli.NewApp(os.Stdout, os.Stderr, os.Getenv, prompt, telegram.Options{})
	os.Exit(app.Run(ctx, os.Args[1:]))
}
