use anyhow::{Context, Result, anyhow};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tracing::{info, warn};

use crate::config::RpcConfig;
use crate::state::MarketRuntime;

mod string_i64 {
    use serde::de::Error as _;
    use serde::{Deserialize, Deserializer};

    pub fn deserialize<'de, D>(deserializer: D) -> Result<i64, D::Error>
    where
        D: Deserializer<'de>,
    {
        let value = serde_json::Value::deserialize(deserializer)?;
        match value {
            serde_json::Value::String(text) => text
                .parse::<i64>()
                .map_err(|error| D::Error::custom(format!("invalid i64 string: {error}"))),
            serde_json::Value::Number(number) => number
                .as_i64()
                .ok_or_else(|| D::Error::custom("invalid i64 number")),
            _ => Err(D::Error::custom("expected string or number for i64 value")),
        }
    }
}

#[derive(Debug, Deserialize)]
struct RpcRequest {
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Debug, Serialize)]
struct RpcResponse {
    id: Value,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RegionParams {
    region_id: u32,
}

#[derive(Debug, Deserialize)]
struct SystemParams {
    solar_system_id: u32,
}

#[derive(Debug, Deserialize)]
struct StationParams {
    station_id: u64,
}

#[derive(Debug, Deserialize)]
struct OrdersParams {
    region_id: u32,
    type_id: u32,
}

#[derive(Debug, Deserialize)]
struct HistoryParams {
    type_id: u32,
}

#[derive(Debug, Deserialize)]
struct ManyHistoriesParams {
    type_ids: Vec<u32>,
}

#[derive(Debug, Deserialize)]
struct OwnerOrdersParams {
    owner_id: u64,
    #[serde(default)]
    is_corp: bool,
}

#[derive(Debug, Deserialize)]
struct CancelParams {
    #[serde(deserialize_with = "string_i64::deserialize")]
    order_id: i64,
}

#[derive(Debug, Deserialize)]
struct RebuildParams {
    region_id: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct OrderEventsParams {
    #[serde(default)]
    #[serde(deserialize_with = "string_i64::deserialize")]
    after_event_id: i64,
    #[serde(default)]
    event_type: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

/// Internal daemon callers may supply a deterministic point-in-time when
/// driving durable expiry in tests. Game clients never reach this RPC.
#[derive(Debug, Deserialize, Default)]
struct SweepExpiredOrdersParams {
    #[serde(default)]
    as_of: Option<String>,
}

pub async fn serve(
    runtime: MarketRuntime,
    config: RpcConfig,
    shutdown: tokio::sync::watch::Receiver<bool>,
) -> Result<()> {
    let address = format!("{}:{}", config.host, config.port);
    let listener = TcpListener::bind(&address)
        .await
        .with_context(|| format!("failed to bind market RPC listener on {address}"))?;
    info!("market RPC listening on tcp://{}", address);

    let mut clients = tokio::task::JoinSet::new();
    loop {
        let (stream, peer) = tokio::select! {
            _ = crate::shutdown::requested(shutdown.clone()) => return Ok(()),
            Some(_) = clients.join_next(), if !clients.is_empty() => continue,
            accepted = listener.accept() => accepted?,
        };
        let runtime = runtime.clone();
        // Dropping this JoinSet on shutdown cancels idle connections. Each
        // connection in turn cancels its request futures; blocking DB writes
        // keep their own fenced connection alive until their work finishes.
        clients.spawn(async move {
            if let Err(error) = handle_connection(runtime, stream).await {
                warn!(
                    "market RPC client {} disconnected with error: {}",
                    peer, error
                );
            }
        });
    }
}

async fn handle_connection(runtime: MarketRuntime, stream: TcpStream) -> Result<()> {
    let peer = stream.peer_addr().ok();
    let (reader, writer) = stream.into_split();
    let mut reader = BufReader::new(reader);
    let writer = Arc::new(Mutex::new(writer));
    let mut line = String::new();
    let mut requests = tokio::task::JoinSet::new();

    loop {
        while requests.try_join_next().is_some() {}
        line.clear();
        // read_line is not cancellation safe: do not select completed requests
        // against a partially received frame. The parent JoinSet cancels this
        // entire connection only when it is closing anyway.
        let bytes_read = reader.read_line(&mut line).await?;
        if bytes_read == 0 {
            break;
        }

        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let payload = trimmed.to_string();
        let runtime = runtime.clone();
        let writer = writer.clone();
        requests.spawn(async move {
            let response = match serde_json::from_str::<RpcRequest>(&payload) {
                Ok(request) => {
                    match dispatch_request(runtime, &request.method, request.params).await {
                        Ok(result) => RpcResponse {
                            id: request.id,
                            ok: true,
                            result: Some(result),
                            error: None,
                        },
                        Err(error) => RpcResponse {
                            id: request.id,
                            ok: false,
                            result: None,
                            error: Some(error.to_string()),
                        },
                    }
                }
                Err(error) => RpcResponse {
                    id: Value::Null,
                    ok: false,
                    result: None,
                    error: Some(format!("invalid RPC request: {error}")),
                },
            };

            match serde_json::to_vec(&response) {
                Ok(encoded) => {
                    let mut writer = writer.lock().await;
                    if let Err(error) = writer.write_all(&encoded).await {
                        warn!("market RPC response write failed: {}", error);
                        return;
                    }
                    if let Err(error) = writer.write_all(b"\n").await {
                        warn!("market RPC response newline write failed: {}", error);
                    }
                }
                Err(error) => {
                    warn!("market RPC response encode failed: {}", error);
                }
            }
        });
    }

    if let Some(peer) = peer {
        info!("market RPC connection closed for {}", peer);
    }

    Ok(())
}

async fn dispatch_request(runtime: MarketRuntime, method: &str, params: Value) -> Result<Value> {
    match method {
        "StartupCheck" => Ok(Value::Null),
        "Health" => Ok(json!({
          "status": "ok",
          "started_at": runtime.started_at,
          "database_path": runtime.database_path.to_string_lossy(),
          "capabilities": ["idempotent-fill-v1", "native-station-metadata-v1", "seed-reserve-floor-v1"],
        })),
        "GetManifest" => Ok(serde_json::to_value(&*runtime.manifest)?),
        "GetDiagnostics" => Ok(serde_json::to_value(runtime.diagnostics().await?)?),
        "GetRegionBest" => {
            let params = serde_json::from_value::<RegionParams>(params)?;
            Ok(serde_json::to_value(
                runtime.get_region_summary(params.region_id).await?,
            )?)
        }
        "GetSystemAsks" => {
            let params = serde_json::from_value::<SystemParams>(params)?;
            Ok(serde_json::to_value(
                runtime.get_system_summary(params.solar_system_id).await?,
            )?)
        }
        "GetStationAsks" => {
            let params = serde_json::from_value::<StationParams>(params)?;
            Ok(serde_json::to_value(
                runtime.get_station_summary(params.station_id).await?,
            )?)
        }
        "GetOrders" => {
            let params = serde_json::from_value::<OrdersParams>(params)?;
            Ok(serde_json::to_value(
                runtime
                    .get_order_book(params.region_id, params.type_id)
                    .await?,
            )?)
        }
        "GetOldPriceHistory" | "GetNewPriceHistory" | "GetHistory" => {
            let params = serde_json::from_value::<HistoryParams>(params)?;
            Ok(serde_json::to_value(
                runtime.get_history(params.type_id).await?,
            )?)
        }
        "GetHistories" => {
            let params = serde_json::from_value::<ManyHistoriesParams>(params)?;
            Ok(serde_json::to_value(
                runtime.get_histories(params.type_ids).await?,
            )?)
        }
        "GetOwnerOrders" | "GetCharOrders" | "GetCorporationOrders" => {
            let mut parsed = serde_json::from_value::<OwnerOrdersParams>(params)?;
            if method == "GetCorporationOrders" {
                parsed.is_corp = true;
            }
            if method == "GetCharOrders" {
                parsed.is_corp = false;
            }
            Ok(serde_json::to_value(
                runtime
                    .get_owner_orders(parsed.owner_id, parsed.is_corp)
                    .await?,
            )?)
        }
        "GetOrder" => {
            let params = serde_json::from_value::<CancelParams>(params)?;
            Ok(serde_json::to_value(
                runtime.get_order(params.order_id).await?,
            )?)
        }
        "PlaceOrder" | "PlaceBuyOrder" | "PlaceSellOrder" => Ok(serde_json::to_value(
            runtime.place_order(serde_json::from_value(params)?).await?,
        )?),
        "ModifyOrder" => Ok(serde_json::to_value(
            runtime
                .modify_order(serde_json::from_value::<market_common::ModifyOrderRequest>(
                    params,
                )?)
                .await?,
        )?),
        "CancelOrder" => {
            let params = serde_json::from_value::<CancelParams>(params)?;
            Ok(serde_json::to_value(
                runtime.cancel_order(params.order_id).await?,
            )?)
        }
        "CancelStationOrders" => {
            let params = serde_json::from_value::<StationParams>(params)?;
            Ok(serde_json::to_value(
                runtime.cancel_station_orders(params.station_id).await?,
            )?)
        }
        "FillOrder" => Ok(serde_json::to_value(
            runtime
                .fill_order(serde_json::from_value::<market_common::FillOrderRequest>(
                    params,
                )?)
                .await?,
        )?),
        "AdjustSeedStock" => Ok(serde_json::to_value(
            runtime
                .adjust_seed_stock(serde_json::from_value(params)?)
                .await?,
        )?),
        "AdjustSeedStocks" => Ok(serde_json::to_value(
            runtime
                .adjust_seed_stocks(serde_json::from_value(params)?)
                .await?,
        )?),
        "ReplaceSeedBuyOrders" => Ok(serde_json::to_value(
            runtime
                .replace_seed_buy_orders(serde_json::from_value(params)?)
                .await?,
        )?),
        "AdjustSeedBuyOrders" => Ok(serde_json::to_value(
            runtime
                .adjust_seed_buy_orders(serde_json::from_value(params)?)
                .await?,
        )?),
        "HoldSeedBuyOrders" => Ok(serde_json::to_value(
            runtime
                .hold_seed_buy_orders(serde_json::from_value(params)?)
                .await?,
        )?),
        "GetSeedBuyOrders" => Ok(serde_json::to_value(
            runtime
                .get_seed_buy_orders(serde_json::from_value(params)?)
                .await?,
        )?),
        "ListSeedBuyOrders" => Ok(serde_json::to_value(
            runtime
                .list_seed_buy_orders(serde_json::from_value(params)?)
                .await?,
        )?),
        "GetSeedBuyHoldState" => Ok(serde_json::to_value(runtime.get_seed_buy_hold_state().await?)?),
        // #531 polish item 5: one region's top spreads and most stocked items for the LU Monitor (read-only).
        "GetRegionPulse" => Ok(serde_json::to_value(
            runtime
                .get_region_pulse(serde_json::from_value::<crate::state::GetRegionPulseRequest>(params)?)
                .await?,
        )?),
        // #531 M3: one item's best sell and buy per region for the LU Monitor (read-only).
        "GetTypeRegionSummaries" => Ok(serde_json::to_value(
            runtime
                .get_type_region_summaries(serde_json::from_value::<crate::state::GetTypeRegionSummariesRequest>(params)?)
                .await?,
        )?),
        // b26 L5: one station's open rows for the LU Monitor (read-only).
        "ListStationOrders" => Ok(serde_json::to_value(
            runtime
                .list_station_orders(serde_json::from_value::<crate::state::ListStationOrdersRequest>(params)?)
                .await?,
        )?),
        "GetBestMarketOrders" => Ok(serde_json::to_value(
            runtime
                .get_best_market_orders(serde_json::from_value(params)?)
                .await?,
        )?),
        "ListPhantomSeedBuyStations" => Ok(serde_json::to_value(
            runtime
                .list_phantom_seed_buy_stations(serde_json::from_value(params)?)
                .await?,
        )?),
        // LU one-station-per-system: the one-time move of seed rows onto each system's main station.
        "ConsolidateStations" => Ok(serde_json::to_value(
            runtime
                .consolidate_stations(serde_json::from_value(params)?)
                .await?,
        )?),
        // LU (Standard Market seal): fold the WAL into the main file before a copy is stopped.
        "CheckpointWal" => Ok(runtime.checkpoint_wal().await?),
        "GetSeedStocks" => Ok(serde_json::to_value(
            runtime
                .get_seed_stocks(serde_json::from_value(params)?)
                .await?,
        )?),
        "ListSeedStocks" => Ok(serde_json::to_value(
            runtime
                .list_seed_stocks(serde_json::from_value(params)?)
                .await?,
        )?),
        "RecordTrade" => Ok(serde_json::to_value(
            runtime
                .record_trade(serde_json::from_value::<market_common::RecordTradeRequest>(
                    params,
                )?)
                .await?,
        )?),
        "SweepExpiredOrders" => {
            let params = serde_json::from_value::<SweepExpiredOrdersParams>(params)?;
            let result = match params.as_of {
                Some(value) => {
                    let as_of = OffsetDateTime::parse(&value, &Rfc3339).with_context(|| {
                        format!("invalid market expiry as_of timestamp: {value}")
                    })?;
                    runtime.sweep_expired_orders_at(as_of).await?
                }
                None => runtime.sweep_expired_orders().await?,
            };
            Ok(serde_json::to_value(result)?)
        }
        "GetOrderEvents" => {
            let params = serde_json::from_value::<OrderEventsParams>(params)?;
            Ok(serde_json::to_value(
                runtime
                    .get_order_events(
                        params.after_event_id,
                        params.event_type,
                        params.limit.unwrap_or(100),
                    )
                    .await?,
            )?)
        }
        "RebuildRegionSummaries" => {
            let params = serde_json::from_value::<RebuildParams>(params)?;
            Ok(serde_json::to_value(
                runtime.rebuild_region_summaries(params.region_id).await?,
            )?)
        }
        other => Err(anyhow!("unsupported market RPC method: {other}")),
    }
}
