package verify

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// fakeNodeMarker, when set in the environment, turns this test binary into the
// stub `node` that RunTests executes.
//
// The stub used to be a `#!/bin/sh` script written to a file named `node`. Windows
// has no shebang handling and will not execute an extensionless file, so both cases
// below failed on the only machine that runs this server -- reported as `RunTests`
// returning the wrong results, which is a lie about the code under test. Re-executing
// the test binary is os/exec's own trick for this and needs no shell, no build step
// and no platform branch.
const fakeNodeMarker = "XEVE_TEST_FAKE_NODE"

func TestMain(m *testing.M) {
	if os.Getenv(fakeNodeMarker) == "1" {
		os.Exit(fakeNodeMain())
	}
	os.Exit(m.Run())
}

// fakeNodeMain is the body of the stub: exit 0 or 1 from the script name handed to
// it, exactly as the shell script did. RunTests invokes `<node> scripts/<name>`, so
// the script is the last argument.
func fakeNodeMain() int {
	script := ""
	if n := len(os.Args); n > 1 {
		script = os.Args[n-1]
	}
	switch script {
	case "scripts/pass.js":
		return 0
	case "scripts/fail.js":
		return 1
	default:
		fmt.Printf("unknown: %s\n", script)
		return 1
	}
}

// fakeNode returns a path RunTests can execute as `node`: this test binary, with
// the marker set so its child re-execution short-circuits into fakeNodeMain. The
// child inherits the environment, which is what carries the marker across.
func fakeNode(t *testing.T) string {
	t.Helper()
	t.Setenv(fakeNodeMarker, "1")
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("locating the test binary to use as a fake node: %v", err)
	}
	return exe
}

func TestRunTests(t *testing.T) {
	node := fakeNode(t)
	serverRoot := t.TempDir()
	if err := os.MkdirAll(filepath.Join(serverRoot, "scripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"pass.js", "fail.js"} {
		if err := os.WriteFile(filepath.Join(serverRoot, "scripts", name), []byte("// stub"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	results := RunTests(node, serverRoot, []string{"pass.js", "fail.js"})
	if len(results) != 2 {
		t.Fatalf("expected 2 results, got %d", len(results))
	}
	if !results[0].Passed || results[1].Passed {
		t.Errorf("expected pass then fail, got %+v", results)
	}
	if AllPassed(results) {
		t.Error("AllPassed should be false with a failure")
	}
	if got := SummaryLine(results); !strings.Contains(got, "1 passed, 1 failed") {
		t.Errorf("unexpected summary: %q", got)
	}
	if got := FormatTestResults(results); !strings.Contains(got, "PASS") || !strings.Contains(got, "FAIL") {
		t.Errorf("unexpected report:\n%s", got)
	}
}

func TestRunTestsAllPass(t *testing.T) {
	node := fakeNode(t)
	serverRoot := t.TempDir()
	results := RunTests(node, serverRoot, []string{"pass.js"})
	if !AllPassed(results) {
		t.Errorf("expected all pass, got %+v", results)
	}
}

// RunTests captures what a failing script printed, and FormatTestResults shows it.
// Nothing covered that before, and it is the half of the report that tells you why a
// verify script died.
func TestRunTestsCapturesOutput(t *testing.T) {
	node := fakeNode(t)
	results := RunTests(node, t.TempDir(), []string{"nosuch.js"})
	if len(results) != 1 || results[0].Passed {
		t.Fatalf("expected one failure, got %+v", results)
	}
	if !strings.Contains(results[0].Output, "unknown: scripts/nosuch.js") {
		t.Errorf("stdout was not captured: %q", results[0].Output)
	}
	if !strings.Contains(FormatTestResults(results), "unknown: scripts/nosuch.js") {
		t.Errorf("the report drops the failing script's output:\n%s", FormatTestResults(results))
	}
}

func TestSortedCopy(t *testing.T) {
	in := []string{"b", "a", "c"}
	out := SortedCopy(in)
	if out[0] != "a" || out[2] != "c" {
		t.Errorf("SortedCopy = %v", out)
	}
	if &in[0] == &out[0] {
		t.Error("SortedCopy must not mutate its input")
	}
}
