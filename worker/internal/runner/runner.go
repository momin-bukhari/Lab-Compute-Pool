// Package runner builds and executes the hardened `docker run` invocation
// for a claimed job (architecture DR-2).
// It exposes a pure flag builder (unit-tested) producing:
//
//	docker run --rm --network none --cpus <cpu> --memory <mem_mb>m
//	  --pids-limit 128 --read-only --tmpfs /tmp --cap-drop ALL
//	  --security-opt no-new-privileges --user 1000
//	  --name labpool-job-<job>-<attempt> <image> <command…>
//
// followed by os/exec of DOCKER_BIN. It streams stdout/stderr line-wise to
// the Reporter and enforces the job's timeout_s via context cancellation,
// killing the container (docker kill) and reporting timed_out=true, which is
// terminal (I-DR3 — no retry on timeout). It owns container naming and never
// contacts the API directly. M0 builds the flag set above; tmpfs /out and the
// read-only /work archive mount arrive with M2 (plan §3.6).
// See worker/README.md for the claim-to-complete flow.
package runner

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"labpool/worker/internal/api"
)

// Runner executes claimed jobs as hardened sibling containers. It is
// constructed once in main from DOCKER_BIN and holds no per-job state; each
// job runs in its own Process.
type Runner struct {
	dockerBin   string
	workspaceDir string
}

// New returns a Runner that shells out to dockerBin.
func New(dockerBin string) *Runner {
	workspaceDir := os.Getenv("WORKER_WORKSPACE_DIR")
	if workspaceDir == "" {
		workspaceDir = os.TempDir()
	}
	return &Runner{dockerBin: dockerBin, workspaceDir: workspaceDir}
}

// BuildArgs produces the complete hardened invocation for spec as the exact
// argument vector handed to exec: the docker binary followed by the flag set
// in the order pinned by runner_test.go. It is pure — no daemon, no I/O —
// so flag drift is caught without Docker installed.
func (r *Runner) BuildArgs(spec api.JobSpec) []string {
	args := []string{
		r.dockerBin,
		"run",
		"--rm",
		"--network", "none",
		"--cpus", strconv.FormatFloat(spec.CPU, 'f', -1, 64),
		"--memory", strconv.Itoa(spec.MemoryMB) + "m",
		"--pids-limit", "128",
		"--read-only",
		"--tmpfs", "/tmp",
		"--cap-drop", "ALL",
		"--security-opt", "no-new-privileges",
		"--user", "1000",
		"--name", containerName(spec),
	}
	if spec.InputArchive != nil {
		args = append(args,
			"--mount", "type=bind,src="+spec.ArchivePath+",dst=/workspace,readonly",
			"--workdir", "/workspace",
		)
	}
	args = append(args, spec.Image)
	return append(args, spec.Command...)
}

// containerName owns the labpool-job-<job>-<attempt> naming contract so the
// host's `docker ps` and the timeout's `docker kill` share one identity.
func containerName(spec api.JobSpec) string {
	return "labpool-job-" + spec.JobID + "-" + strconv.Itoa(spec.AttemptNo)
}

// Start launches the container and streams its output line-wise to emit, one
// api.LogLine per line carrying the wall-clock timestamp and the stream name
// ("stdout"/"stderr"). spec.TimeoutS arms a deadline: when it fires the
// container is killed and Wait reports timed_out=true (terminal, I-DR3).
// Cancelling ctx alone does not kill the container — a shutdown lets the
// in-flight job finish. emit may be nil, which discards output.
func (r *Runner) Start(ctx context.Context, spec api.JobSpec, emit func(api.LogLine)) (*Process, error) {
	if emit == nil {
		emit = func(api.LogLine) {}
	}
	workspace := ""
	if spec.InputArchive != nil {
		var err error
		workspace, err = extractArchive(spec.ArchivePath, r.workspaceDir)
		if err != nil {
			return nil, fmt.Errorf("runner: extract input archive: %w", err)
		}
		spec.ArchivePath = workspace
	}
	args := r.BuildArgs(spec)
	p := &Process{
		dockerBin:   r.dockerBin,
		name:        containerName(spec),
		out:         &lineWriter{stream: "stdout", emit: emit},
		errw:        &lineWriter{stream: "stderr", emit: emit},
		watcherDone: make(chan struct{}),
	}
	p.cmd = exec.Command(args[0], args[1:]...)
	p.cleanupDir = workspace
	p.cmd.Stdout = p.out
	p.cmd.Stderr = p.errw
	if err := p.cmd.Start(); err != nil {
		if workspace != "" {
			_ = removeWorkspace(workspace)
		}
		return nil, fmt.Errorf("runner: start %s: %w", p.name, err)
	}

	runCtx, cancel := context.WithCancel(ctx)
	if spec.TimeoutS > 0 {
		runCtx, cancel = context.WithTimeout(ctx, time.Duration(spec.TimeoutS)*time.Second)
	}
	p.cancel = cancel
	go func() {
		<-runCtx.Done()
		timedOut := errors.Is(runCtx.Err(), context.DeadlineExceeded)
		if timedOut {
			p.timedOut = true
		}
		// Unblock Wait before the kill so a wedged Docker daemon cannot
		// strand it; the kill itself is best effort — the container may
		// have exited on its own at the same instant.
		close(p.watcherDone)
		if timedOut {
			p.kill()
		}
	}()
	return p, nil
}

// Process is one running job container. Wait must be called exactly once; it
// also releases the timeout watcher.
type Process struct {
	cmd         *exec.Cmd
	dockerBin   string
	name        string
	out         *lineWriter
	errw        *lineWriter
	cancel      context.CancelFunc
	watcherDone chan struct{}
	timedOut    bool
	cleanupDir string
}

// Wait blocks until the container exits, flushes any final partial output
// lines, and returns the docker run exit code (0, the process's own code, or
// -1 when it died abnormally) together with whether the job hit its timeout.
func (p *Process) Wait() (int, bool) {
	err := p.cmd.Wait()
	p.out.flush()
	p.errw.flush()
	p.cancel()
	<-p.watcherDone
	if p.cleanupDir != "" {
		_ = removeWorkspace(p.cleanupDir)
	}
	return exitCode(err), p.timedOut
}

func extractArchive(archivePath, workspaceDir string) (string, error) {
	r, err := zip.OpenReader(archivePath)
	if err != nil {
		return "", err
	}
	defer r.Close()
	if len(r.File) > 500 {
		return "", fmt.Errorf("archive has too many files")
	}
	if err := os.MkdirAll(workspaceDir, 0700); err != nil {
		return "", err
	}
	dir, err := os.MkdirTemp(workspaceDir, "labpool-workspace-*")
	if err != nil {
		return "", err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = removeWorkspace(dir)
		}
	}()
	var expanded int64
	for _, f := range r.File {
		name := strings.ReplaceAll(f.Name, "\\", "/")
		clean := filepath.Clean(name)
		if name == "" || strings.HasPrefix(name, "/") || strings.Contains(name, "\\") ||
			(len(name) >= 2 && name[1] == ':') || clean == ".." ||
			strings.HasPrefix(clean, ".."+string(filepath.Separator)) || f.Mode()&os.ModeSymlink != 0 {
			return "", fmt.Errorf("unsafe archive path")
		}
		if f.UncompressedSize64 > 20<<20 {
			return "", fmt.Errorf("archive file too large")
		}
		expanded += int64(f.UncompressedSize64)
		if expanded > 50<<20 {
			return "", fmt.Errorf("archive expanded size too large")
		}
		dst := filepath.Join(dir, clean)
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(dst, 0700); err != nil {
				return "", err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0700); err != nil {
			return "", err
		}
		in, err := f.Open()
		if err != nil {
			return "", err
		}
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			_ = in.Close()
			return "", err
		}
		copied, copyErr := io.Copy(out, io.LimitReader(in, int64(f.UncompressedSize64)+1))
		inErr, outErr := in.Close(), out.Close()
		if copyErr != nil {
			return "", copyErr
		}
		if uint64(copied) != f.UncompressedSize64 {
			return "", fmt.Errorf("archive entry size mismatch")
		}
		if inErr != nil {
			return "", inErr
		}
		if outErr != nil {
			return "", outErr
		}
	}
	// Job containers run as UID 1000 and Docker accesses bind sources on the
	// host. Assign the private tree to that UID so it can read the workspace.
	if err := filepath.WalkDir(dir, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if err := os.Chown(path, 1000, 1000); err != nil {
			return err
		}
		mode := os.FileMode(0400)
		if entry.IsDir() {
			mode = 0500
		}
		return os.Chmod(path, mode)
	}); err != nil {
		return "", err
	}
	cleanup = false
	return dir, nil
}

func removeWorkspace(dir string) error {
	_ = filepath.WalkDir(dir, func(path string, entry os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() {
			return os.Chmod(path, 0700)
		}
		return os.Chmod(path, 0600)
	})
	return os.RemoveAll(dir)
}

// kill terminates the container by name. Errors are ignored: the container
// may already be gone, and a failed kill surfaces as the run's own exit code.
func (p *Process) kill() {
	_ = exec.Command(p.dockerBin, "kill", p.name).Run()
}

// exitCode maps exec's wait result onto the reported exit code: -1 for a
// wait failure or a process killed by a signal (ExitCode reports -1 there).
func exitCode(err error) int {
	if err == nil {
		return 0
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode()
	}
	return -1
}

// lineWriter splits a stream into lines and emits each as a LogLine. It is
// the cmd.Stdout/cmd.Stderr sink, so exec's copy goroutines call Write and
// Wait guarantees they finished before flush.
type lineWriter struct {
	stream string
	emit   func(api.LogLine)
	buf    []byte
}

func (w *lineWriter) Write(p []byte) (int, error) {
	n := len(p)
	for {
		i := bytes.IndexByte(p, '\n')
		if i < 0 {
			w.buf = append(w.buf, p...)
			return n, nil
		}
		w.emitLine(append(w.buf, p[:i]...))
		w.buf = w.buf[:0]
		p = p[i+1:]
	}
}

// flush emits a trailing line that ended without a newline (the container's
// last write before exit).
func (w *lineWriter) flush() {
	if len(w.buf) > 0 {
		w.emitLine(w.buf)
		w.buf = w.buf[:0]
	}
}

func (w *lineWriter) emitLine(line []byte) {
	w.emit(api.LogLine{TS: time.Now(), Stream: w.stream, Text: string(line)})
}
