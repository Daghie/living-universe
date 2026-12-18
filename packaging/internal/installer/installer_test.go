package installer

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/AosakiReiya/evejs-living-universe/internal/manifest"
)

// fakeDataRoot implements the overlay content provider used by Install/Repair.
type fakeDataRoot struct {
	overlayRoot       string
	dockerOverlayRoot string
}

func (f *fakeDataRoot) ContentFor(m manifest.File) (string, error) {
	if m.Source == "docker-overlay" {
		return filepath.Join(f.dockerOverlayRoot, filepath.FromSlash(m.Path)), nil
	}
	return filepath.Join(f.overlayRoot, filepath.FromSlash(m.Path)), nil
}

func (f *fakeDataRoot) OverlayFile(rel string) (string, error) {
	return filepath.Join(f.overlayRoot, filepath.FromSlash(rel)), nil
}

func (f *fakeDataRoot) DockerOverlayFile(rel string) (string, error) {
	return filepath.Join(f.dockerOverlayRoot, filepath.FromSlash(rel)), nil
}

func hashBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return strings.ToUpper(hex.EncodeToString(sum[:]))
}

func buildEveJSBaseline(t *testing.T, root string) {
	t.Helper()
	write := func(rel, content string) {
		t.Helper()
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("server/package.json", `{"name":"eve.js"}`)
	write("server/index.js", "baseline index")
	write("server/src/a.js", "baseline a")
	write("docker/entrypoint.sh", "baseline sh")
	write("externalservices/market-server/placeholder", "x")
	write("server/src/gameStore/data/liveEventDefinitions/data.json", `{"events":[]}`)
}

func testManifestAndOverlay(t *testing.T) (*manifest.Manifest, *fakeDataRoot) {
	t.Helper()
	tmp := t.TempDir()
	overlay := filepath.Join(tmp, "files")
	dockerOverlay := filepath.Join(tmp, "docker-overlay")
	for _, d := range []string{overlay, dockerOverlay} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	write := func(root, rel, content string) {
		t.Helper()
		p := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(overlay, "config/xeve.json", "seeded defaults")
	write(overlay, "server/index.js", "patched index")
	write(overlay, "server/src/a.js", "patched a")
	write(overlay, "server/scripts/new.js", "added script")
	write(dockerOverlay, "docker/entrypoint.sh", "docker sh")
	write(overlay, "server/src/gameStore/data/liveEventDefinitions/data.json", `{"events":[]}`)

	m := &manifest.Manifest{
		SchemaVersion: 2,
		Release: manifest.Release{
			Version:    "0.3.0",
			EveJS:      "0.12.3.1",
			ArchiveSHA: strings.Repeat("A", 64),
		},
		Files: []manifest.File{
			{
				Path:      "server/index.js",
				Operation: "overlay",
				Kind:      "modified",
				Source:    "patch",
				Baseline:  manifest.FileState{SHA256: hashBytes([]byte("baseline index")), Size: int64(len("baseline index"))},
				Installed: manifest.FileState{SHA256: hashBytes([]byte("patched index")), Size: int64(len("patched index"))},
			},
			{
				Path:      "server/src/a.js",
				Operation: "overlay",
				Kind:      "modified",
				Source:    "patch",
				Baseline:  manifest.FileState{SHA256: hashBytes([]byte("baseline a")), Size: int64(len("baseline a"))},
				Installed: manifest.FileState{SHA256: hashBytes([]byte("patched a")), Size: int64(len("patched a"))},
			},
			{
				Path:      "server/scripts/new.js",
				Operation: "overlay",
				Kind:      "added",
				Source:    "patch",
				Installed: manifest.FileState{SHA256: hashBytes([]byte("added script")), Size: int64(len("added script"))},
			},
			{
				// The settings file: seeded once, then the operator's.
				Path:      "config/xeve.json",
				Operation: "overlay",
				Kind:      manifest.KindSeeded,
				Source:    "patch",
				Installed: manifest.FileState{SHA256: hashBytes([]byte("seeded defaults")), Size: int64(len("seeded defaults"))},
			},
			{
				Path:      "docker/entrypoint.sh",
				Operation: "overlay",
				Kind:      "modified",
				Source:    "docker-overlay",
				Baseline:  manifest.FileState{SHA256: hashBytes([]byte("baseline sh")), Size: int64(len("baseline sh"))},
				Installed: manifest.FileState{SHA256: hashBytes([]byte("docker sh")), Size: int64(len("docker sh"))},
			},
		},
	}
	return m, &fakeDataRoot{overlayRoot: overlay, dockerOverlayRoot: dockerOverlay}
}

func TestFullLifecycle(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	m, root := testManifestAndOverlay(t)
	manifestPath := saveManifest(t, m)

	if err := Install(base, m, manifestPath, root, nil); err != nil {
		t.Fatalf("install: %v", err)
	}
	assertContent(t, base, "server/index.js", "patched index")
	assertContent(t, base, "server/src/a.js", "patched a")
	assertContent(t, base, "server/scripts/new.js", "added script")
	assertContent(t, base, "docker/entrypoint.sh", "docker sh")
	assertAbsent(t, filepath.Join(base, filepath.FromSlash(testStampPath)))

	// A second install must be refused.
	if err := Install(base, m, manifestPath, root, nil); err == nil {
		t.Fatal("expected second install to be refused")
	}

	// Tamper and verify detection.
	if err := os.WriteFile(filepath.Join(base, "server", "index.js"), []byte("tampered"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Repair restores the installed state.
	if err := Repair(base, m, manifestPath, root, nil); err != nil {
		t.Fatalf("repair: %v", err)
	}
	assertContent(t, base, "server/index.js", "patched index")

	// Uninstall restores the baseline.
	if err := Uninstall(base, m, manifestPath, nil); err != nil {
		t.Fatalf("uninstall: %v", err)
	}
	assertContent(t, base, "server/index.js", "baseline index")
	assertContent(t, base, "server/src/a.js", "baseline a")
	assertContent(t, base, "docker/entrypoint.sh", "baseline sh")
	if _, err := os.Stat(filepath.Join(base, "server", "scripts", "new.js")); !os.IsNotExist(err) {
		t.Error("added file was not removed")
	}
	if _, err := os.Stat(StatePath(base)); !os.IsNotExist(err) {
		t.Error("install state was not removed")
	}

	// Tree must now verify as a clean baseline.
	st, err := GetStatus(base, m)
	if err != nil {
		t.Fatal(err)
	}
	if !st.Baseline {
		t.Error("tree should verify as a clean baseline after uninstall")
	}
}

const testStampPath = "config/lu-version.json"

const testStampJSON = `{
  "format": 1,
  "luRelease": "0.3.0",
  "bundle": 23,
  "commit": "850d9205",
  "evejsVersion": "0.12.3.1",
  "worldDataLevel": 0
}
`

func testStampedOverlay(t *testing.T) (*manifest.Manifest, *fakeDataRoot) {
	t.Helper()
	m, root := testManifestAndOverlay(t)
	stampPath := filepath.Join(root.overlayRoot, filepath.FromSlash(testStampPath))
	if err := os.WriteFile(stampPath, []byte(testStampJSON), 0o644); err != nil {
		t.Fatal(err)
	}
	m.Files = append(m.Files, manifest.File{
		Path:      testStampPath,
		Operation: "overlay",
		Kind:      manifest.KindAdded,
		Source:    "patch",
		Installed: manifest.FileState{SHA256: hashBytes([]byte(testStampJSON)), Size: int64(len(testStampJSON))},
	})
	return m, root
}

func TestInstallReleaseStamp(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	m, root := testStampedOverlay(t)
	manifestPath := saveManifest(t, m)

	if err := Install(base, m, manifestPath, root, nil); err != nil {
		t.Fatalf("install: %v", err)
	}
	assertContent(t, base, testStampPath, testStampJSON)

	if err := Uninstall(base, m, manifestPath, nil); err != nil {
		t.Fatalf("uninstall: %v", err)
	}
	assertAbsent(t, filepath.Join(base, filepath.FromSlash(testStampPath)))
}

func TestInstallPreservesExistingReleaseStamp(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	m, root := testStampedOverlay(t)

	stampPath := filepath.Join(base, filepath.FromSlash(testStampPath))
	if err := os.MkdirAll(filepath.Dir(stampPath), 0o755); err != nil {
		t.Fatal(err)
	}
	existing := strings.Replace(testStampJSON, "850d9205", "f0e1d2c3", 1)
	if err := os.WriteFile(stampPath, []byte(existing), 0o644); err != nil {
		t.Fatal(err)
	}

	err := Install(base, m, saveManifest(t, m), root, nil)
	if err == nil || !strings.Contains(err.Error(), "expects to add a path that already exists: "+testStampPath) {
		t.Fatalf("expected refusal for an existing stamp, got %v", err)
	}
	assertContent(t, base, testStampPath, existing)
	assertContent(t, base, "server/index.js", "baseline index")
	assertAbsent(t, StatePath(base))
}

func TestInstallRollsBackReleaseStamp(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	m, root := testStampedOverlay(t)

	// Fail the final hash check after both overlays have been copied.
	dockerEntry := filepath.Join(root.dockerOverlayRoot, "docker", "entrypoint.sh")
	if err := os.WriteFile(dockerEntry, []byte("invalid Docker overlay"), 0o644); err != nil {
		t.Fatal(err)
	}
	logf := func(format string, args ...any) {
		if format == "Applying Docker deployment overlay" {
			assertContent(t, base, testStampPath, testStampJSON)
		}
	}
	err := Install(base, m, saveManifest(t, m), root, logf)
	if err == nil || !strings.Contains(err.Error(), "installed file verification failed for docker/entrypoint.sh") {
		t.Fatalf("expected failed Docker overlay verification, got %v", err)
	}
	assertAbsent(t, filepath.Join(base, filepath.FromSlash(testStampPath)))
	assertAbsent(t, StatePath(base))
	assertContent(t, base, "server/index.js", "baseline index")
	assertContent(t, base, "docker/entrypoint.sh", "baseline sh")
}

func assertAbsent(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Errorf("expected %s to be absent, got %v", path, err)
	}
}

func saveManifest(t *testing.T, m *manifest.Manifest) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "manifest.json")
	if err := m.Save(path); err != nil {
		t.Fatal(err)
	}
	return path
}

func assertContent(t *testing.T, root, rel, want string) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != want {
		t.Errorf("%s = %q, want %q", rel, string(raw), want)
	}
}

func TestRejectsNonEveJS(t *testing.T) {
	dir := t.TempDir()
	m, root := testManifestAndOverlay(t)
	err := Install(dir, m, saveManifest(t, m), root, nil)
	if err == nil || !strings.Contains(err.Error(), "EveJS") {
		t.Fatalf("expected EveJS sentinel error, got %v", err)
	}
}

func TestRejectsReparsePoint(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	link := filepath.Join(base, "server-link")
	if err := os.Symlink(filepath.Join(base, "server"), link); err != nil {
		t.Skip("symlinks not supported")
	}
	m, root := testManifestAndOverlay(t)
	// CanonicalRoot must reject a target root that is itself a symlink.
	if _, err := GetStatus(link, m); err == nil {
		t.Error("expected symlink target root to be rejected")
	}
	_ = root
}

// The whole point of the seeded kind: an operator edits their settings file and
// every installer command keeps working, with their edits intact.
func TestEditedSeededFileSurvivesEveryCommand(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	m, root := testManifestAndOverlay(t)
	manifestPath := saveManifest(t, m)
	if err := Install(base, m, manifestPath, root, nil); err != nil {
		t.Fatalf("install: %v", err)
	}
	assertContent(t, base, "config/xeve.json", "seeded defaults")

	// The operator changes a setting.
	settings := filepath.Join(base, "config", "xeve.json")
	if err := os.WriteFile(settings, []byte("operator settings"), 0o644); err != nil {
		t.Fatal(err)
	}

	// Status still reads the tree as installed.
	if _, err := GetStatus(base, m); err != nil {
		t.Fatalf("status: %v", err)
	}

	// Repair leaves it completely alone.
	if err := Repair(base, m, manifestPath, root, nil); err != nil {
		t.Fatalf("repair: %v", err)
	}
	assertContent(t, base, "config/xeve.json", "operator settings")

	// Uninstall runs rather than refusing, and leaves the edited file behind.
	if err := Uninstall(base, m, manifestPath, nil); err != nil {
		t.Fatalf("uninstall: %v", err)
	}
	assertContent(t, base, "config/xeve.json", "operator settings")

	// A leftover settings file must not stop the tree reading as a clean baseline.
	st, err := GetStatus(base, m)
	if err != nil {
		t.Fatal(err)
	}
	if !st.Baseline {
		t.Error("an operator's leftover settings file should not spoil the baseline")
	}

	// And a reinstall over it must be accepted, keeping their settings.
	if err := Install(base, m, manifestPath, root, nil); err != nil {
		t.Fatalf("reinstall over an existing settings file: %v", err)
	}
	assertContent(t, base, "config/xeve.json", "operator settings")
}

// An untouched seed is still cleaned up, so an uninstall of an install nobody
// customised leaves nothing behind.
func TestUntouchedSeededFileIsRemovedOnUninstall(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	m, root := testManifestAndOverlay(t)
	manifestPath := saveManifest(t, m)
	if err := Install(base, m, manifestPath, root, nil); err != nil {
		t.Fatal(err)
	}
	if err := Uninstall(base, m, manifestPath, nil); err != nil {
		t.Fatalf("uninstall: %v", err)
	}
	if _, err := os.Stat(filepath.Join(base, "config", "xeve.json")); !os.IsNotExist(err) {
		t.Error("an unedited seeded file should have been removed")
	}
}

// Repair puts a missing settings file back, because an install with no settings
// file at all is a server that will not start the same way twice.
func TestRepairReseedsAMissingSeededFile(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	m, root := testManifestAndOverlay(t)
	manifestPath := saveManifest(t, m)
	if err := Install(base, m, manifestPath, root, nil); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(base, "config", "xeve.json")); err != nil {
		t.Fatal(err)
	}
	var log strings.Builder
	logf := func(format string, args ...any) { log.WriteString(fmt.Sprintf(format, args...) + "\n") }
	if err := Repair(base, m, manifestPath, root, logf); err != nil {
		t.Fatalf("repair: %v", err)
	}
	assertContent(t, base, "config/xeve.json", "seeded defaults")
	if !strings.Contains(log.String(), "because it was missing") {
		t.Errorf("repair did not report re-seeding:\n%s", log.String())
	}
}

// An operator who edits a patch-owned file — settings being the obvious reason —
// used to get a refusal naming one file and offering no way forward. The refusal
// has to name every such file and point at the command that unblocks them.
func TestUninstallRefusalNamesEveryModifiedFileAndTheWayOut(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	m, root := testManifestAndOverlay(t)
	manifestPath := saveManifest(t, m)
	if err := Install(base, m, manifestPath, root, nil); err != nil {
		t.Fatal(err)
	}

	for _, rel := range []string{"server/index.js", "server/scripts/new.js"} {
		if err := os.WriteFile(filepath.Join(base, filepath.FromSlash(rel)), []byte("operator edit"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	err := Uninstall(base, m, manifestPath, nil)
	if err == nil {
		t.Fatal("expected uninstall to be refused")
	}
	msg := err.Error()
	for _, want := range []string{
		"server/index.js",
		"server/scripts/new.js",
		"xeve-patch repair",
		"evejs.config.x-eve.local.json",
		"2 files",
	} {
		if !strings.Contains(msg, want) {
			t.Errorf("refusal does not mention %q:\n%s", want, msg)
		}
	}
}

// Repair is allowed to overwrite patch-owned files; it is not allowed to do it
// silently, because that is an operator's edits going away with no record.
func TestRepairReportsWhatItOverwrote(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	m, root := testManifestAndOverlay(t)
	manifestPath := saveManifest(t, m)
	if err := Install(base, m, manifestPath, root, nil); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(base, "server", "index.js"), []byte("operator edit"), 0o644); err != nil {
		t.Fatal(err)
	}

	var log strings.Builder
	logf := func(format string, args ...any) {
		log.WriteString(fmt.Sprintf(format, args...) + "\n")
	}
	if err := Repair(base, m, manifestPath, root, logf); err != nil {
		t.Fatalf("repair: %v", err)
	}
	out := log.String()
	if !strings.Contains(out, "server/index.js") {
		t.Errorf("repair did not report the file it replaced:\n%s", out)
	}
	if !strings.Contains(out, "1 file") {
		t.Errorf("repair did not count the files it replaced:\n%s", out)
	}
	// The files that already matched must not be listed as replaced.
	if strings.Contains(out, "server/src/a.js") {
		t.Errorf("repair reported an untouched file as replaced:\n%s", out)
	}
	assertContent(t, base, "server/index.js", "patched index")
}

// A repair with nothing wrong stays quiet, so the report means something.
func TestRepairSaysNothingWhenNothingChanged(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	m, root := testManifestAndOverlay(t)
	manifestPath := saveManifest(t, m)
	if err := Install(base, m, manifestPath, root, nil); err != nil {
		t.Fatal(err)
	}
	var log strings.Builder
	logf := func(format string, args ...any) {
		log.WriteString(fmt.Sprintf(format, args...) + "\n")
	}
	if err := Repair(base, m, manifestPath, root, logf); err != nil {
		t.Fatalf("repair: %v", err)
	}
	if strings.Contains(log.String(), "any edits to them are gone") {
		t.Errorf("clean repair should not report replacements:\n%s", log.String())
	}
}

func TestBackupRetainedAfterUninstall(t *testing.T) {
	base := t.TempDir()
	buildEveJSBaseline(t, base)
	m, root := testManifestAndOverlay(t)
	stateDir := InstallRoot(base)
	backups := filepath.Join(stateDir, "backups")
	if err := Install(base, m, saveManifest(t, m), root, nil); err != nil {
		t.Fatal(err)
	}
	entries, err := os.ReadDir(backups)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 {
		t.Fatalf("expected one backup directory, got %d", len(entries))
	}
	if err := Uninstall(base, m, saveManifest(t, m), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(backups, entries[0].Name(), "server", "index.js")); err != nil {
		t.Errorf("backup was not retained: %v", err)
	}
}
