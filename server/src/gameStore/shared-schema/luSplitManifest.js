"use strict";

// LU seam (port 261126.2, R23 scope ruling: one json extension per node, one line per seam).
// LU's rootSplitStorage (gameStore/rootSplitStorage.js, declared in runtimeStoreDeclarations.js) keeps a
// manifest row `_splitStorage` ({status, storageSchemaVersion, snapshotUpdatedAtMs, per-collection counts...})
// in every table it owns. Stock roots are `_meta` + the collection only, so the converter refuses the row
// ("Unrecognized <table> record key"). The manifest is carried losslessly as ONE typed-document root
// (typedStateDocumentSchema pattern, same as the node `extensions` fragments): no field list to keep in step.

const SPLIT_MANIFEST_KEY = "_splitStorage";

function splitManifestExtension(prefix, view) {
  return { table: `${prefix}_state_documents`, values: `${prefix}_state_values`, view };
}

function splitManifestRoots(extension, table) {
  return [{
    when: `NEW.key = '${SPLIT_MANIFEST_KEY}'`,
    node: { table, fields: [], extensions: extension },
  }];
}

module.exports = { SPLIT_MANIFEST_KEY, splitManifestExtension, splitManifestRoots };
