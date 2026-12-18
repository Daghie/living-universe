// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");
const { inventoryChangeNode } = require("./inventorySchema");

function array(property, node) {
  return { property, kind: "array", node };
}

function version(table) {
  return { when: "NEW.key = 'version'", valueProperty: "version",
    node: { table, fields: [["version", "format_version", "int"]] } };
}

const character = ["characterID", "character_id", "int"];
const component = ["componentID", "component_id", "int"];
const category = ["categoryID", "category_id", "int"];
const capacity = ["capacity", "capacity", "int"];
const licenseType = ["licenseType", "license_type", "text"];
const fingerprint = ["fingerprint", "fingerprint", "text"];
const state = ["state", "state", "text"];
const quantity = ["quantity", "quantity", "int"];
const licenseFields = [character, component, category, ["firstAcquiredMs", "first_acquired_at_ms", "int"]];
const licenseRequestFields = [component, licenseType, quantity];

function componentSchema() {
  return nestedRecordSchema("shipSkinComponentRuntime", [
    version("skin_component_metadata"),
    ...groupedRecordRoots("finite", { table: "skin_finite_components", fields: [...licenseFields, capacity] }),
    ...groupedRecordRoots("infinite", { table: "skin_infinite_components", fields: licenseFields }),
    ...groupedRecordRoots("activations", {
      table: "skin_component_activations",
      fields: [
        character, component, category, capacity, licenseType, state, fingerprint, quantity,
        ["itemID", "item_id", "entityID"], ["locationID", "location_id", "entityID"], ["flagID", "inventory_flag", "int"],
        ["errorMsg", "error", "text"],
      ],
      children: [object("result", "skin_component_activation_results", [
        component, licenseType, ["grantedCapacity", "granted_capacity", "int"],
      ], [
        object("license", "skin_component_granted_licenses", [...licenseFields, capacity]),
        array("inventoryChanges", inventoryChangeNode("skin_component_activation_inventory")),
      ])],
    }),
    ...groupedRecordRoots("reservations", {
      table: "skin_component_reservations",
      fields: [character, fingerprint, state],
      children: [array("consumed", { table: "skin_component_reserved_uses", fields: licenseRequestFields })],
    }),
    ...groupedRecordRoots("storeGrants", {
      table: "skin_component_store_grants", fields: [fingerprint],
    }, "fingerprint"),
  ]);
}

function sequentialID(property, table) {
  return object(property, table, [["sequential", "sequential_id", "int"]]);
}

function vector(property, table, axes) {
  return object(property, table, [...axes].map(axis => [axis, axis, "real"]));
}

function preservePropertyOrder(node) {
  return {
    ...node, preserveOrder: true,
    children: node.children?.map(child => ({ ...child, node: preservePropertyOrder(child.node) })),
  };
}

function skinDesignNode(table, extraFields = []) {
  return preservePropertyOrder({
    table,
    fields: [
      ["version", "format_version", "int"], character, ["name", "name", "text"], ["lineName", "line_name", "text"],
      ["tier", "tier", "int"], ...extraFields,
    ],
    children: [object("layout", `${table}_layouts`, [["pattern_blend_mode", "pattern_blend_mode", "int"]], [
      sequentialID("ship_type", `${table}_ship_types`),
      array("slots", {
        table: `${table}_slots`, fields: [], children: [
          sequentialID("id", `${table}_slot_ids`),
          object("configuration", `${table}_slot_configurations`, [], [
            object("coating", `${table}_slot_coatings`, [], [
              sequentialID("coating", `${table}_coating_ids`),
              object("configuration", `${table}_coating_configurations`, [],
                ["diffuse_color", "dust_diffuse_color", "fresnel_color", "gloss"].map(property =>
                  vector(property, `${table}_coating_${property}`, "xyzw"))),
            ]),
            object("pattern", `${table}_slot_patterns`, [], [
              sequentialID("pattern", `${table}_pattern_ids`),
              object("configuration", `${table}_pattern_configurations`, [["mirrored", "mirrored", "bool"]], [
                object("projection", `${table}_pattern_projections`, [
                  ...["area1", "area2", "area3", "area4"].map(area => [area, area, "bool"]),
                  ["projection_type_u", "projection_type_u", "int"], ["projection_type_v", "projection_type_v", "int"],
                ]),
                object("transform", `${table}_pattern_transforms`, [], [
                  vector("position", `${table}_pattern_positions`, "xyz"),
                  vector("rotation", `${table}_pattern_rotations`, "xyzw"),
                  vector("scaling", `${table}_pattern_scales`, "xyz"),
                ]),
              ]),
            ]),
          ]),
        ],
      }),
    ])],
  });
}

function draftNode(table) {
  return preservePropertyOrder({
    table,
    fields: [
      ["id", "draft_id", "text"], character, ["hex", "design_hash", "text"], ["revision", "revision", "int"],
    ],
    children: [array("editorConfigurations", {
      table: `${table}_editor_slots`, fields: [], children: [
        sequentialID("id", `${table}_editor_slot_ids`),
        object("config", `${table}_editor_values`, ["offset_u_ratio", "offset_v_ratio", "yaw", "pitch", "roll", "scaling"]
          .map(field => [field, field, "real"])),
      ],
    })],
  });
}

function draftSchema() {
  return nestedRecordSchema("shipSkinDraftRuntime", [
    version("skin_draft_metadata"),
    ...groupedRecordRoots("drafts", draftNode("skin_drafts")),
    ...groupedRecordRoots("designs", skinDesignNode("skin_draft_designs")),
    ...groupedRecordRoots("requests", {
      table: "skin_draft_requests",
      fields: [["requestVersion", "request_version", "int"], fingerprint],
      children: [object("result", "skin_draft_results", [["id", "deleted_draft_id", "text"]], [
        { property: "draft", kind: "object", node: draftNode("skin_request_draft_snapshots") },
      ])],
    }),
  ]);
}

function sequencingSchema() {
  const id = ["id", "job_id", "text"];
  const price = ["price", "price_plex", "int"];
  return nestedRecordSchema("shipSkinSequencingRuntime", [
    version("skin_sequencing_metadata"),
    { when: "NEW.key = 'nextEscrow'", valueProperty: "nextEscrow",
      node: { table: "skin_sequencing_allocator", fields: [["nextEscrow", "next_escrow_sequence", "int"]] } },
    ...groupedRecordRoots("jobs", {
      table: "skin_sequencing_jobs",
      fields: [
        id, character, ["hex", "design_hash", "text"], quantity, price, ["durationMs", "duration_ms", "int"],
        ["escrowLocationID", "escrow_location_id", "entityID"], state, ["createdMs", "created_at_ms", "int"],
        ["startedMs", "started_at_ms", "int"], ["plannedCompletionMs", "planned_completion_at_ms", "int"],
        ["completedMs", "completed_at_ms", "int"], ["completionMode", "completion_mode", "text"],
        ["errorMsg", "error", "text"], ["failureReason", "failure_reason", "int"],
      ],
      children: [
        { property: "design", kind: "object", node: skinDesignNode("skin_sequence_designs") },
        array("earlyPricing", { table: "skin_sequence_early_price_bands", fields: [
          ["remainingGreaterSeconds", "remaining_above_seconds", "int"],
          ["remainingLesserOrEqualSeconds", "remaining_at_most_seconds", "int"], ["plex", "price_plex", "int"],
        ] }),
        array("requests", { table: "skin_sequence_license_requests", fields: licenseRequestFields }),
        array("binders", { table: "skin_sequence_binders", fields: [
          ["itemID", "item_id", "entityID"], ["stagedID", "staged_item_id", "entityID"], quantity,
          ["locationID", "source_location_id", "entityID"], ["flagID", "source_flag_id", "int"],
        ] }),
        object("early", "skin_sequence_early_completions", [
          ["requestID", "request_id", "text"], price, ["refused", "refused", "bool"],
        ]),
      ],
    }),
    ...groupedRecordRoots("requests", { table: "skin_sequence_requests", fields: [id, fingerprint] }),
  ]);
}

const licenseRightFields = [
  character, ["hex", "design_hash", "text"], ["activated", "activated", "bool"],
  ["unactivated", "unactivated_quantity", "int"], ["escrowed", "escrowed_quantity", "int"],
  ["firstAcquiredMs", "first_acquired_at_ms", "int"],
];
const marketId = ["id", "market_id", "text"];
const currency = ["currency", "currency", "text"];
const marketPrice = ["price", "price_minor_units", "int"];
const catalogue = ["catalogue", "catalogue", "bool"];

function listingNode(table) {
  const spec = object("importSpec", `${table}_import_specs`, [
    marketPrice, currency, quantity, ["sourceListingID", "source_listing_id", "text"],
  ]);
  spec.node.preserveOrder = true;
  return {
    table,
    fields: [
      marketId, character, ["hex", "design_hash", "text"], catalogue, ["catalogueIndex", "catalogue_index", "int"],
      ["durationSeconds", "duration_seconds", "int"], currency, marketPrice, ["remaining", "remaining_quantity", "int"],
      ["branded", "branded", "bool"], ["taxPercent", "tax_percent", "real"], ["createdMs", "created_at_ms", "int"],
      ["expiresMs", "expires_at_ms", "int"], state,
      // External catalogue provenance is retained as supplied by its importer.
      ["importSource", "import_source_json", "json"],
    ],
    children: [
      object("target", `${table}_targets`, [["kind", "target_kind", "text"], ["id", "target_id", "int"]]),
      spec,
    ],
  };
}

function mutationRoots() {
  const [collection, records] = groupedRecordRoots("mutations", {
    table: "skin_license_mutations",
    fields: [fingerprint, ["legacyFingerprint", "legacy_fingerprint", "text"]],
    children: [object("result", "skin_license_mutation_results", [], [
      scalarCollection("deleted", "skin_license_deleted_designs", "design_hash", "array", "text"),
      scalarCollection("clearedShips", "skin_license_cleared_ships", "ship_id", "array", "entityID"),
    ])],
  });
  return [collection, {
    ...records,
    fromLegacy: doc => `CASE WHEN json_type(${doc}) = 'text'
      THEN json_object('legacyFingerprint', json(${doc})) ELSE ${doc} END`,
    toLegacy: doc => `COALESCE(${doc} -> '$.legacyFingerprint', ${doc})`,
  }];
}

function marketSchema() {
  const feeTotals = [["ISK", "isk_cents", "text"], ["PLEX", "plex_units", "text"], ["EVERMARKS", "evermarks", "text"]];
  return nestedRecordSchema("shipSkinThirdPartyRuntime", [
    version("skin_market_metadata"),
    { when: "NEW.key = 'catalogue'", node: { table: "skin_market_catalogue", fields: [
      ["revision", "revision", "text"], ["installedMs", "installed_at_ms", "int"],
    ] } },
    { when: "NEW.key = 'fees'", node: {
      table: "skin_market_fee_totals", fields: feeTotals,
      // The live accumulator uses BigInt and keeps running after a signed
      // 64-bit limit. Keep its exact decimal text in all three currencies.
      constraints: feeTotals.map(([, name]) =>
        `CHECK (${name} IS NULL OR ${name} = '0' OR (substr(${name}, 1, 1) BETWEEN '1' AND '9' AND ${name} NOT GLOB '*[^0-9]*'))`),
    } },
    ...groupedRecordRoots("licenses", { table: "skin_design_licenses", fields: licenseRightFields }),
    ...groupedRecordRoots("grants", { table: "skin_design_grants", fields: [fingerprint] }, "fingerprint"),
    ...mutationRoots(),
    ...groupedRecordRoots("listings", listingNode("skin_market_listings")),
    ...groupedRecordRoots("importedDesigns", skinDesignNode("skin_market_imported_designs", [
      ["firstSequencedMs", "first_sequenced_at_ms", "int"],
    ])),
    ...groupedRecordRoots("requests", { table: "skin_market_requests", fields: [marketId, fingerprint] }),
    ...groupedRecordRoots("componentStock", { table: "skin_market_component_stock", fields: [quantity] }, "quantity"),
    ...groupedRecordRoots("operations", {
      table: "skin_market_operations",
      fields: [
        marketId, character, ["kind", "operation_kind", "text"], state, ["createdMs", "created_at_ms", "int"],
        ["updatedMs", "updated_at_ms", "int"], ["listingID", "listing_id", "text"], ["hex", "design_hash", "text"],
        ["brokerFee", "broker_fee_cents", "int"], ["sellerID", "seller_id", "int"], catalogue, quantity, currency,
        ["gross", "gross_minor_units", "int"], ["tax", "tax_minor_units", "int"], ["sellerNet", "seller_net_minor_units", "int"],
        ["buyerFee", "buyer_fee_evermarks", "int"], ["issuerCorporationID", "evermark_issuer_corporation_id", "int"],
        ["offerID", "component_offer_id", "text"], ["immediatelyActivate", "activate_on_delivery", "bool"],
        ["deliveryLocationID", "delivery_location_id", "entityID"], ["grantQuantity", "grant_quantity", "int"],
        ["grantCapacity", "grant_capacity", "int"], ["errorMsg", "error", "text"], ["paid", "paid", "bool"],
        ["lpPaid", "loyalty_points_paid", "bool"], ["sellerPaid", "seller_paid", "bool"],
      ],
      children: [
        { property: "listingSnapshot", kind: "object", node: listingNode("skin_market_listing_snapshots") },
        array("noticeBefore", {
          table: "skin_market_notice_snapshots", fields: [character],
          children: [object("license", "skin_market_notice_licenses", licenseRightFields)],
        }),
        object("offer", "skin_market_component_offers", [
          marketId, ["componentItemTypeID", "component_item_type_id", "int"], component, licenseType,
          ["licenseUsesGranted", "license_uses_granted", "int"], currency, marketPrice, quantity,
          ["bundleSize", "bundle_size", "int"], ["saleEndMs", "sale_end_at_ms", "int"], ["discountPercent", "discount_percent", "real"],
        ]),
      ],
    }),
  ]);
}

module.exports = { shipSkinCreatorSchemas: {
  shipSkinComponentRuntime: componentSchema,
  shipSkinDraftRuntime: draftSchema,
  shipSkinSequencingRuntime: sequencingSchema,
  shipSkinThirdPartyRuntime: marketSchema,
} };
