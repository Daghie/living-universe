// #531 polish item 5 (owner 17 Nov): GetRegionPulse, read-only. One region's market at a glance for
// the LU Monitor: the items with the widest spread between best sell and best buy, and the items
// with the most stock for sale by value at the best sell price.
//
// It reads the region's cached summary (the rows GetRegionBest gives the client), so a warm region
// costs one pass over its cached rows and a cold one the same single summary query GetRegionBest
// makes. At most MAXIMUM_PULSE_ROWS rows per list; nothing is written.
use super::*;
use serde::{Deserialize, Serialize};

pub(super) const MAXIMUM_PULSE_ROWS: usize = 20;
pub(super) const DEFAULT_PULSE_ROWS: usize = 10;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GetRegionPulseRequest {
    pub region_id: u32,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PulseSpreadRow {
    pub type_id: u32,
    pub best_ask_price: f64,
    pub best_bid_price: f64,
    /// (ask - bid) / ask x 100.
    pub spread_percent: f64,
    pub total_ask_quantity: u64,
    pub total_bid_quantity: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PulseStockRow {
    pub type_id: u32,
    pub best_ask_price: f64,
    pub total_ask_quantity: u64,
    /// best_ask_price x total_ask_quantity: the stock's value at the best sell price.
    pub ask_value: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GetRegionPulseResponse {
    pub region_id: u32,
    pub items_traded: usize,
    pub top_spreads: Vec<PulseSpreadRow>,
    pub most_stocked: Vec<PulseStockRow>,
}

/// The two lists from one region's summary rows.
pub(super) fn pulse_from_rows(region_id: u32, rows: &[SummaryRow], limit: usize) -> GetRegionPulseResponse {
    let limit = limit.clamp(1, MAXIMUM_PULSE_ROWS);
    let mut spreads: Vec<PulseSpreadRow> = rows
        .iter()
        .filter_map(|row| match (row.best_ask_price, row.best_bid_price) {
            (Some(ask), Some(bid)) if ask > 0.0 && bid > 0.0 && ask > bid
                && row.total_ask_quantity > 0 && row.total_bid_quantity > 0 => Some(PulseSpreadRow {
                type_id: row.type_id,
                best_ask_price: ask,
                best_bid_price: bid,
                spread_percent: (ask - bid) / ask * 100.0,
                total_ask_quantity: row.total_ask_quantity,
                total_bid_quantity: row.total_bid_quantity,
            }),
            _ => None,
        })
        .collect();
    spreads.sort_by(|left, right| {
        right
            .spread_percent
            .partial_cmp(&left.spread_percent)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(left.type_id.cmp(&right.type_id))
    });
    spreads.truncate(limit);
    let mut stocked: Vec<PulseStockRow> = rows
        .iter()
        .filter_map(|row| match row.best_ask_price {
            Some(ask) if ask > 0.0 && row.total_ask_quantity > 0 => Some(PulseStockRow {
                type_id: row.type_id,
                best_ask_price: ask,
                total_ask_quantity: row.total_ask_quantity,
                ask_value: ask * row.total_ask_quantity as f64,
            }),
            _ => None,
        })
        .collect();
    stocked.sort_by(|left, right| {
        right
            .ask_value
            .partial_cmp(&left.ask_value)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then(left.type_id.cmp(&right.type_id))
    });
    stocked.truncate(limit);
    GetRegionPulseResponse {
        region_id,
        items_traded: rows
            .iter()
            .filter(|row| row.best_ask_price.is_some() || row.best_bid_price.is_some())
            .count(),
        top_spreads: spreads,
        most_stocked: stocked,
    }
}

impl MarketRuntime {
    pub async fn get_region_pulse(&self, request: GetRegionPulseRequest) -> Result<GetRegionPulseResponse> {
        let limit = request
            .limit
            .map(|value| value as usize)
            .unwrap_or(DEFAULT_PULSE_ROWS);
        {
            // A warm region: read the cached rows in place.
            let cache = self.region_summaries.read().await;
            if let Some(rows) = cache.get(&request.region_id) {
                return Ok(pulse_from_rows(request.region_id, rows, limit));
            }
        }
        // A cold one: the same read GetRegionBest makes, which also caches it.
        let rows = self.get_region_summary(request.region_id).await?;
        Ok(pulse_from_rows(request.region_id, &rows, limit))
    }
}
