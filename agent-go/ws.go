package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

const (
	wsOpContinuation = 0x0
	wsOpText         = 0x1
	wsOpBinary       = 0x2
	wsOpClose        = 0x8
	wsOpPing         = 0x9
	wsOpPong         = 0xA
)

type wsHandshakeError struct {
	StatusCode int
	Message    string
}

func (e *wsHandshakeError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("HTTP %d: %s", e.StatusCode, e.Message)
	}
	return fmt.Sprintf("HTTP %d", e.StatusCode)
}

type wsCloseError struct {
	Code   int
	Reason string
}

func (e *wsCloseError) Error() string {
	if e.Reason != "" {
		return fmt.Sprintf("websocket closed (%d): %s", e.Code, e.Reason)
	}
	return fmt.Sprintf("websocket closed (%d)", e.Code)
}

type wsConn struct {
	conn        net.Conn
	br          *bufio.Reader
	writeMu     sync.Mutex
	readTimeout time.Duration
	closed      bool
}

func computeWebSocketAccept(key string) string {
	h := sha1.New()
	_, _ = io.WriteString(h, key+wsGUID)
	return base64.StdEncoding.EncodeToString(h.Sum(nil))
}

func dialWebSocket(
	ctx context.Context,
	rawURL string,
	headers http.Header,
	dialer *net.Dialer,
	tlsCfg *tls.Config,
	readTimeout time.Duration,
) (*wsConn, error) {
	u, err := url.Parse(rawURL)
	if err != nil {
		return nil, err
	}

	isTLS := strings.EqualFold(u.Scheme, "wss") || strings.EqualFold(u.Scheme, "https")
	host := u.Host
	if host == "" {
		return nil, errors.New("websocket URL missing host")
	}
	dialAddr := host
	if _, _, splitErr := net.SplitHostPort(host); splitErr != nil {
		if isTLS {
			dialAddr = net.JoinHostPort(host, "443")
		} else {
			dialAddr = net.JoinHostPort(host, "80")
		}
	}

	dialCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()

	rawConn, err := dialer.DialContext(dialCtx, "tcp", dialAddr)
	if err != nil {
		return nil, err
	}

	if isTLS {
		serverName, _, splitErr := net.SplitHostPort(dialAddr)
		if splitErr != nil {
			serverName = host
		}
		cfg := &tls.Config{}
		if tlsCfg != nil {
			cfg = tlsCfg.Clone()
		}
		if cfg.ServerName == "" {
			cfg.ServerName = serverName
		}
		tlsConn := tls.Client(rawConn, cfg)
		if err := tlsConn.HandshakeContext(dialCtx); err != nil {
			_ = rawConn.Close()
			return nil, err
		}
		rawConn = tlsConn
	}

	var keyBytes [16]byte
	if _, err := rand.Read(keyBytes[:]); err != nil {
		_ = rawConn.Close()
		return nil, err
	}
	wsKey := base64.StdEncoding.EncodeToString(keyBytes[:])

	reqPath := u.RequestURI()
	if reqPath == "" {
		reqPath = "/"
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://"+host+reqPath, nil)
	if err != nil {
		_ = rawConn.Close()
		return nil, err
	}
	req.Host = host
	for k, vals := range headers {
		for _, v := range vals {
			req.Header.Add(k, v)
		}
	}
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Sec-WebSocket-Version", "13")
	req.Header.Set("Sec-WebSocket-Key", wsKey)

	_ = rawConn.SetDeadline(time.Now().Add(15 * time.Second))
	if err := req.Write(rawConn); err != nil {
		_ = rawConn.Close()
		return nil, err
	}

	br := bufio.NewReaderSize(rawConn, 16*1024)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		_ = rawConn.Close()
		return nil, err
	}
	_ = rawConn.SetDeadline(time.Time{})

	if resp.StatusCode != http.StatusSwitchingProtocols {
		bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		resp.Body.Close()
		_ = rawConn.Close()
		msg := strings.TrimSpace(string(bodyBytes))
		if msg == "" {
			msg = resp.Status
		}
		return nil, &wsHandshakeError{StatusCode: resp.StatusCode, Message: msg}
	}
	resp.Body.Close()

	if !strings.EqualFold(resp.Header.Get("Upgrade"), "websocket") {
		_ = rawConn.Close()
		return nil, errors.New("missing Upgrade: websocket header in 101 response")
	}
	expectedAccept := computeWebSocketAccept(wsKey)
	if resp.Header.Get("Sec-WebSocket-Accept") != expectedAccept {
		_ = rawConn.Close()
		return nil, errors.New("invalid Sec-WebSocket-Accept in 101 response")
	}

	return &wsConn{
		conn:        rawConn,
		br:          br,
		readTimeout: readTimeout,
	}, nil
}

func (w *wsConn) WriteText(text string) error {
	return w.writeFrame(wsOpText, []byte(text))
}

func (w *wsConn) WriteClose(code int, reason string) error {
	w.writeMu.Lock()
	if w.closed {
		w.writeMu.Unlock()
		return nil
	}
	w.closed = true
	w.writeMu.Unlock()

	var payload []byte
	if code > 0 {
		reasonBytes := []byte(reason)
		if len(reasonBytes) > 123 {
			reasonBytes = reasonBytes[:123]
		}
		payload = make([]byte, 2+len(reasonBytes))
		binary.BigEndian.PutUint16(payload[:2], uint16(code))
		copy(payload[2:], reasonBytes)
	}
	return w.writeFrame(wsOpClose, payload)
}

func (w *wsConn) Close() error {
	w.writeMu.Lock()
	w.closed = true
	w.writeMu.Unlock()
	return w.conn.Close()
}

func (w *wsConn) writeFrame(opcode byte, payload []byte) error {
	w.writeMu.Lock()
	defer w.writeMu.Unlock()

	var maskKey [4]byte
	if _, err := rand.Read(maskKey[:]); err != nil {
		return err
	}

	n := len(payload)
	header := make([]byte, 0, 14)
	header = append(header, 0x80|(opcode&0x0F))

	switch {
	case n <= 125:
		header = append(header, 0x80|byte(n))
	case n <= 65535:
		header = append(header, 0x80|126)
		var lenBuf [2]byte
		binary.BigEndian.PutUint16(lenBuf[:], uint16(n))
		header = append(header, lenBuf[:]...)
	default:
		header = append(header, 0x80|127)
		var lenBuf [8]byte
		binary.BigEndian.PutUint64(lenBuf[:], uint64(n))
		header = append(header, lenBuf[:]...)
	}
	header = append(header, maskKey[:]...)

	masked := make([]byte, n)
	for i := 0; i < n; i++ {
		masked[i] = payload[i] ^ maskKey[i%4]
	}

	_ = w.conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
	if _, err := w.conn.Write(header); err != nil {
		return err
	}
	if n > 0 {
		if _, err := w.conn.Write(masked); err != nil {
			return err
		}
	}
	_ = w.conn.SetWriteDeadline(time.Time{})
	return nil
}

func (w *wsConn) readSingleFrame() (fin bool, opcode byte, payload []byte, err error) {
	if w.readTimeout > 0 {
		_ = w.conn.SetReadDeadline(time.Now().Add(w.readTimeout))
	}
	var hdr [2]byte
	if _, err = io.ReadFull(w.br, hdr[:]); err != nil {
		return false, 0, nil, err
	}
	fin = (hdr[0] & 0x80) != 0
	opcode = hdr[0] & 0x0F
	masked := (hdr[1] & 0x80) != 0
	length := uint64(hdr[1] & 0x7F)

	switch length {
	case 126:
		var ext [2]byte
		if _, err = io.ReadFull(w.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = uint64(binary.BigEndian.Uint16(ext[:]))
	case 127:
		var ext [8]byte
		if _, err = io.ReadFull(w.br, ext[:]); err != nil {
			return false, 0, nil, err
		}
		length = binary.BigEndian.Uint64(ext[:])
	}

	if length > 32*1024*1024 {
		return false, 0, nil, fmt.Errorf("websocket frame too large: %d bytes", length)
	}

	var maskKey [4]byte
	if masked {
		if _, err = io.ReadFull(w.br, maskKey[:]); err != nil {
			return false, 0, nil, err
		}
	}

	payload = make([]byte, length)
	if length > 0 {
		if _, err = io.ReadFull(w.br, payload); err != nil {
			return false, 0, nil, err
		}
	}
	if masked {
		for i := range payload {
			payload[i] ^= maskKey[i%4]
		}
	}
	return fin, opcode, payload, nil
}

func (w *wsConn) ReadMessage() (byte, []byte, error) {
	var msgOpcode byte
	var msgBuf []byte
	assembling := false

	for {
		fin, opcode, payload, err := w.readSingleFrame()
		if err != nil {
			return 0, nil, err
		}

		switch opcode {
		case wsOpPing:
			_ = w.writeFrame(wsOpPong, payload)
			continue
		case wsOpPong:
			continue
		case wsOpClose:
			code := 1005
			reason := ""
			if len(payload) >= 2 {
				code = int(binary.BigEndian.Uint16(payload[:2]))
				if len(payload) > 2 {
					reason = string(payload[2:])
				}
			}
			_ = w.WriteClose(code, "")
			return 0, nil, &wsCloseError{Code: code, Reason: reason}
		case wsOpText, wsOpBinary:
			if fin && !assembling {
				return opcode, payload, nil
			}
			msgOpcode = opcode
			msgBuf = append(msgBuf[:0], payload...)
			assembling = true
		case wsOpContinuation:
			if !assembling {
				return 0, nil, errors.New("unexpected continuation frame")
			}
			msgBuf = append(msgBuf, payload...)
			if fin {
				return msgOpcode, msgBuf, nil
			}
		default:
			continue
		}
	}
}
