package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestShellExecAndSession(t *testing.T) {
	rt := NewShellRuntime()
	tmpDir := t.TempDir()
	subDir := filepath.Join(tmpDir, "sub")
	if err := os.Mkdir(subDir, 0o755); err != nil {
		t.Fatal(err)
	}

	res, err := rt.Exec(map[string]any{
		"command":    "cd sub && pwd",
		"cwd":        tmpDir,
		"session_id": "s1",
		"env":        map[string]any{"FOO": "bar42"},
	})
	if err != nil {
		t.Fatalf("exec failed: %v", err)
	}
	if ok, _ := res["ok"].(bool); !ok {
		t.Fatalf("expected ok=true, got %+v", res)
	}
	gotCwd, _ := res["cwd"].(string)
	// Resolve symlinks (macOS /var -> /private/var)
	realSub, _ := filepath.EvalSymlinks(subDir)
	realGot, _ := filepath.EvalSymlinks(gotCwd)
	if realGot != realSub {
		t.Fatalf("expected cwd=%s, got %s", realSub, realGot)
	}

	// Second call in same session should inherit cwd and env
	res2, err := rt.Exec(map[string]any{
		"command":    "printf '%s|%s' \"$(pwd)\" \"$FOO\"",
		"session_id": "s1",
	})
	if err != nil {
		t.Fatalf("exec2 failed: %v", err)
	}
	stdout2, _ := res2["stdout"].(string)
	if !strings.HasSuffix(stdout2, "|bar42") {
		t.Fatalf("expected inherited env bar42, got %q", stdout2)
	}

	// Reset session requires non-empty session_id
	if _, err := rt.ResetSession(""); err == nil {
		t.Fatalf("expected error for empty session_id")
	}

	// Reset session
	resetRes, err := rt.ResetSession("s1")
	if err != nil {
		t.Fatalf("reset session failed: %v", err)
	}
	if existed, _ := resetRes["existed"].(bool); !existed {
		t.Fatalf("expected existed=true, got %+v", resetRes)
	}

	// Verify 32-session LRU eviction
	rt.mu.Lock()
	base := time.Now().Add(-time.Hour)
	for i := 0; i < 32; i++ {
		id := fmt.Sprintf("lru-%d", i)
		s := rt.getOrCreateSessionLocked(id)
		s.updatedAt = base.Add(time.Duration(i) * time.Second)
	}
	// Touch lru-0 so lru-1 becomes the oldest
	rt.getOrCreateSessionLocked("lru-0")
	rt.getOrCreateSessionLocked("lru-32")
	active := len(rt.sessions)
	_, has0 := rt.sessions["lru-0"]
	_, has1 := rt.sessions["lru-1"]
	_, has32 := rt.sessions["lru-32"]
	rt.mu.Unlock()
	if active != 32 || !has0 || has1 || !has32 {
		t.Fatalf("unexpected LRU state: active=%d has0=%v has1=%v has32=%v", active, has0, has1, has32)
	}
}

func TestShellExecTimeout(t *testing.T) {
	rt := NewShellRuntime()
	res, err := rt.Exec(map[string]any{
		"command":    "sleep 10",
		"timeout_ms": 1000,
	})
	if err != nil {
		t.Fatalf("exec failed: %v", err)
	}
	if timedOut, _ := res["timed_out"].(bool); !timedOut {
		t.Fatalf("expected timed_out=true, got %+v", res)
	}
	if ok, _ := res["ok"].(bool); ok {
		t.Fatalf("expected ok=false on timeout")
	}
}

func TestBackgroundJobLifecycle(t *testing.T) {
	rt := NewShellRuntime()
	defer rt.CleanupAll()

	started, err := rt.StartBackground(map[string]any{
		"command": "echo hello_bg; sleep 10",
	})
	if err != nil {
		t.Fatalf("start bg failed: %v", err)
	}
	jobID, _ := started["job_id"].(string)
	if !strings.HasPrefix(jobID, "bg_") {
		t.Fatalf("unexpected job_id: %q", jobID)
	}

	time.Sleep(150 * time.Millisecond)
	status, err := rt.GetBackgroundStatus(map[string]any{"job_id": jobID})
	if err != nil {
		t.Fatalf("status failed: %v", err)
	}
	if stdout, _ := status["stdout"].(string); !strings.Contains(stdout, "hello_bg") {
		t.Fatalf("expected hello_bg in stdout, got %q", stdout)
	}

	killRes, err := rt.KillBackground(map[string]any{"job_id": jobID, "signal": "SIGTERM"})
	if err != nil {
		t.Fatalf("kill failed: %v", err)
	}
	if wasRunning, _ := killRes["was_running"].(bool); !wasRunning {
		t.Fatalf("expected was_running=true")
	}
}

func TestAgentStreamEndToEnd(t *testing.T) {
	const token = "test-secret-token"
	resultsCh := make(chan agentResultBody, 4)
	infoCh := make(chan map[string]any, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+token {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		switch r.URL.Path {
		case "/agent/stream":
			if rawInfo := r.Header.Get("X-Node-Info"); rawInfo != "" {
				if decoded, err := base64.StdEncoding.DecodeString(rawInfo); err == nil {
					var m map[string]any
					if json.Unmarshal(decoded, &m) == nil {
						select {
						case infoCh <- m:
						default:
						}
					}
				}
			}
			w.Header().Set("Content-Type", "text/event-stream")
			flusher := w.(http.Flusher)
			fmt.Fprintf(w, "event: ready\ndata: {\"node_id\":\"phone\"}\n\n")
			flusher.Flush()

			fmt.Fprintf(w, "event: call\ndata: {\"req_id\":\"req_1\",\"tool\":\"shell_exec\",\"args\":{\"command\":\"echo ping_ok\"}}\n\n")
			flusher.Flush()

			fmt.Fprintf(w, "event: call\ndata: {\"req_id\":\"req_2\",\"tool\":\"js_eval\",\"args\":{\"code\":\"1+1\"}}\n\n")
			flusher.Flush()

			<-r.Context().Done()
		case "/agent/result":
			var body agentResultBody
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			resultsCh <- body
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"ok":true}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	rt := NewShellRuntime()
	client, err := NewAgentClient(AgentConfig{
		HubURL:      srv.URL,
		NodeToken:   token,
		NodeID:      "phone",
		ReadTimeout: 5 * time.Second,
	}, rt)
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	go func() {
		_ = client.Run(ctx)
	}()

	got := map[string]agentResultBody{}
	for len(got) < 2 {
		select {
		case r := <-resultsCh:
			got[r.ReqID] = r
		case <-ctx.Done():
			t.Fatalf("timed out waiting for results, got %d", len(got))
		}
	}

	r1 := got["req_1"]
	if !r1.OK || r1.McpResult == nil || r1.McpResult.IsError {
		t.Fatalf("unexpected req_1 result: %+v", r1)
	}
	if !strings.Contains(r1.McpResult.Content[0].Text, "ping_ok") {
		t.Fatalf("expected ping_ok in req_1 text, got %s", r1.McpResult.Content[0].Text)
	}

	r2 := got["req_2"]
	if !r2.OK || r2.McpResult == nil || !r2.McpResult.IsError {
		t.Fatalf("expected js_eval to return isError=true, got %+v", r2)
	}

	select {
	case info := <-infoCh:
		if _, ok := info["capabilities"]; !ok {
			t.Fatalf("expected capabilities in X-Node-Info, got %+v", info)
		}
	default:
		t.Fatalf("did not receive X-Node-Info header")
	}
}

func writeServerWsTextFrame(conn io.Writer, text string) error {
	payload := []byte(text)
	n := len(payload)
	header := make([]byte, 0, 10)
	header = append(header, 0x81)
	switch {
	case n <= 125:
		header = append(header, byte(n))
	case n <= 65535:
		header = append(header, 126, byte(n>>8), byte(n))
	default:
		return fmt.Errorf("payload too large: %d", n)
	}
	if _, err := conn.Write(header); err != nil {
		return err
	}
	_, err := conn.Write(payload)
	return err
}

func TestAgentWebSocketEndToEnd(t *testing.T) {
	const token = "test-ws-token"
	resultsCh := make(chan wsResultMessage, 4)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/agent/ws" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+token {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		wsKey := r.Header.Get("Sec-WebSocket-Key")
		if wsKey == "" {
			http.Error(w, "missing key", http.StatusBadRequest)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "hijack unsupported", http.StatusInternalServerError)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()

		accept := computeWebSocketAccept(wsKey)
		_, _ = fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n", accept)
		_ = rw.Flush()

		_ = writeServerWsTextFrame(conn, `{"type":"ready","node_id":"mi18"}`)
		_ = writeServerWsTextFrame(conn, `{"type":"call","req_id":"ws_1","tool":"shell_exec","args":{"command":"echo ws_ok"}}`)
		_ = writeServerWsTextFrame(conn, `{"type":"call","req_id":"ws_2","tool":"host_status","args":{}}`)

		ws := &wsConn{conn: conn, br: rw.Reader, readTimeout: 5 * time.Second}
		for {
			op, payload, err := ws.ReadMessage()
			if err != nil {
				return
			}
			if op != wsOpText {
				continue
			}
			if string(payload) == "ping" {
				_ = writeServerWsTextFrame(conn, "pong")
				continue
			}
			var res wsResultMessage
			if json.Unmarshal(payload, &res) == nil && res.Type == "result" {
				resultsCh <- res
			}
		}
	}))
	defer srv.Close()

	rt := NewShellRuntime()
	client, err := NewAgentClient(AgentConfig{
		HubURL:         srv.URL,
		NodeToken:      token,
		NodeID:         "mi18",
		Transport:      "ws",
		ReadTimeout:    5 * time.Second,
		WsPingInterval: 5 * time.Second,
	}, rt)
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	go func() {
		_ = client.Run(ctx)
	}()

	got := map[string]wsResultMessage{}
	for len(got) < 2 {
		select {
		case r := <-resultsCh:
			got[r.ReqID] = r
		case <-ctx.Done():
			t.Fatalf("timed out waiting for ws results, got %d", len(got))
		}
	}

	if got["ws_1"].McpResult == nil || got["ws_1"].McpResult.IsError {
		t.Fatalf("expected ws_1 success, got %+v", got["ws_1"])
	}
	if !strings.Contains(got["ws_1"].McpResult.Content[0].Text, "ws_ok") {
		t.Fatalf("expected ws_ok in output, got %s", got["ws_1"].McpResult.Content[0].Text)
	}
	if got["ws_2"].McpResult == nil || got["ws_2"].McpResult.IsError {
		t.Fatalf("expected ws_2 success, got %+v", got["ws_2"])
	}
}
