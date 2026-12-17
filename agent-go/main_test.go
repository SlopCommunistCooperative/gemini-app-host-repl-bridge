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

func TestBackgroundInputPipeAndCloseStdin(t *testing.T) {
	rt := NewShellRuntime()
	defer rt.CleanupAll()

	started, err := rt.StartBackground(map[string]any{
		"command": `while IFS= read -r line; do echo "got:$line"; done`,
	})
	if err != nil {
		t.Fatalf("start bg failed: %v", err)
	}
	if ptyVal, ok := started["pty"].(bool); !ok || ptyVal {
		t.Fatalf("expected pty=false in start result, got %+v", started)
	}
	jobID, _ := started["job_id"].(string)

	// Send input with default append_newline=true (LF in pipe mode)
	inRes, err := rt.SendBackgroundInput(map[string]any{
		"job_id":  jobID,
		"input":   "hello_pipe",
		"wait_ms": 1500,
	})
	if err != nil {
		t.Fatalf("shell_bg_input failed: %v", err)
	}
	if ptyVal, ok := inRes["pty"].(bool); !ok || ptyVal {
		t.Fatalf("expected pty=false in input result, got %+v", inRes)
	}
	if wb, _ := inRes["written_bytes"].(int); wb != len("hello_pipe\n") {
		t.Fatalf("expected written_bytes=%d, got %v", len("hello_pipe\n"), inRes["written_bytes"])
	}
	if out, _ := inRes["stdout"].(string); !strings.Contains(out, "got:hello_pipe") {
		t.Fatalf("expected got:hello_pipe in stdout delta, got %q", out)
	}
	if running, _ := inRes["running"].(bool); !running {
		t.Fatalf("expected job still running before close_stdin, got %+v", inRes)
	}

	// Verify status includes pty=false in both single and list views
	st, err := rt.GetBackgroundStatus(map[string]any{"job_id": jobID})
	if err != nil {
		t.Fatalf("status failed: %v", err)
	}
	if ptyVal, ok := st["pty"].(bool); !ok || ptyVal {
		t.Fatalf("expected pty=false in status, got %+v", st)
	}
	listSt, err := rt.GetBackgroundStatus(map[string]any{})
	if err != nil {
		t.Fatalf("list status failed: %v", err)
	}
	jobs, _ := listSt["jobs"].([]map[string]any)
	if len(jobs) == 0 {
		t.Fatalf("expected at least 1 job in list status")
	}
	if _, hasPTY := jobs[0]["pty"].(bool); !hasPTY {
		t.Fatalf("expected pty field in list status item, got %+v", jobs[0])
	}

	// Close stdin without input -> loop exits cleanly
	closeRes, err := rt.SendBackgroundInput(map[string]any{
		"job_id":      jobID,
		"close_stdin": true,
		"wait_ms":     2000,
	})
	if err != nil {
		t.Fatalf("close_stdin failed: %v", err)
	}
	if running, _ := closeRes["running"].(bool); running {
		t.Fatalf("expected job to exit after close_stdin, got %+v", closeRes)
	}
	if codePtr, _ := closeRes["exit_code"].(*int); codePtr == nil || *codePtr != 0 {
		t.Fatalf("expected exit_code=0 after close_stdin, got %+v", closeRes["exit_code"])
	}

	// Sending input to finished job must return an error
	if _, err := rt.SendBackgroundInput(map[string]any{
		"job_id": jobID,
		"input":  "too_late",
	}); err == nil {
		t.Fatalf("expected error sending input to exited job")
	}
}

func TestBackgroundPTYStartInputAndSize(t *testing.T) {
	rt := NewShellRuntime()
	defer rt.CleanupAll()

	started, err := rt.StartBackground(map[string]any{
		"command": `if [ -t 0 ]; then echo "IS_TTY"; else echo "NO_TTY"; fi; stty size; read -r line; echo "pty_got:$line"`,
		"pty":     true,
		"cols":    100,
		"rows":    30,
	})
	if err != nil {
		t.Fatalf("start pty bg failed: %v", err)
	}
	if ptyVal, ok := started["pty"].(bool); !ok || !ptyVal {
		t.Fatalf("expected pty=true in start result, got %+v", started)
	}
	jobID, _ := started["job_id"].(string)

	// Wait briefly for initial TTY + stty output
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		st, err := rt.GetBackgroundStatus(map[string]any{"job_id": jobID})
		if err != nil {
			t.Fatalf("status failed: %v", err)
		}
		if out, _ := st["stdout"].(string); strings.Contains(out, "IS_TTY") && strings.Contains(out, "30 100") {
			break
		}
		time.Sleep(30 * time.Millisecond)
	}

	st, err := rt.GetBackgroundStatus(map[string]any{"job_id": jobID})
	if err != nil {
		t.Fatalf("status failed: %v", err)
	}
	if ptyVal, ok := st["pty"].(bool); !ok || !ptyVal {
		t.Fatalf("expected pty=true in status, got %+v", st)
	}
	if out, _ := st["stdout"].(string); !strings.Contains(out, "IS_TTY") || !strings.Contains(out, "30 100") {
		t.Fatalf("expected IS_TTY and '30 100' in PTY stdout, got %q", out)
	}

	// Send input (default append_newline=true sends \r in PTY mode)
	inRes, err := rt.SendBackgroundInput(map[string]any{
		"job_id":  jobID,
		"input":   "secret_42",
		"wait_ms": 2000,
	})
	if err != nil {
		t.Fatalf("pty shell_bg_input failed: %v", err)
	}
	if ptyVal, ok := inRes["pty"].(bool); !ok || !ptyVal {
		t.Fatalf("expected pty=true in input result, got %+v", inRes)
	}
	if wb, _ := inRes["written_bytes"].(int); wb != len("secret_42\r") {
		t.Fatalf("expected written_bytes=%d, got %v", len("secret_42\r"), inRes["written_bytes"])
	}
	if out, _ := inRes["stdout"].(string); !strings.Contains(out, "pty_got:secret_42") {
		t.Fatalf("expected pty_got:secret_42 in stdout delta, got %q", out)
	}
	if running, _ := inRes["running"].(bool); running {
		t.Fatalf("expected PTY job to finish after read, got %+v", inRes)
	}
}

func TestBackgroundPTYKillCleanup(t *testing.T) {
	rt := NewShellRuntime()
	defer rt.CleanupAll()

	started, err := rt.StartBackground(map[string]any{
		"command": "sleep 30",
		"pty":     true,
	})
	if err != nil {
		t.Fatalf("start pty bg failed: %v", err)
	}
	jobID, _ := started["job_id"].(string)

	rt.mu.Lock()
	job := rt.bgJobs[jobID]
	rt.mu.Unlock()

	killRes, err := rt.KillBackground(map[string]any{
		"job_id": jobID,
		"signal": "SIGTERM",
	})
	if err != nil {
		t.Fatalf("kill pty bg failed: %v", err)
	}
	if wasRunning, _ := killRes["was_running"].(bool); !wasRunning {
		t.Fatalf("expected was_running=true")
	}

	select {
	case <-job.doneCh:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for killed PTY job to exit")
	}

	job.mu.Lock()
	running := job.running
	ptyClosed := job.ptyClosed
	job.mu.Unlock()
	if running {
		t.Fatalf("expected running=false after kill")
	}
	if !ptyClosed {
		t.Fatalf("expected ptyMaster to be closed after kill")
	}
}

func TestDispatchShellBgInput(t *testing.T) {
	rt := NewShellRuntime()
	defer rt.CleanupAll()

	client, err := NewAgentClient(AgentConfig{
		HubURL:    "http://127.0.0.1:1",
		NodeToken: "tok",
	}, rt)
	if err != nil {
		t.Fatal(err)
	}

	// Missing job_id returns isError=true
	errRes := client.dispatchTool("shell_bg_input", map[string]any{"input": "hi"})
	if !errRes.IsError {
		t.Fatalf("expected isError=true for missing job_id, got %+v", errRes)
	}

	// Missing input without close_stdin returns isError=true
	errRes2 := client.dispatchTool("shell_bg_input", map[string]any{"job_id": "bg_nope"})
	if !errRes2.IsError {
		t.Fatalf("expected isError=true for missing input, got %+v", errRes2)
	}
}
