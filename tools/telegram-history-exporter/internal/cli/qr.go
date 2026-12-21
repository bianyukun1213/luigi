package cli

import (
	"fmt"
	"io"
	"strings"

	"rsc.io/qr"
)

func renderQR(w io.Writer, loginURL string) error {
	code, err := qr.Encode(loginURL, qr.M)
	if err != nil {
		return fmt.Errorf("render Telegram login QR: %w", err)
	}

	const quietZone = 4
	width := code.Size + 2*quietZone
	height := width
	blackAt := func(x, y int) bool {
		if y >= height || x < quietZone || x >= width-quietZone || y < quietZone || y >= height-quietZone {
			return false
		}
		return code.Black(x-quietZone, y-quietZone)
	}

	var out strings.Builder
	out.Grow(width * (height / 2) * 4)
	// Two module rows per terminal line keep a scannable code inside a
	// normal maximized terminal window. Black foreground on a white
	// background preserves the dark-on-light polarity QR scanners expect.
	for y := 0; y < height; y += 2 {
		out.WriteString("\x1b[30;47m")
		for x := 0; x < width; x++ {
			top, bottom := blackAt(x, y), blackAt(x, y+1)
			var glyph string
			switch {
			case top && bottom:
				glyph = "█"
			case top:
				glyph = "▀"
			case bottom:
				glyph = "▄"
			default:
				glyph = " "
			}
			out.WriteString(glyph)
			out.WriteString(glyph)
		}
		out.WriteString("\x1b[0m\n")
	}
	out.WriteString("\x1b[0m")
	_, err = io.WriteString(w, out.String())
	return err
}
