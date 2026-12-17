//go:build darwin

package main

import (
	"bytes"
	"fmt"
	"os"
	"syscall"
	"unsafe"
)

type ptyWinsize struct {
	Rows uint16
	Cols uint16
	X    uint16
	Y    uint16
}

func openPTY(cols, rows int) (*os.File, *os.File, error) {
	masterFD, err := syscall.Open("/dev/ptmx", syscall.O_RDWR|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, nil, fmt.Errorf("open /dev/ptmx: %w", err)
	}
	master := os.NewFile(uintptr(masterFD), "/dev/ptmx")

	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), uintptr(syscall.TIOCPTYGRANT), 0); errno != 0 {
		_ = master.Close()
		return nil, nil, fmt.Errorf("TIOCPTYGRANT: %w", errno)
	}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), uintptr(syscall.TIOCPTYUNLK), 0); errno != 0 {
		_ = master.Close()
		return nil, nil, fmt.Errorf("TIOCPTYUNLK: %w", errno)
	}

	var nameBuf [128]byte
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), uintptr(syscall.TIOCPTYGNAME), uintptr(unsafe.Pointer(&nameBuf[0]))); errno != 0 {
		_ = master.Close()
		return nil, nil, fmt.Errorf("TIOCPTYGNAME: %w", errno)
	}
	idx := bytes.IndexByte(nameBuf[:], 0)
	if idx <= 0 {
		_ = master.Close()
		return nil, nil, fmt.Errorf("TIOCPTYGNAME returned invalid slave path")
	}
	slaveName := string(nameBuf[:idx])

	slaveFD, err := syscall.Open(slaveName, syscall.O_RDWR|syscall.O_NOCTTY|syscall.O_CLOEXEC, 0)
	if err != nil {
		_ = master.Close()
		return nil, nil, fmt.Errorf("open %s: %w", slaveName, err)
	}
	slave := os.NewFile(uintptr(slaveFD), slaveName)

	_ = setPTYSize(master, cols, rows)
	return master, slave, nil
}

func setPTYSize(master *os.File, cols, rows int) error {
	ws := ptyWinsize{
		Rows: uint16(rows),
		Cols: uint16(cols),
	}
	_, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), uintptr(syscall.TIOCSWINSZ), uintptr(unsafe.Pointer(&ws)))
	if errno != 0 {
		return errno
	}
	return nil
}
