// #531 M3: GetTypeRegionSummaries, read-only. One item's best sell and best buy in every region
// the caller names, for the LU Monitor's "All regions" view (evemarketbrowser's region 0).
//
// It reads the daemon's own region summaries: the rows GetRegionBest already serves the client
// (seed stock + placed sells for the ask, seed bids + placed buys for the bid), kept in memory per
// region and refreshed on writes. A warm region costs one scan of its cached rows for the type; a
// cold one is one summary query (the same one GetRegionBest makes), whose answer is then cached for
// everyone. At most MAXIMUM_TYPE_REGIONS regions per call; nothing is written.
use super::*;
use serde::{Deserialize, Serialize};

pub(super) const MAXIMUM_TYPE_REGIONS: usize = 128;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GetTypeRegionSummariesRequest {
    pub type_id: u32,
    #[serde(default)]
    pub region_ids: Vec<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TypeRegionSummary {
    pub region_id: u32,
    pub best_ask_price: Option<f64>,
    pub total_ask_quantity: u64,
    pub best_ask_station_id: Option<u64>,
    pub best_bid_price: Option<f64>,
    pub total_bid_quantity: u64,
    pub best_bid_station_id: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GetTypeRegionSummariesResponse {
    pub type_id: u32,
    /// Regions with a sell or a buy for the type, in the order asked.
    pub regions: Vec<TypeRegionSummary>,
    /// Regions asked for but dropped by the cap.
    pub truncated: bool,
}

/// The asked regions, deduplicated, zero IDs dropped, capped.
pub(super) fn normalize_region_ids(region_ids: &[u32]) -> (Vec<u32>, bool) {
    let mut seen = HashSet::new();
    let unique: Vec<u32> = region_ids
        .iter()
        .copied()
        .filter(|region_id| *region_id > 0 && seen.insert(*region_id))
        .collect();
    let truncated = unique.len() > MAXIMUM_TYPE_REGIONS;
    (unique.into_iter().take(MAXIMUM_TYPE_REGIONS).collect(), truncated)
}

/// One region's summary row for the type, if the region has any order for it.
pub(super) fn type_row_in_region(region_id: u32, rows: &[SummaryRow], type_id: u32) -> Option<TypeRegionSummary> {
    rows.iter()
        .find(|row| row.type_id == type_id)
        .filter(|row| row.best_ask_price.is_some() || row.best_bid_price.is_some())
        .map(|row| TypeRegionSummary {
            region_id,
            best_ask_price: row.best_ask_price,
            total_ask_quantity: row.total_ask_quantity,
            best_ask_station_id: row.best_ask_station_id,
            best_bid_price: row.best_bid_price,
            total_bid_quantity: row.total_bid_quantity,
            best_bid_station_id: row.best_bid_station_id,
        })
}

impl MarketRuntime {
    pub async fn get_type_region_summaries(
        &self,
        request: GetTypeRegionSummariesRequest,
    ) -> Result<GetTypeRegionSummariesResponse> {
        let type_id = request.type_id;
        let (region_ids, truncated) = normalize_region_ids(&request.region_ids);
        let mut found: HashMap<u32, TypeRegionSummary> = HashMap::new();
        let mut cold = Vec::new();
        {
            // Read the cached rows in place: no copy of a region's summary per call.
            let cache = self.region_summaries.read().await;
            for region_id in &region_ids {
                match cache.get(region_id) {
                    Some(rows) => {
                        if let Some(row) = type_row_in_region(*region_id, rows, type_id) {
                            found.insert(*region_id, row);
                        }
                    }
                    None => cold.push(*region_id),
                }
            }
        }
        for region_id in cold {
            // The same read GetRegionBest makes, which also caches the region for later calls.
            let rows = self.get_region_summary(region_id).await?;
            if let Some(row) = type_row_in_region(region_id, &rows, type_id) {
                found.insert(region_id, row);
            }
        }
        Ok(GetTypeRegionSummariesResponse {
            type_id,
            regions: region_ids.iter().filter_map(|region_id| found.remove(region_id)).collect(),
            truncated,
        })
    }
}
