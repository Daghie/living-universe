package manifest

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testManifest() *Manifest {
	return &Manifest{
		SchemaVersion: 3,
		Release: Release{
			Version:    "0.3.0",
			EveJS:      "0.12.3.1",
			ArchiveSHA: strings.Repeat("A", 64),
		},
		Files: []File{
			{
				Path:      "server/a.js",
				Operation: "overlay",
				Kind:      "modified",
				Source:    "patch",
				Baseline:  FileState{SHA256: strings.Repeat("B", 64), Size: 3},
				Installed: FileState{SHA256: strings.Repeat("C", 64), Size: 4},
				Module:    "core",
			},
			{
				Path:      "server/new.js",
				Operation: "overlay",
				Kind:      "added",
				Source:    "patch",
				Installed: FileState{SHA256: strings.Repeat("D", 64), Size: 5},
				Module:    "livingEconomy",
			},
		},
	}
}

func TestValidate(t *testing.T) {
	m := testManifest()
	if err := m.Validate(); err != nil {
		t.Fatalf("valid manifest rejected: %v", err)
	}
	m.Files[0].Path = "../escape"
	if err := m.Validate(); err == nil {
		t.Error("traversal path accepted")
	}
	m = testManifest()
	m.Files[0].Baseline = FileState{}
	if err := m.Validate(); err == nil {
		t.Error("modified file without baseline hash accepted")
	}
	m = testManifest()
	m.Files[0].Installed = FileState{}
	if err := m.Validate(); err == nil {
		t.Error("file without installed hash accepted")
	}
	m = testManifest()
	m.Files[0].Module = ""
	if err := m.Validate(); err == nil {
		t.Error("v3 file without module assignment accepted")
	}
}

func TestApplyModules(t *testing.T) {
	raw := &Manifest{
		SchemaVersion: 2,
		Release: Release{
			Version:    "0.3.0",
			EveJS:      "0.12.3.1",
			ArchiveSHA: strings.Repeat("A", 64),
		},
		Files: []File{
			{
				Path:      "server/a.js",
				Operation: "overlay",
				Kind:      "modified",
				Source:    "patch",
				Baseline:  FileState{SHA256: strings.Repeat("B", 64), Size: 3},
				Installed: FileState{SHA256: strings.Repeat("C", 64), Size: 4},
			},
		},
	}
	if err := raw.ApplyModules(map[string]string{"server/a.js": "core"}); err != nil {
		t.Fatalf("ApplyModules: %v", err)
	}
	if raw.SchemaVersion != 3 || raw.Files[0].Module != "core" {
		t.Errorf("ApplyModules did not bump schema or stamp module: %+v", raw)
	}
	if err := raw.ApplyModules(map[string]string{}); err == nil {
		t.Error("ApplyModules accepted a missing assignment")
	}
}

func TestSaveLoad(t *testing.T) {
	m := testManifest()
	path := filepath.Join(t.TempDir(), "manifest.json")
	if err := m.Save(path); err != nil {
		t.Fatal(err)
	}
	got, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Files) != 2 || got.Release.Version != "0.3.0" {
		t.Errorf("round-trip mismatch: %+v", got)
	}
}

// Save stamps the generated-file warning whatever the caller passed in, because a
// hand edit to the checked-in manifest is silently overwritten by the next overlay
// build and nothing else in the file says so.
func TestSaveStampsGeneratedNote(t *testing.T) {
	m := testManifest()
	m.Generated = ""
	path := filepath.Join(t.TempDir(), "manifest.json")
	if err := m.Save(path); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), `"_generated"`) {
		t.Errorf("Save must write the _generated key:\n%s", raw)
	}
	if !strings.Contains(string(raw), "build-overlay.js") {
		t.Errorf("the note must name the command that rebuilds the file:\n%s", raw)
	}
	got, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if got.Generated != GeneratedNote {
		t.Errorf("_generated did not survive the round trip: %q", got.Generated)
	}
}

// A pre-existing manifest with no _generated key still loads: the key is advisory,
// so an older release package must not become unreadable because of it.
func TestLoadWithoutGeneratedNote(t *testing.T) {
	m := testManifest()
	path := filepath.Join(t.TempDir(), "manifest.json")
	if err := m.Save(path); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	stripped := strings.Replace(string(raw), GeneratedNote, "", 1)
	if err := os.WriteFile(path, []byte(stripped), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Load(path); err != nil {
		t.Errorf("a manifest with an empty _generated must still load: %v", err)
	}
}

func TestGenerate(t *testing.T) {
	overlay := t.TempDir()
	overlayFiles := filepath.Join(overlay, "files")
	dockerOverlay := filepath.Join(overlay, "docker-overlay")
	baseline := t.TempDir()

	writeFile(t, filepath.Join(overlayFiles, "server", "index.js"), "patched index")
	writeFile(t, filepath.Join(overlayFiles, "server", "new.js"), "added file")
	writeFile(t, filepath.Join(dockerOverlay, "docker", "entrypoint.sh"), "overlay sh")
	writeFile(t, filepath.Join(overlayFiles, "server", "shared.js"), "patch version")
	writeFile(t, filepath.Join(dockerOverlay, "server", "shared.js"), "docker version")

	writeFile(t, filepath.Join(baseline, "server", "index.js"), "baseline index")
	writeFile(t, filepath.Join(baseline, "docker", "entrypoint.sh"), "baseline sh")
	writeFile(t, filepath.Join(baseline, "server", "shared.js"), "baseline shared")

	m, err := Generate(GenerateOptions{
		Version:           "0.3.0",
		EveJS:             "0.12.3.1",
		ArchiveSHA:        strings.Repeat("A", 64),
		OverlayRoot:       overlayFiles,
		DockerOverlayRoot: dockerOverlay,
		BaselineRoot:      baseline,
	})
	if err != nil {
		t.Fatal(err)
	}
	byPath := m.Map()
	if got := byPath["server/index.js"]; got.Kind != "modified" {
		t.Errorf("index kind = %q, want modified", got.Kind)
	}
	if got := byPath["server/new.js"]; got.Kind != "added" {
		t.Errorf("new kind = %q, want added", got.Kind)
	}
	if got := byPath["server/shared.js"]; got.Source != "docker-overlay" {
		t.Errorf("shared source = %q, want docker-overlay (overlap wins)", got.Source)
	}
	if got := byPath["docker/entrypoint.sh"]; got.Source != "docker-overlay" || got.Kind != "modified" {
		t.Errorf("entrypoint = source %q kind %q", got.Source, got.Kind)
	}
	// The docker-overlap file's installed hash must be the docker version.
	shared, ok := byPath["server/shared.js"]
	if !ok {
		t.Fatal("shared.js missing")
	}
	raw, _ := os.ReadFile(filepath.Join(dockerOverlay, "server", "shared.js"))
	if shared.Installed.SHA256 != hashBytes(raw) {
		t.Error("installed hash for overlapped file does not match docker content")
	}
}

// Generation is where a seeded path gets its kind, so the list in SeededPaths is
// the only place anyone has to look to know which files the patch gives up.
func TestGenerateMarksSeededPaths(t *testing.T) {
	overlay := t.TempDir()
	overlayFiles := filepath.Join(overlay, "files")
	dockerOverlay := filepath.Join(overlay, "docker-overlay")
	baseline := t.TempDir()

	writeFile(t, filepath.Join(overlayFiles, "config", "xeve.json"), "{}")
	writeFile(t, filepath.Join(overlayFiles, "server", "new.js"), "added file")
	writeFile(t, filepath.Join(dockerOverlay, "placeholder"), "x")

	m, err := Generate(GenerateOptions{
		Version:           "0.3.0",
		EveJS:             "0.12.3.1",
		ArchiveSHA:        strings.Repeat("A", 64),
		OverlayRoot:       overlayFiles,
		DockerOverlayRoot: dockerOverlay,
		BaselineRoot:      baseline,
	})
	if err != nil {
		t.Fatal(err)
	}
	byPath := m.Map()
	if got := byPath["config/xeve.json"]; got.Kind != KindSeeded {
		t.Errorf("config/xeve.json kind = %q, want %q", got.Kind, KindSeeded)
	}
	// An ordinary mod-only file is still plainly added.
	if got := byPath["server/new.js"]; got.Kind != KindAdded {
		t.Errorf("server/new.js kind = %q, want %q", got.Kind, KindAdded)
	}
}

// If stock ever ships one of these paths, seeding it would strand an original
// the patch is supposed to be able to restore. Refuse to generate instead.
func TestGenerateRefusesToSeedABaselineFile(t *testing.T) {
	overlay := t.TempDir()
	overlayFiles := filepath.Join(overlay, "files")
	dockerOverlay := filepath.Join(overlay, "docker-overlay")
	baseline := t.TempDir()

	writeFile(t, filepath.Join(overlayFiles, "config", "xeve.json"), "{}")
	writeFile(t, filepath.Join(dockerOverlay, "placeholder"), "x")
	writeFile(t, filepath.Join(baseline, "config", "xeve.json"), "stock version")

	_, err := Generate(GenerateOptions{
		Version:           "0.3.0",
		EveJS:             "0.12.3.1",
		ArchiveSHA:        strings.Repeat("A", 64),
		OverlayRoot:       overlayFiles,
		DockerOverlayRoot: dockerOverlay,
		BaselineRoot:      baseline,
	})
	if err == nil || !strings.Contains(err.Error(), "cannot be seeded") {
		t.Fatalf("expected a refusal to seed a baseline file, got %v", err)
	}
}

func TestValidateSeededRules(t *testing.T) {
	seeded := func() File {
		return File{
			Path:      "config/xeve.json",
			Operation: "overlay",
			Kind:      KindSeeded,
			Source:    "patch",
			Installed: FileState{SHA256: strings.Repeat("D", 64), Size: 2},
			Module:    "core",
		}
	}
	base := func(f File) *Manifest {
		m := testManifest()
		m.Files = append(m.Files, f)
		return m
	}

	if err := base(seeded()).Validate(); err != nil {
		t.Fatalf("a well-formed seeded file should validate: %v", err)
	}

	withBaseline := seeded()
	withBaseline.Baseline = FileState{SHA256: strings.Repeat("E", 64), Size: 1}
	if err := base(withBaseline).Validate(); err == nil {
		t.Error("a seeded file carrying a baseline state should be refused")
	}

	fromDocker := seeded()
	fromDocker.Source = "docker-overlay"
	if err := base(fromDocker).Validate(); err == nil {
		t.Error("a seeded file from the docker overlay should be refused")
	}

	unlisted := seeded()
	unlisted.Path = "config/not-a-seeded-path.json"
	if err := base(unlisted).Validate(); err == nil {
		t.Error("a seeded kind on a path outside SeededPaths should be refused")
	}
}

func hashBytes(b []byte) string {
	sum := sha256.Sum256(b)
	return strings.ToUpper(hex.EncodeToString(sum[:]))
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}
