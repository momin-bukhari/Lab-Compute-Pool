// Package runner unit tests cover the pure flag builder in isolation.
// They assert the exact hardened docker-run flag set, its ordering and the
// values derived from a job spec (cpus, memory_mb, timeout_s, and the
// labpool-job-<job>-<attempt> container name), so flag drift is caught in CI
// without a Docker daemon.
// Run with: go test ./internal/runner/...
// See worker/README.md.
package runner

import (
	"archive/zip"
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"labpool/worker/internal/api"
)

func TestBuildArgsPinsHardenedFlagSet(t *testing.T) {
	tests := []struct {
		name string
		spec api.JobSpec
		want string
	}{
		{
			name: "integer cpu",
			spec: api.JobSpec{
				JobID:     "abc123",
				AttemptNo: 2,
				Image:     "alpine:3",
				Command:   []string{"sh", "-c", "echo hi"},
				CPU:       1,
				MemoryMB:  512,
				TimeoutS:  300,
			},
			want: "docker run --rm --network none --cpus 1 --memory 512m " +
				"--pids-limit 128 --read-only --tmpfs /tmp --cap-drop ALL " +
				"--security-opt no-new-privileges --user 1000 " +
				"--name labpool-job-abc123-2 alpine:3 sh -c echo hi",
		},
		{
			name: "fractional cpu",
			spec: api.JobSpec{
				JobID:     "j",
				AttemptNo: 1,
				Image:     "alpine:3",
				CPU:       0.5,
				MemoryMB:  256,
				TimeoutS:  60,
			},
			want: "docker run --rm --network none --cpus 0.5 --memory 256m " +
				"--pids-limit 128 --read-only --tmpfs /tmp --cap-drop ALL " +
				"--security-opt no-new-privileges --user 1000 " +
				"--name labpool-job-j-1 alpine:3",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := strings.Join(New("docker").BuildArgs(tt.spec), " ")
			if got != tt.want {
				t.Errorf("BuildArgs:\n got: %s\nwant: %s", got, tt.want)
			}
		})
	}
}

func TestArchiveArgsKeepNetworkDisabledAndMountWorkspaceReadOnly(t *testing.T) {
	spec := api.JobSpec{
		JobID: "abc", AttemptNo: 2, Image: "python:3", Command: []string{"python", "main.py"},
		CPU: 1, MemoryMB: 512, TimeoutS: 60, InputArchive: &api.InputArchive{}, ArchivePath: "/tmp/workspace",
	}
	args := New("docker").BuildArgs(spec)
	joined := strings.Join(args, " ")
	for _, want := range []string{"--network none", "type=bind,src=/tmp/workspace,dst=/workspace,readonly", "--workdir /workspace", "--read-only"} {
		if !strings.Contains(joined, want) {
			t.Errorf("archive args %q missing %q", joined, want)
		}
	}
}

func makeZip(t *testing.T, files map[string]string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "input.zip")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	z := zip.NewWriter(f)
	for name, body := range files {
		entry, err := z.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := z.Close(); err != nil {
		t.Fatal(err)
	}
	if err := f.Close(); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestArchiveJobRunsInPrivateWorkspaceAndCleansUp(t *testing.T) {
	root := t.TempDir()
	t.Setenv("WORKER_WORKSPACE_DIR", root)
	archive := makeZip(t, map[string]string{
		"src/main.sh":      "cat data/message.txt",
		"data/message.txt": "hello\n",
	})
	docker := writeFakeDocker(t, `#!/bin/sh
set -eu
while [ "$1" != "--mount" ]; do shift; done
dir=${2#type=bind,src=}
cd "${dir%,dst=/workspace,readonly}"
shift 5
exec "$@"
`)
	spec := api.JobSpec{
		JobID: "zip", AttemptNo: 1, Image: "alpine:3",
		Command: []string{"sh", "src/main.sh"},
		CPU:     1, MemoryMB: 64, TimeoutS: 10,
		InputArchive: &api.InputArchive{}, ArchivePath: archive,
	}
	var output string
	proc, err := New(docker).Start(context.Background(), spec, func(line api.LogLine) {
		if line.Stream == "stdout" {
			output += line.Text
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if code, timedOut := proc.Wait(); code != 0 || timedOut || output != "hello" {
		t.Fatalf("exit=%d timeout=%v output=%q", code, timedOut, output)
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("workspace cleanup: entries=%v err=%v", entries, err)
	}
}

func TestExtractArchiveRejectsUnsafePaths(t *testing.T) {
	root := t.TempDir()
	for _, name := range []string{"../escape", "dir/../file", "dir\\file", "/file", "C:/file"} {
		if _, err := extractArchive(makeZip(t, map[string]string{name: "contents"}), root); err == nil {
			t.Errorf("expected rejection for %q", name)
		}
	}
	if entries, err := os.ReadDir(root); err != nil || len(entries) != 0 {
		t.Fatalf("workspace cleanup: entries=%v err=%v", entries, err)
	}
}

func TestStartStreamsLinesAndExitCode(t *testing.T) {
	docker := writeFakeDocker(t, `#!/bin/sh
echo "out line"
echo "err line" >&2
exit 3
`)
	spec := api.JobSpec{
		JobID: "j", AttemptNo: 1, Image: "alpine:3",
		Command: []string{"sh", "-c", "exit 3"},
		CPU:     1, MemoryMB: 64, TimeoutS: 60,
	}
	var mu sync.Mutex
	var lines []api.LogLine
	proc, err := New(docker).Start(context.Background(), spec, func(l api.LogLine) {
		mu.Lock()
		defer mu.Unlock()
		lines = append(lines, l)
	})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	code, timedOut := proc.Wait()
	if code != 3 {
		t.Errorf("exit code = %d, want 3", code)
	}
	if timedOut {
		t.Error("timedOut = true, want false")
	}
	mu.Lock()
	defer mu.Unlock()
	if len(lines) != 2 {
		t.Fatalf("got %d lines, want 2: %+v", len(lines), lines)
	}
	seen := map[string]string{}
	for _, l := range lines {
		if l.TS.IsZero() {
			t.Errorf("line %+v has a zero timestamp", l)
		}
		seen[l.Stream] = l.Text
	}
	if seen["stdout"] != "out line" {
		t.Errorf("stdout line = %q, want %q", seen["stdout"], "out line")
	}
	if seen["stderr"] != "err line" {
		t.Errorf("stderr line = %q, want %q", seen["stderr"], "err line")
	}
}

func TestStartTimeoutKillsContainer(t *testing.T) {
	pidfile := filepath.Join(t.TempDir(), "pid")
	// Fake docker: the run invocation parks on sleep 30 (recording its PID);
	// the kill invocation terminates that PID, as the real CLI would.
	docker := writeFakeDocker(t, `#!/bin/sh
if [ "$1" = "kill" ]; then
	kill "$(cat "$PIDFILE")" 2>/dev/null
	exit 0
fi
echo "$$" > "$PIDFILE"
exec sleep 30
`)
	t.Setenv("PIDFILE", pidfile)
	spec := api.JobSpec{
		JobID: "j", AttemptNo: 1, Image: "alpine:3",
		Command: []string{"sleep", "30"},
		CPU:     1, MemoryMB: 64, TimeoutS: 1,
	}
	proc, err := New(docker).Start(context.Background(), spec, func(api.LogLine) {})
	if err != nil {
		t.Fatalf("Start: %v", err)
	}
	start := time.Now()
	code, timedOut := proc.Wait()
	elapsed := time.Since(start)
	if !timedOut {
		t.Error("timedOut = false, want true")
	}
	if code == 0 {
		t.Errorf("exit code = 0, want non-zero after timeout kill")
	}
	if elapsed > 5*time.Second {
		t.Errorf("Wait took %s; the timeout kill did not terminate the container promptly", elapsed)
	}
}

// writeFakeDocker installs script as the runner's DOCKER_BIN for one test.
func writeFakeDocker(t *testing.T, script string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "docker")
	if err := os.WriteFile(path, []byte(script), 0o755); err != nil {
		t.Fatalf("write fake docker: %v", err)
	}
	return path
}
