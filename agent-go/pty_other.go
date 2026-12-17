//go:build !linux && !darwin

package main

import (
	"errors"
	"os"
)

func openPTY(cols, rows int) (*os.File, *os.File, error) {
	return nil, nil, errors.New("PTY is not supported on this platform")
}
