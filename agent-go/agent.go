package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"runtime"
	"strings"
	"time"
)

const agentCloseCodeRevoked = 4003

type AgentConfig struct {
	HubURL             string
	NodeToken          string
	NodeID             string
	Transport          string
	ReadTimeout        time.Duration
	WsPingInterval     time.Duration
	InsecureSkipVerify bool
}

type AgentClient struct {
	cfg           AgentConfig
	baseURL       string
	wsURL         string
	transportMode string
	rt            *ShellRuntime
	dialer        *net.Dialer
	tlsCfg        *tls.Config
	streamClient  *http.Client
	postClient    *http.Client
}

type callMessage struct {
	ReqID string         `json:"req_id"`
	Tool  string         `json:"tool"`
	Args  map[string]any `json:"args"`
}

type wsInboundMessage struct {
	Type   string         `json:"type"`
	NodeID string         `json:"node_id"`
	ReqID  string         `json:"req_id"`
	Tool   string         `json:"tool"`
	Args   map[string]any `json:"args"`
}

type mcpContent struct {
	Type     string `json:"type"`
	Text     string `json:"text,omitempty"`
	Data     string `json:"data,omitempty"`
	MimeType string `json:"mimeType,omitempty"`
}

type mcpResult struct {
	IsError bool         `json:"isError"`
	Content []mcpContent `json:"content"`
}

type agentResultBody struct {
	ReqID     string     `json:"req_id"`
	OK        bool       `json:"ok"`
	McpResult *mcpResult `json:"mcpResult,omitempty"`
	Error     string     `json:"error,omitempty"`
}

type wsResultMessage struct {
	Type      string     `json:"type"`
	ReqID     string     `json:"req_id"`
	OK        bool       `json:"ok"`
	McpResult *mcpResult `json:"mcpResult,omitempty"`
	Error     string     `json:"error,omitempty"`
}

type httpStatusError struct {
	StatusCode int
	Message    string
}

func (e *httpStatusError) Error() string {
	if e.Message != "" {
		return fmt.Sprintf("HTTP %d: %s", e.StatusCode, e.Message)
	}
	return fmt.Sprintf("HTTP %d", e.StatusCode)
}

// deadlineConn refreshes the read deadline before each Read so that an idle
// SSE stream (e.g. half-open TCP after Android Wi-Fi/cellular switch) fails
// fast instead of hanging forever.
type deadlineConn struct {
	net.Conn
	readTimeout time.Duration
}

func (c *deadlineConn) Read(b []byte) (int, error) {
	if c.readTimeout > 0 {
		_ = c.Conn.SetReadDeadline(time.Now().Add(c.readTimeout))
	}
	return c.Conn.Read(b)
}

func normalizeHubURLs(rawURL string) (httpBaseURL string, wsURL string, explicitWS bool) {
	trimmed := strings.TrimRight(strings.TrimSpace(rawURL), "/")
	trimmed = strings.TrimSuffix(trimmed, "/mcp")
	trimmed = strings.TrimSuffix(trimmed, "/agent/ws")
	trimmed = strings.TrimSuffix(trimmed, "/agent/stream")

	lower := strings.ToLower(trimmed)
	explicitWS = strings.HasPrefix(lower, "ws://") || strings.HasPrefix(lower, "wss://")

	switch {
	case strings.HasPrefix(lower, "wss://"):
		httpBaseURL = "https://" + trimmed[6:]
		wsURL = "wss://" + trimmed[6:] + "/agent/ws"
	case strings.HasPrefix(lower, "ws://"):
		httpBaseURL = "http://" + trimmed[5:]
		wsURL = "ws://" + trimmed[5:] + "/agent/ws"
	case strings.HasPrefix(lower, "https://"):
		httpBaseURL = trimmed
		wsURL = "wss://" + trimmed[8:] + "/agent/ws"
	case strings.HasPrefix(lower, "http://"):
		httpBaseURL = trimmed
		wsURL = "ws://" + trimmed[7:] + "/agent/ws"
	default:
		httpBaseURL = trimmed
		wsURL = trimmed + "/agent/ws"
	}
	return httpBaseURL, wsURL, explicitWS
}

func NewAgentClient(cfg AgentConfig, rt *ShellRuntime) (*AgentClient, error) {
	hubURL := strings.TrimSpace(cfg.HubURL)
	if hubURL == "" {
		return nil, errors.New("Hub URL is required (--connect <url> or HOST_REPL_HUB_URL)")
	}
	if strings.TrimSpace(cfg.NodeToken) == "" {
		return nil, errors.New("Node token is required (--token <token> or HOST_REPL_NODE_TOKEN)")
	}
	if cfg.ReadTimeout <= 0 {
		cfg.ReadTimeout = 65 * time.Second
	}
	if cfg.WsPingInterval <= 0 {
		cfg.WsPingInterval = 30 * time.Second
	}
	if cfg.WsPingInterval < 5*time.Second {
		cfg.WsPingInterval = 5 * time.Second
	}

	baseURL, wsURL, explicitWS := normalizeHubURLs(hubURL)
	mode := strings.ToLower(strings.TrimSpace(cfg.Transport))
	if explicitWS {
		mode = "ws"
	} else if mode == "" {
		mode = "auto"
	}
	if mode != "auto" && mode != "ws" && mode != "sse" {
		return nil, fmt.Errorf("invalid transport %q (use auto, ws, or sse)", cfg.Transport)
	}

	dialer := &net.Dialer{
		Timeout:   15 * time.Second,
		KeepAlive: 15 * time.Second,
	}

	var tlsCfg *tls.Config
	if rt.isAndroid {
		dialer.Resolver = buildAndroidResolver()
		net.DefaultResolver = dialer.Resolver
		tlsCfg = &tls.Config{
			InsecureSkipVerify: cfg.InsecureSkipVerify,
			RootCAs:            loadAndroidRootCAs(),
		}
	} else {
		if _, err := os.Stat("/etc/resolv.conf"); err != nil {
			dialer.Resolver = buildAndroidResolver()
			net.DefaultResolver = dialer.Resolver
		}
		tlsCfg = &tls.Config{
			InsecureSkipVerify: cfg.InsecureSkipVerify,
		}
	}

	streamTransport := &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		TLSHandshakeTimeout: 15 * time.Second,
		DisableCompression:  true,
		TLSClientConfig:     tlsCfg,
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			conn, err := dialer.DialContext(ctx, network, addr)
			if err != nil {
				return nil, err
			}
			return &deadlineConn{Conn: conn, readTimeout: cfg.ReadTimeout}, nil
		},
	}

	postTransport := &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		DialContext:         dialer.DialContext,
		TLSHandshakeTimeout: 15 * time.Second,
		TLSClientConfig:     tlsCfg,
	}

	return &AgentClient{
		cfg:           cfg,
		baseURL:       baseURL,
		wsURL:         wsURL,
		transportMode: mode,
		rt:            rt,
		dialer:        dialer,
		tlsCfg:        tlsCfg,
		streamClient: &http.Client{
			Transport: streamTransport,
		},
		postClient: &http.Client{
			Transport: postTransport,
			Timeout:   30 * time.Second,
		},
	}, nil
}

func (a *AgentClient) buildHeaders(acceptSSE bool) http.Header {
	stats := a.rt.GetStats()
	info := map[string]any{
		"platform":      a.rt.Platform(),
		"arch":          runtime.GOARCH,
		"hostname":      a.rt.Hostname(),
		"user":          a.rt.Username(),
		"home":          a.rt.Homedir(),
		"node_version":  runtime.Version() + " (agent-go)",
		"default_shell": stats["default_shell"],
		"capabilities":  a.rt.Capabilities(),
	}
	rawInfo, _ := json.Marshal(info)

	h := make(http.Header)
	h.Set("Authorization", "Bearer "+a.cfg.NodeToken)
	if acceptSSE {
		h.Set("Accept", "text/event-stream")
	}
	h.Set("X-Node-Info", base64.StdEncoding.EncodeToString(rawInfo))
	if a.cfg.NodeID != "" {
		h.Set("X-Node-Id", a.cfg.NodeID)
	}
	return h
}

func (a *AgentClient) dispatchTool(tool string, args map[string]any) *mcpResult {
	if args == nil {
		args = map[string]any{}
	}
	var payload map[string]any
	var err error
	isError := false

	switch tool {
	case "shell_exec":
		payload, err = a.rt.Exec(args)
		if err == nil {
			if okVal, ok := payload["ok"].(bool); ok && !okVal {
				isError = true
			}
		}
	case "shell_session_reset":
		payload, err = a.rt.ResetSession(strArg(args, "session_id"))
	case "shell_bg_start":
		payload, err = a.rt.StartBackground(args)
	case "shell_bg_status":
		payload, err = a.rt.GetBackgroundStatus(args)
	case "shell_bg_input":
		payload, err = a.rt.SendBackgroundInput(args)
	case "shell_bg_kill":
		payload, err = a.rt.KillBackground(args)
	case "read_image":
		imgRes, imgErr := a.rt.ReadImage(args)
		if imgErr != nil {
			err = imgErr
			break
		}
		metaJSON, _ := json.MarshalIndent(map[string]any{
			"ok":       true,
			"path":     imgRes.Path,
			"mimeType": imgRes.MimeType,
			"bytes":    imgRes.Bytes,
		}, "", "  ")
		return &mcpResult{
			IsError: false,
			Content: []mcpContent{
				{Type: "text", Text: string(metaJSON)},
				{Type: "image", Data: imgRes.Data, MimeType: imgRes.MimeType},
			},
		}
	case "host_status":
		payload = a.rt.HostStatus()
	case "js_eval", "js_reset":
		err = fmt.Errorf("Tool '%s' is not supported on lightweight Go agent nodes; use shell_exec instead.", tool)
	default:
		err = fmt.Errorf("Unknown tool: %s", tool)
	}

	if err != nil {
		errJSON, _ := json.MarshalIndent(map[string]any{
			"ok":    false,
			"error": err.Error(),
		}, "", "  ")
		return &mcpResult{
			IsError: true,
			Content: []mcpContent{{Type: "text", Text: string(errJSON)}},
		}
	}

	outJSON, _ := json.MarshalIndent(payload, "", "  ")
	return &mcpResult{
		IsError: isError,
		Content: []mcpContent{{Type: "text", Text: string(outJSON)}},
	}
}

func (a *AgentClient) handleCall(ctx context.Context, msg callMessage) {
	res := a.dispatchTool(msg.Tool, msg.Args)
	body := agentResultBody{
		ReqID:     msg.ReqID,
		OK:        true,
		McpResult: res,
	}
	rawBody, err := json.Marshal(body)
	if err != nil {
		log.Printf("[host-repl-agent] marshal error for %s: %v", msg.ReqID, err)
		return
	}

	for attempt := 1; attempt <= 3; attempt++ {
		reqCtx, cancel := context.WithTimeout(ctx, 25*time.Second)
		req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, a.baseURL+"/agent/result", bytes.NewReader(rawBody))
		if err != nil {
			cancel()
			log.Printf("[host-repl-agent] request build error for %s: %v", msg.ReqID, err)
			return
		}
		req.Header.Set("Authorization", "Bearer "+a.cfg.NodeToken)
		req.Header.Set("Content-Type", "application/json")
		if a.cfg.NodeID != "" {
			req.Header.Set("X-Node-Id", a.cfg.NodeID)
		}

		resp, err := a.postClient.Do(req)
		cancel()
		if err == nil {
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
			if resp.StatusCode >= 200 && resp.StatusCode < 300 || resp.StatusCode == 404 || resp.StatusCode == 401 {
				return
			}
			err = fmt.Errorf("HTTP %d", resp.StatusCode)
		}
		if attempt == 3 {
			log.Printf("[host-repl-agent] failed to post result for %s: %v", msg.ReqID, err)
			return
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(time.Duration(attempt) * 300 * time.Millisecond):
		}
	}
}

func (a *AgentClient) handleWsCall(ws *wsConn, msg callMessage) {
	res := a.dispatchTool(msg.Tool, msg.Args)
	raw, err := json.Marshal(wsResultMessage{
		Type:      "result",
		ReqID:     msg.ReqID,
		OK:        true,
		McpResult: res,
	})
	if err != nil {
		log.Printf("[host-repl-agent] marshal error for %s: %v", msg.ReqID, err)
		return
	}
	if err := ws.WriteText(string(raw)); err != nil {
		log.Printf("[host-repl-agent] failed to send ws result for %s: %v", msg.ReqID, err)
	}
}

type sseEvent struct {
	Event string
	Data  string
}

func parseSSEBlock(lines []string) *sseEvent {
	ev := "message"
	var dataLines []string
	for _, line := range lines {
		line = strings.TrimRight(line, "\r\n")
		if line == "" || strings.HasPrefix(line, ":") {
			continue
		}
		if strings.HasPrefix(line, "event:") {
			ev = strings.TrimSpace(line[6:])
		} else if strings.HasPrefix(line, "data:") {
			dataLines = append(dataLines, strings.TrimLeft(line[5:], " "))
		}
	}
	if len(dataLines) == 0 {
		return nil
	}
	return &sseEvent{
		Event: ev,
		Data:  strings.Join(dataLines, "\n"),
	}
}

func (a *AgentClient) Run(ctx context.Context) error {
	backoff := time.Second
	const maxBackoff = 15 * time.Second
	const pendingRetry = 5 * time.Second
	const revokedRetry = 15 * time.Second
	const slowMaxBackoff = 30 * time.Second

	preferSseFallback := false
	awaitingApproval := false
	revoked := false

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}

		tryWs := a.transportMode == "ws" || (a.transportMode == "auto" && !preferSseFallback)
		var connected bool
		var err error

		if tryWs {
			var opened bool
			opened, connected, err = a.connectWebSocketOnce(ctx)
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if connected {
				backoff = time.Second
				awaitingApproval = false
				revoked = false
			}

			var closeErr *wsCloseError
			var hsErr *wsHandshakeError
			switch {
			case errors.As(err, &closeErr) && closeErr.Code == agentCloseCodeRevoked:
				if !revoked {
					backoff = revokedRetry
				}
				revoked = true
				preferSseFallback = false
				log.Printf("[host-repl-agent] hub closed connection (code %d): node token revoked or rotated", closeErr.Code)
			case !opened && errors.As(err, &hsErr) && hsErr.StatusCode == http.StatusForbidden:
				if !awaitingApproval {
					backoff = pendingRetry
				}
				awaitingApproval = true
				preferSseFallback = false
				log.Printf("[host-repl-agent] node is pending approval on the hub (HTTP 403)")
			case !opened && errors.As(err, &hsErr) && hsErr.StatusCode == http.StatusUnauthorized:
				if !revoked {
					backoff = revokedRetry
				}
				revoked = true
				preferSseFallback = false
				log.Printf("[host-repl-agent] node rejected by hub (HTTP 401): check HOST_REPL_NODE_TOKEN")
			case !opened && a.transportMode == "auto":
				log.Printf("[host-repl-agent] WebSocket unavailable (%v); trying SSE fallback...", err)
				var sseOK bool
				sseOK, connected, err = a.connectSseOnce(ctx)
				if sseOK {
					preferSseFallback = true
				}
				if connected {
					backoff = time.Second
					awaitingApproval = false
					revoked = false
				}
			}
		} else {
			_, connected, err = a.connectSseOnce(ctx)
			if connected {
				backoff = time.Second
				awaitingApproval = false
				revoked = false
			}
		}

		if ctx.Err() != nil {
			return ctx.Err()
		}

		var httpErr *httpStatusError
		if errors.As(err, &httpErr) && httpErr.StatusCode == http.StatusForbidden {
			if !awaitingApproval {
				backoff = pendingRetry
			}
			awaitingApproval = true
			log.Printf("[host-repl-agent] node is pending approval on the hub (HTTP 403)")
		} else if errors.As(err, &httpErr) && httpErr.StatusCode == http.StatusUnauthorized {
			if !revoked {
				backoff = revokedRetry
			}
			revoked = true
			log.Printf("[host-repl-agent] node rejected by hub (HTTP 401): check HOST_REPL_NODE_TOKEN")
		} else if err != nil && !revoked && !awaitingApproval {
			log.Printf("[host-repl-agent] connection error: %v", err)
		} else if err == nil {
			log.Printf("[host-repl-agent] connection closed by hub")
		}

		log.Printf("[host-repl-agent] reconnecting in %s...", backoff)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}

		backoff *= 2
		limit := maxBackoff
		if awaitingApproval || revoked {
			limit = slowMaxBackoff
		}
		if backoff > limit {
			backoff = limit
		}
	}
}

func (a *AgentClient) connectWebSocketOnce(ctx context.Context) (opened bool, connected bool, err error) {
	log.Printf("[host-repl-agent] connecting via WebSocket to %s...", a.wsURL)

	ws, err := dialWebSocket(ctx, a.wsURL, a.buildHeaders(false), a.dialer, a.tlsCfg, a.cfg.ReadTimeout)
	if err != nil {
		return false, false, err
	}
	opened = true

	done := make(chan struct{})
	defer func() {
		close(done)
		_ = ws.Close()
	}()

	go func() {
		select {
		case <-ctx.Done():
			_ = ws.WriteClose(1000, "Agent shutting down")
			_ = ws.Close()
		case <-done:
		}
	}()

	go func() {
		ticker := time.NewTicker(a.cfg.WsPingInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				if werr := ws.WriteText("ping"); werr != nil {
					return
				}
			case <-done:
				return
			}
		}
	}()

	for {
		opcode, payload, rerr := ws.ReadMessage()
		if rerr != nil {
			if ctx.Err() != nil {
				return true, connected, ctx.Err()
			}
			return true, connected, rerr
		}
		if opcode != wsOpText {
			continue
		}
		text := string(payload)
		if text == "pong" {
			continue
		}

		var msg wsInboundMessage
		if uerr := json.Unmarshal(payload, &msg); uerr != nil {
			continue
		}

		switch msg.Type {
		case "ready":
			connected = true
			log.Printf("[host-repl-agent] connected via WebSocket as node '%s'", msg.NodeID)
		case "call":
			if msg.ReqID != "" && msg.Tool != "" {
				go a.handleWsCall(ws, callMessage{
					ReqID: msg.ReqID,
					Tool:  msg.Tool,
					Args:  msg.Args,
				})
			}
		}
	}
}

func (a *AgentClient) connectSseOnce(ctx context.Context) (streamOK bool, connected bool, err error) {
	streamURL := a.baseURL + "/agent/stream"
	log.Printf("[host-repl-agent] connecting to %s...", streamURL)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, streamURL, nil)
	if err != nil {
		return false, false, err
	}
	req.Header = a.buildHeaders(true)

	resp, err := a.streamClient.Do(req)
	if err != nil {
		return false, false, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		bodyBytes, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		msg := strings.TrimSpace(string(bodyBytes))
		if msg == "" {
			msg = resp.Status
		}
		return false, false, &httpStatusError{StatusCode: resp.StatusCode, Message: msg}
	}
	streamOK = true

	reader := bufio.NewReaderSize(resp.Body, 16*1024)
	var blockLines []string

	for {
		line, err := reader.ReadString('\n')
		if len(line) > 0 {
			trimmed := strings.TrimRight(line, "\r\n")
			if trimmed == "" {
				if len(blockLines) > 0 {
					ev := parseSSEBlock(blockLines)
					blockLines = blockLines[:0]
					if ev != nil {
						switch ev.Event {
						case "ready":
							connected = true
							var info struct {
								NodeID string `json:"node_id"`
							}
							_ = json.Unmarshal([]byte(ev.Data), &info)
							log.Printf("[host-repl-agent] connected as node '%s'", info.NodeID)
						case "call":
							var msg callMessage
							if uerr := json.Unmarshal([]byte(ev.Data), &msg); uerr != nil {
								log.Printf("[host-repl-agent] invalid call payload: %v", uerr)
							} else {
								go a.handleCall(ctx, msg)
							}
						}
					}
				}
			} else {
				blockLines = append(blockLines, trimmed)
			}
		}

		if err != nil {
			if errors.Is(err, io.EOF) {
				return streamOK, connected, nil
			}
			return streamOK, connected, err
		}
	}
}
