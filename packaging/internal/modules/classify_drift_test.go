package modules

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

// The overlay's file set is a measurement, not a list somebody maintains: it is
// everything that differs from the baseline tag, minus overlay.config.json's
// exclude list. Every one of those files needs a rule in the table above, and
// until this test existed nothing said so until a promotion ran -- which is how
// 60 files accumulated with no rule, all of them queued to fail at once on
// whoever ran the next build rather than on whoever added the file.
//
// The gate in Generate() is correct and unchanged. This is the same gate,
// applied to the tree as it stands instead of to a manifest generated from
// `sourceRef`, which is `main` and lags `dev` by a long way.

// allianceAiPOC is the one deliberate hole, and it is documented at length in the
// _secondary/ block of the core rule in classify.go: the POC has no module gate,
// so it cannot classify as platform and cannot classify as a module that does not
// exist. These paths are counted rather than fixed. Deleting an entry here when
// the POC gets a gate is the whole of what this list is for.
var allianceAiPOC = []string{
	"server/scripts/verifyAllianceAi",
	"server/scripts/verifyAllianceRoleAi",
	"server/src/_secondary/allianceAi/",
	"server/src/space/npc/governance/allianceWarDoctrineCatalog.js",
	// The reach report is part of the same POC surface even though its name does
	// not say so: it requires _secondary/allianceAi/fleetReachReport at the top of
	// main(), unconditionally. That is the difference from server/scripts/
	// flightHarness.js, which reaches the same modules through a try/catch and
	// reports them missing -- so the harness classifies as core and this cannot.
	"server/scripts/reportDoctrineReach.js",
}

func isAllianceAiPOC(path string) bool {
	for _, prefix := range allianceAiPOC {
		if strings.HasPrefix(path, prefix) {
			return true
		}
	}
	return false
}

type overlayConfig struct {
	BaselineTag string            `json:"baselineTag"`
	Exclude     []string          `json:"exclude"`
	ExcludeWhy  map[string]string `json:"//excludeWhy"`
}

// repoRoot is three levels up from packaging/internal/modules.
func repoRoot(t *testing.T) string {
	t.Helper()
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	return filepath.Dir(filepath.Dir(filepath.Dir(wd)))
}

// makeExcluder mirrors tools/overlay/lib.js exactly: a trailing '/' is a subtree
// prefix, anything else is an exact path match. Any other reading of the list
// would make this test disagree with the build it is guarding.
func makeExcluder(patterns []string) func(string) bool {
	var prefixes []string
	exact := map[string]bool{}
	for _, p := range patterns {
		if strings.HasSuffix(p, "/") {
			prefixes = append(prefixes, p)
		} else {
			exact[p] = true
		}
	}
	return func(rel string) bool {
		if exact[rel] {
			return true
		}
		for _, p := range prefixes {
			if strings.HasPrefix(rel, p) {
				return true
			}
		}
		return false
	}
}

// An exclude entry says an install does not carry a file, which is a placement
// decision exactly like a classification rule -- and the cheaper one to make
// carelessly, because excluding something is silent where misclassifying it is a
// MODULE_NOT_FOUND somebody eventually reports. The reason line is the whole
// audit trail, so a bare entry is not a shorter version of the decision, it is
// the decision undocumented.
func TestEveryExcludeEntryHasAReason(t *testing.T) {
	root := repoRoot(t)
	raw, err := os.ReadFile(filepath.Join(root, "tools", "overlay", "overlay.config.json"))
	if err != nil {
		t.Skipf("no overlay.config.json above %s: %v", root, err)
	}
	var cfg overlayConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatalf("overlay.config.json does not parse: %v", err)
	}

	for _, pattern := range cfg.Exclude {
		if strings.TrimSpace(cfg.ExcludeWhy[pattern]) == "" {
			t.Errorf("exclude entry %q has no line in `//excludeWhy`. Say what an "+
				"install would do with the file, or classify it instead.", pattern)
		}
	}
	// And the reverse: a reason for a pattern nobody excludes is a decision that
	// was reverted with its rationale left behind, which reads as still true.
	excluded := map[string]bool{}
	for _, pattern := range cfg.Exclude {
		excluded[pattern] = true
	}
	for pattern := range cfg.ExcludeWhy {
		if !excluded[pattern] {
			t.Errorf("`//excludeWhy` explains %q, which is not in `exclude`", pattern)
		}
	}
}

// TestEveryOverlayFileHasAClassificationRule is the measurement that used to be
// done by hand, once, when a promotion failed.
//
// It skips rather than fails when git or the baseline tag is unavailable, because
// an install and a shallow clone have neither and this is a repository guardrail,
// not a property of the classifier.
func TestEveryOverlayFileHasAClassificationRule(t *testing.T) {
	root := repoRoot(t)

	raw, err := os.ReadFile(filepath.Join(root, "tools", "overlay", "overlay.config.json"))
	if err != nil {
		t.Skipf("no overlay.config.json above %s: %v", root, err)
	}
	var cfg overlayConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatalf("overlay.config.json does not parse: %v", err)
	}
	if cfg.BaselineTag == "" {
		t.Fatal("overlay.config.json has no baselineTag")
	}

	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not on PATH")
	}
	if err := exec.Command("git", "-C", root, "rev-parse", "--verify",
		cfg.BaselineTag+"^{commit}").Run(); err != nil {
		t.Skipf("baseline tag %s is not in this clone", cfg.BaselineTag)
	}

	// --diff-filter=d drops deletions: the overlay format cannot express one, so a
	// file removed since the baseline is not in the shipped set and must not be
	// classified.
	out, err := exec.Command("git", "-C", root, "diff", "--name-only",
		"--diff-filter=d", cfg.BaselineTag, "HEAD").Output()
	if err != nil {
		t.Fatalf("git diff against %s failed: %v", cfg.BaselineTag, err)
	}

	excluded := makeExcluder(cfg.Exclude)
	var unclassified, poc []string
	for _, path := range strings.Split(strings.ReplaceAll(string(out), "\r\n", "\n"), "\n") {
		path = strings.TrimSpace(path)
		if path == "" || excluded(path) {
			continue
		}
		if classifyPath(path) != "" {
			continue
		}
		if isAllianceAiPOC(path) {
			poc = append(poc, path)
			continue
		}
		unclassified = append(unclassified, path)
	}

	if len(unclassified) > 0 {
		sort.Strings(unclassified)
		t.Errorf("%d file(s) differ from %s, are not excluded, and have no rule in "+
			"classify.go.\nThe next overlay build fails on all of them at once, on "+
			"whoever runs it:\n\n  %s\n\nEither add a rule to the `rules` table in "+
			"packaging/internal/modules/classify.go, or -- if\nan install does not "+
			"carry the file at all -- add it to `exclude` in\n"+
			"tools/overlay/overlay.config.json with a line in `//excludeWhy` saying why.",
			len(unclassified), cfg.BaselineTag, strings.Join(unclassified, "\n  "))
	}

	// Counting the POC rather than fixing it is the item's instruction, and a
	// count that silently drifts to zero would mean the allowlist outlived the
	// hole it describes.
	if len(poc) == 0 {
		t.Errorf("no unclassified alliance-AI POC files found. If the POC finally has "+
			"a module gate, delete allianceAiPOC and its comment; if it moved, update "+
			"the prefixes in %v", allianceAiPOC)
	} else {
		t.Logf("%d alliance-AI POC file(s) remain deliberately unclassified", len(poc))
	}
}
