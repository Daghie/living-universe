package modules

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func testIndex() *Index {
	return &Index{
		SchemaVersion: 1,
		Modules: map[string]ModuleData{
			"core": {
				Name:  "Core platform",
				Files: []string{"server/src/config/index.js"},
			},
			"livingEconomy": {
				Name:   "Living Economy",
				Gate:   "livingEconomyEnabled",
				Files:  []string{"server/src/services/market/marketProxyService.js"},
				Verify: []string{"server/scripts/verifyLivingEconomy.js"},
			},
		},
	}
}

func TestLoadAndValidate(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "modules.json")
	idx := testIndex()
	raw, err := jsonMarshal(idx)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	loaded, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	if loaded.TotalFiles("livingEconomy") != 2 {
		t.Errorf("TotalFiles(livingEconomy) = %d, want 2", loaded.TotalFiles("livingEconomy"))
	}
	if got := loaded.Classify("server/src/services/market/marketProxyService.js"); got != "livingEconomy" {
		t.Errorf("Classify = %q, want livingEconomy", got)
	}
}

func TestValidateConsistency(t *testing.T) {
	idx := testIndex()
	manifestPaths := map[string]bool{
		"server/src/config/index.js":                       true,
		"server/src/services/market/marketProxyService.js": true,
		"server/scripts/verifyLivingEconomy.js":            true,
	}
	if err := idx.Validate(manifestPaths, map[string]bool{"livingEconomyEnabled": true}); err != nil {
		t.Fatalf("valid index rejected: %v", err)
	}

	// A manifest file missing from the index must be rejected.
	if err := idx.Validate(map[string]bool{"server/src/extra.js": true}, nil); err == nil {
		t.Error("expected missing assignment to be rejected")
	}

	// A non-core module with a bogus gate must be rejected when config keys are given.
	bad := testIndex()
	bad.Modules["livingEconomy"] = ModuleData{Gate: "nope", Files: []string{"server/src/services/market/marketProxyService.js"}}
	if err := bad.Validate(manifestPaths, map[string]bool{"livingEconomyEnabled": true}); err == nil {
		t.Error("expected bad gate to be rejected")
	}
}

func TestValidateCoreGate(t *testing.T) {
	idx := testIndex()
	idx.Modules["core"] = ModuleData{Gate: "livingUniverseEnabled", Files: []string{"server/src/config/index.js"}}
	if err := idx.Validate(map[string]bool{"server/src/config/index.js": true}, nil); err == nil {
		t.Error("expected core module with a gate to be rejected")
	}
}

func TestDuplicateAssignmentRejected(t *testing.T) {
	idx := testIndex()
	dup := ModuleData{Gate: "livingEconomyEnabled", Files: []string{"server/src/config/index.js"}}
	idx.Modules["dupe"] = dup
	manifestPaths := map[string]bool{
		"server/src/config/index.js":                       true,
		"server/src/services/market/marketProxyService.js": true,
		"server/scripts/verifyLivingEconomy.js":            true,
	}
	if err := idx.Validate(manifestPaths, nil); err == nil || !strings.Contains(err.Error(), "more than one") {
		t.Errorf("expected duplicate rejection, got %v", err)
	}
}

func TestMissingCoreRejected(t *testing.T) {
	idx := &Index{SchemaVersion: 1, Modules: map[string]ModuleData{"livingEconomy": {}}}
	if _, err := Load(writeTemp(t, idx)); err == nil {
		t.Error("expected missing core module to be rejected")
	}
}

func TestEffectiveGates(t *testing.T) {
	idx := testIndex()
	shipped := map[string]bool{"livingEconomyEnabled": true}
	// Local override flips the gate off.
	gates := EffectiveGates(idx, shipped, map[string]bool{"livingEconomyEnabled": false})
	if gates["core"] != true {
		t.Error("core must always be enabled")
	}
	if gates["livingEconomy"] != false {
		t.Error("local override should flip livingEconomy off")
	}
	// Without a local override, the shipped value wins.
	gates = EffectiveGates(idx, shipped, map[string]bool{})
	if gates["livingEconomy"] != true {
		t.Error("shipped value should be used when no local override")
	}
}

func TestSummaryWithState(t *testing.T) {
	idx := testIndex()
	out := idx.SummaryWithState(map[string]bool{"core": true, "livingEconomy": false})
	if !strings.Contains(out, "[x] core") {
		t.Errorf("core should be marked enabled:\n%s", out)
	}
	if !strings.Contains(out, "[ ] livingEconomy") {
		t.Errorf("livingEconomy should be marked disabled:\n%s", out)
	}
	if !strings.Contains(out, "gate: livingEconomyEnabled") {
		t.Errorf("summary should show the gate:\n%s", out)
	}
}

func TestGenerate(t *testing.T) {
	paths := []string{
		"server/src/services/market/marketProxyService.js",
		"server/scripts/verifyLivingEconomy.js",
		"server/scripts/bootstrapLivingEconomyMarket.js",
		"server/src/space/runtime.js",
		"server/src/config/index.js",
		"server/src/services/xEve/xEveLedger.js",
		"server/scripts/verifyXEveCore.js",
	}
	idx, err := Generate(paths)
	if err != nil {
		t.Fatal(err)
	}
	if got := idx.Classify("server/src/services/market/marketProxyService.js"); got != "livingEconomy" {
		t.Errorf("market service -> %q, want livingEconomy", got)
	}
	if got := idx.Classify("server/scripts/verifyLivingEconomy.js"); got != "livingEconomy" {
		t.Errorf("verify script -> %q, want livingEconomy", got)
	}
	if got := idx.Classify("server/scripts/bootstrapLivingEconomyMarket.js"); got != "livingEconomy" {
		t.Errorf("ops script -> %q, want livingEconomy", got)
	}
	if got := idx.Classify("server/src/space/runtime.js"); got != "core" {
		t.Errorf("runtime -> %q, want core", got)
	}
	if got := idx.Classify("server/src/services/xEve/xEveLedger.js"); got != "xEve" {
		t.Errorf("xEve ledger -> %q, want xEve", got)
	}
	eco := idx.Modules["livingEconomy"]
	if len(eco.Files) != 1 || len(eco.Verify) != 1 || len(eco.Scripts) != 1 {
		t.Errorf("economy buckets wrong: files=%d verify=%d scripts=%d", len(eco.Files), len(eco.Verify), len(eco.Scripts))
	}
}

func TestGenerateRejectsUnclassified(t *testing.T) {
	if _, err := Generate([]string{"server/src/unknown/path.js"}); err == nil {
		t.Error("expected unclassified path to be rejected")
	}
}

// The gate is right and stays. This is about what it says when it closes.
//
// classify.go took 9 of the last 114 commits -- roughly one per new module
// directory -- and it is Go, in a JavaScript repository, hit by a contributor
// whose first file under server/src/space/npc/ fails a build they have not run.
// The three facts they need are the path with no rule, the modules that already
// own its neighbours, and where the table is.
func TestUnclassifiedErrorNamesPathNeighboursAndTable(t *testing.T) {
	_, err := Generate([]string{"server/src/space/npc/ambientTraffic/livingSomethingNew.js"})
	if err == nil {
		t.Fatal("expected the unclassified file to be rejected")
	}
	message := err.Error()

	for _, want := range []string{
		// The path that has no rule.
		"server/src/space/npc/ambientTraffic/livingSomethingNew.js",
		// Where the table is, and how to find the right block in it without a
		// line number that drifts every time a rule is added.
		"packaging/internal/modules/classify.go",
		"`rules` table",
		// The placement question itself, with the modules and their gates.
		"always-installed platform",
		"livingUniverseEnabled",
		"industrialHirelingsEnabled",
		// And the trap that has actually cost this tree a MODULE_NOT_FOUND.
		"livingModuleClamps.js",
	} {
		if !strings.Contains(message, want) {
			t.Errorf("unclassified error does not mention %q:\n%s", want, message)
		}
	}
}

// The neighbour hint is the part that turns the failure into a copy-paste, so it
// is worth asserting rather than trusting. Asserted on neighbourModules directly,
// because two of the three shapes cannot be produced by a path that is also
// unclassified -- a directory one module owns outright classifies its new files.
func TestNeighbourModules(t *testing.T) {
	cases := []struct {
		path      string
		wantDir   string
		wantOwner []string
	}{
		// The case that matters most: the directory most new module work lands in,
		// and four modules already own something in it. That split is itself the
		// answer, because a file whose consumers span two of them is core.
		{
			path:      "server/src/space/npc/ambientTraffic/livingSomethingNew.js",
			wantDir:   "server/src/space/npc/ambientTraffic/",
			wantOwner: []string{"core", "livingConflict", "livingEconomy", "livingUniverse"},
		},
		// Exactly one owner: name it, singular.
		{
			path:      "server/src/gameStore/data/liveEventDefinitions/somethingNew.json",
			wantDir:   "server/src/gameStore/data/liveEventDefinitions/",
			wantOwner: []string{"liveEvents"},
		},
		// A genuinely new subtree. The walk must not climb to server/src/ and
		// report all eight modules, which is true and useless.
		{
			path:    "server/src/brandNewThing/index.js",
			wantDir: "",
		},
	}
	for _, c := range cases {
		dir, owners := neighbourModules(c.path)
		if dir != c.wantDir {
			t.Errorf("%s -> dir %q, want %q", c.path, dir, c.wantDir)
		}
		if strings.Join(owners, ",") != strings.Join(c.wantOwner, ",") {
			t.Errorf("%s -> owners %v, want %v", c.path, owners, c.wantOwner)
		}
	}
}

// And the hint reaches the message a contributor actually reads.
func TestUnclassifiedErrorCarriesTheNeighbourHint(t *testing.T) {
	_, err := Generate([]string{"server/src/space/npc/ambientTraffic/livingSomethingNew.js"})
	if err == nil {
		t.Fatal("expected the unclassified file to be rejected")
	}
	want := "server/src/space/npc/ambientTraffic/ is split across " +
		"core, livingConflict, livingEconomy, livingUniverse"
	if !strings.Contains(err.Error(), want) {
		t.Errorf("want %q in:\n%s", want, err.Error())
	}

	_, err = Generate([]string{"server/src/brandNewThing/index.js"})
	if err == nil {
		t.Fatal("expected the new-subtree file to be rejected")
	}
	if !strings.Contains(err.Error(), "no rule owns anything nearby") {
		t.Errorf("a new subtree should say so, not guess:\n%s", err.Error())
	}
}

// Every module in canonicalOrder appears in the choice list, so adding a module
// cannot leave the error message describing a set of options that no longer
// exists.
func TestUnclassifiedErrorListsEveryModule(t *testing.T) {
	choices := moduleChoices()
	for _, name := range canonicalOrder {
		if !strings.Contains(choices, name) {
			t.Errorf("module %q is missing from the placement choices:\n%s", name, choices)
		}
		gate := moduleMeta[name].gate
		if gate == "" {
			continue
		}
		if !strings.Contains(choices, gate) {
			t.Errorf("gate %q for module %q is missing:\n%s", gate, name, choices)
		}
	}
	if !strings.Contains(choices, "always installed, no gate") {
		t.Errorf("core's lack of a gate is not stated:\n%s", choices)
	}
}

// server/src/space/npc/ used to be a trailing catch-all under core, so every new file
// below it classified silently as always-installed platform -- in the one directory
// where most new module work lands. CLAUDE.md promises the build fails instead.
func TestGenerateRejectsNewFileUnderNpc(t *testing.T) {
	newPaths := []string{
		"server/src/space/npc/npcSomethingNew.js",
		"server/src/space/npc/ambientTraffic/livingSomethingNew.js",
		"server/src/space/npc/newSubsystem/index.js",
	}
	for _, path := range newPaths {
		if _, err := Generate([]string{path}); err == nil {
			t.Errorf("%s classified silently; it should force a placement decision", path)
		}
	}
	// The engine files that were relying on the catch-all still classify as core.
	for _, path := range []string{
		"server/src/space/npc/npcService.js",
		"server/src/space/npc/npcData.js",
		"server/src/space/npc/ambientTraffic/livingDeterminism.js",
	} {
		if got := classifyPath(path); got != "core" {
			t.Errorf("%s -> %q, want core", path, got)
		}
	}
	// And the flight-family registry belongs to the module it implements, not to core.
	if got := classifyPath("server/src/space/npc/ambientTraffic/flightFamilies/index.js"); got != "livingUniverse" {
		t.Errorf("flight families -> %q, want livingUniverse", got)
	}
}

// server/src/_secondary/ was the same kind of trailing catch-all: the loader picks up
// any server.js below it, so it is the cheapest place to add a feature, and every new
// service there classified silently as always-installed platform.
func TestGenerateRejectsNewSecondaryService(t *testing.T) {
	newPaths := []string{
		"server/src/_secondary/allianceAi/server.js",
		"server/src/_secondary/allianceAi/allianceFleets.js",
		"server/src/_secondary/newService/server.js",
	}
	for _, path := range newPaths {
		if _, err := Generate([]string{path}); err == nil {
			t.Errorf("%s classified silently; it should force a placement decision", path)
		}
	}
	// The services that were relying on the catch-all still classify as core.
	for _, path := range []string{
		"server/src/_secondary/chat/chatRuntime.js",
		"server/src/_secondary/luMonitor/server.js",
		"server/src/_secondary/express/evejsWebGateway.js",
		"server/src/_secondary/image/server.js",
	} {
		if got := classifyPath(path); got != "core" {
			t.Errorf("%s -> %q, want core", path, got)
		}
	}
}

// server/src/utils/ had no rule at all until 2026-09-02, which is the quieter half of
// the same failure: where a curated subtree fails the build the moment a file is added,
// a subtree with no rule stays silent until a promotion carries one of its files into
// the manifest -- and then fails on whoever ran the build rather than whoever added the
// file. The three files here are the ones that differ from stock-0.12.6 and are
// therefore actually in the overlay; the rest of the directory is stock and must stay
// unnamed.
func TestUtilsFilesInTheOverlayClassify(t *testing.T) {
	// Measured with `git diff --name-only stock-0.12.6 HEAD -- server/src/utils/`.
	for _, path := range []string{
		"server/src/utils/sdeDirectory.js",
		"server/src/utils/workerMemoryProbe.js",
		"server/src/utils/logger/index.js",
	} {
		if got := classifyPath(path); got != "core" {
			t.Errorf("%s -> %q, want core", path, got)
		}
	}
	// And no catch-all crept in behind them. A new file here is a placement decision,
	// the same as one under server/src/space/npc/ or server/src/_secondary/.
	for _, path := range []string{
		"server/src/utils/somethingNew.js",
		"server/src/utils/newSubsystem/index.js",
		// Stock today. If one is ever edited it enters the overlay, and it has to be
		// named here rather than swept up by a prefix rule.
		"server/src/utils/tidiAutoscaler.js",
		"server/src/utils/synchronizedTimeDilation.js",
	} {
		if _, err := Generate([]string{path}); err == nil {
			t.Errorf("%s classified silently; it should force a placement decision", path)
		}
	}
}

func TestGenerateEmpty(t *testing.T) {
	if _, err := Generate(nil); err == nil {
		t.Error("expected empty input to be rejected")
	}
}

func TestSaveIsDeterministic(t *testing.T) {
	paths := []string{
		"server/src/config/index.js",
		"server/src/services/xEve/xEveLedger.js",
		"server/src/services/market/marketProxyService.js",
		"server/scripts/verifyXEveCore.js",
		"server/scripts/verifyLivingEconomy.js",
	}
	idx, err := Generate(paths)
	if err != nil {
		t.Fatal(err)
	}
	first := filepath.Join(t.TempDir(), "m1.json")
	second := filepath.Join(t.TempDir(), "m2.json")
	if err := idx.Save(first); err != nil {
		t.Fatal(err)
	}
	if err := idx.Save(second); err != nil {
		t.Fatal(err)
	}
	raw1, _ := os.ReadFile(first)
	raw2, _ := os.ReadFile(second)
	if string(raw1) != string(raw2) {
		t.Errorf("Save is not deterministic")
	}
	if !strings.Contains(string(raw1), `"gate": null`) {
		t.Errorf("core gate should serialize as null:\n%s", raw1)
	}
	if !strings.Contains(string(raw1), `"verify": []`) {
		t.Errorf("empty verify should serialize as [], got:\n%s", raw1)
	}
	if !strings.Contains(string(raw1), `"name": "Industrial Hirelings & Mining Crews"`) {
		t.Errorf("HTML chars must not be escaped:\n%s", raw1)
	}
	// canonical order: core before livingEconomy before xEve.
	if strings.Index(string(raw1), `"core"`) > strings.Index(string(raw1), `"xEve"`) {
		t.Errorf("modules must be written in canonical order:\n%s", raw1)
	}
	// The index is checked into git and diffs like source; without this the only
	// place saying it is generated is CLAUDE.md.
	if !strings.Contains(string(raw1), `"_generated"`) || !strings.Contains(string(raw1), "build-overlay.js") {
		t.Errorf("Save must stamp the generated-file note:\n%s", raw1)
	}
	if !strings.Contains(string(raw1), "classify.go") {
		t.Errorf("the note must point at the file to edit instead:\n%s", raw1)
	}
}

// The note is advisory, so an index written before it existed still loads.
func TestLoadWithoutGeneratedNote(t *testing.T) {
	idx := testIndex()
	path := filepath.Join(t.TempDir(), "modules.json")
	if err := idx.Save(path); err != nil {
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
		t.Errorf("an index with an empty _generated must still load: %v", err)
	}
}

func TestGenerateMatchesManifest(t *testing.T) {
	// The real manifest must classify with no gaps.
	manifestPaths := []string{
		"Play.bat",
		"evejs.config.x-eve.json",
		"server/index.js",
		"server/src/space/runtime.js",
		"server/src/gameStore/sqliteStore.js",
		"docker/entrypoint.sh",
		".dockerignore",
		"server/scripts/verifyDeadlineQueue.js",
		"server/src/space/liveEvents/deadlineQueue.js",
		"server/tests/industrialHirelingNavigation.test.js",
	}
	idx, err := Generate(manifestPaths)
	if err != nil {
		t.Fatal(err)
	}
	_ = idx
}

func jsonMarshal(v any) ([]byte, error) {
	return json.Marshal(v)
}

func writeTemp(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "modules.json")
	if err := os.WriteFile(path, raw, 0o644); err != nil {
		t.Fatal(err)
	}
	return path
}
