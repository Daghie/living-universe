// #531 polish item 5: the region pulse lists, from summary rows.
use super::*;
use super::region_pulse::{pulse_from_rows, MAXIMUM_PULSE_ROWS};

fn row(type_id: u32, ask: Option<f64>, ask_qty: u64, bid: Option<f64>, bid_qty: u64) -> SummaryRow {
    SummaryRow {
        type_id,
        best_ask_price: ask,
        total_ask_quantity: ask_qty,
        best_ask_station_id: ask.map(|_| 60_000_001),
        best_bid_price: bid,
        total_bid_quantity: bid_qty,
        best_bid_station_id: bid.map(|_| 60_000_001),
    }
}

#[test]
fn spreads_rank_widest_first_and_skip_one_sided_or_crossed_rows() {
    let rows = vec![
        row(34, Some(10.0), 100, Some(9.0), 50),   // 10 %
        row(35, Some(10.0), 100, Some(5.0), 50),   // 50 %
        row(36, Some(10.0), 100, None, 0),         // sell only
        row(37, Some(8.0), 100, Some(9.0), 50),    // crossed: bid above ask
        row(38, Some(100.0), 1, Some(1.0), 0),     // no buy quantity
    ];
    let pulse = pulse_from_rows(1, &rows, 10);
    assert_eq!(pulse.top_spreads.iter().map(|row| row.type_id).collect::<Vec<_>>(), vec![35, 34]);
    assert!((pulse.top_spreads[0].spread_percent - 50.0).abs() < 1e-9);
    assert_eq!(pulse.items_traded, 5);
}

#[test]
fn most_stocked_ranks_by_value_at_the_best_sell() {
    let rows = vec![
        row(34, Some(5.0), 1_000, None, 0),       // 5,000
        row(35, Some(1_000.0), 10, None, 0),      // 10,000
        row(36, None, 0, Some(3.0), 9),           // buy only: not stock
    ];
    let pulse = pulse_from_rows(1, &rows, 10);
    assert_eq!(pulse.most_stocked.iter().map(|row| row.type_id).collect::<Vec<_>>(), vec![35, 34]);
    assert!((pulse.most_stocked[0].ask_value - 10_000.0).abs() < 1e-9);
}

#[test]
fn the_lists_are_capped() {
    let rows: Vec<SummaryRow> = (1..=50).map(|id| row(id, Some(10.0 + id as f64), 10, Some(1.0), 10)).collect();
    let pulse = pulse_from_rows(1, &rows, 500);
    assert_eq!(pulse.top_spreads.len(), MAXIMUM_PULSE_ROWS);
    assert_eq!(pulse.most_stocked.len(), MAXIMUM_PULSE_ROWS);
    assert_eq!(pulse_from_rows(1, &rows, 0).top_spreads.len(), 1);
}
