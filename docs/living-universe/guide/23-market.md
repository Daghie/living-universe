# Market

How the LU market is stocked, how factions use it, and what is switched off.

For files and code, see the [technical page](../technical/23-market.md).

## How it plays

**One normal market.** NPC stock, player orders and faction orders share the same regional buy and sell books. The lowest asks and highest bids come first, and stock is finite. Your market window works as usual.

**A new world's opening stock.** A freshly created economy gets local pricing and an opening supply. Existing worlds keep what they recorded. Since 17 Dec 2026 a new world's market is left exactly as installed: LU adds no opening stock or starter shop to it.

**Starter shops.** There are two: **Jita IV - Moon 4** and **New Caldari IV - Moon 1**. They sell a chosen set of ships, equipment, ammo, blueprint originals, datacores and decryptors, at fixed prices.
- **Refills are on by default (since b35).** Before that these were one-time piles: once something sold out, it was gone. With NPC restock on (`livingEconomyNpcRestockEnabled`, on by default since b35; added in bundle 22), a sold-down NPC line (starter shops, skillbooks and other NPC stock, never faction production) is refilled to its starting amount once every 48 hours. The refill price is always worse for you than any player or faction offer and the phantom bid ceiling (each plus 5%), never below 0.8 times the normal price, and a line is skipped if that would be more than twice normal.
- Tech 2 equipment is available, but blueprints for Tech 2 products are not.
- Blueprints cost 10× the product's reference price, at least 1,000 ISK, with 20 of each type.
- Each station has 23 datacore types at 5,000 each, and 8 decryptor types at 200 each.

**Ordinary shelves.** Supply, reserve, border, hub and factory stations get opening mineral stock. Local prices depend on scarcity, distance from suppliers and security. Starter shop prices are exempt from this.

**Factions buying from you.** Empire industrial corporations post funded buy orders for minerals, refined ice products, ore, raw ice, salvage and scrap when local stock leaves a shortage.
- An ordinary shortage must reach 15% of the target. Priority production shortages can qualify sooner.
- They bid just above the best other bid, or 18% under the best ask, and never above 98% of the ask. They also never go above LU's reference price for the item, unless an NPC shop line or a faction sell order in the region is dearer: then up to 98% of the cheapest of those (scarce regions). Urgent bids below can add their capped premium on top. A player's buy or sell order priced far above the item's worth does not pull faction bids up with it.
- Urgent unmet demand can raise bids over 48 hours, using only existing cash.
- Pirates take part in the shipped settings (since bundle 30). With `livingEconomyPirateProcurementEnabled` on (on by default since bundle 30; it also needs station trading on), pirate factions post the same buy orders at their own stations, paid from their own wallet, under the same shortage, cash and cap rules, but with at most a quarter of the faction buy orders (60 of 240) and of the new or repriced orders per review (10 of 40); empire urgent (war) orders go first. They pay a low-sec premium, `livingEconomyPirateProcurementPremiumPercent` (default 10%), over what an empire bid would pay. Each review keeps the bid below 98% of the region's lowest sell price at that moment, NPC shop lines included. With no sell order in the region the bid is the full premium; an offer that appears later is caught at the region's next review, which withdraws the bid and posts it again lower. Pirate bids get no urgent (war) premium and no daily allowance. Pirate miners are not sent out by these bids. Turning the switch off withdraws open pirate bids and returns their money.
- The shipped settings leave bid expiry off, so a bid lasts about 10 years (3,650 days). If the owner turns expiry on, new bids last 30 days and are then posted again. Bids placed before the switch get 30 days plus 0 to 7 more days depending on the order, so they run out over a week and not all on one day (since bundle 24); money not spent comes back once. Bids are reviewed every 600 seconds.
- If the book has no bids and no asks, the bid price falls back to LU's reference price for the item.
- Priority (war) bids are not held to the 20% cash rule. They can use all spendable cash, up to their larger order cap (4 times the ordinary one).

So you can sell ore and minerals to faction buy orders.

**Skillbooks (since b20.2, installed 7 Nov 2026).** The LU market seed sells every skillbook that NPCs sell in real EVE, at the same stations and prices: 454 skillbook types, 73,041 sell offers at 1,887 NPC stations in 35 regions. The other 57 of the 511 skillbooks are not sold by NPCs, so they are not on the market. Like other seed stock, these offers are finite; they refill only with NPC restock on (see starter shops).

**Money and private goods.** Employers share their faction's money, and each faction gets a one-time 10 billion ISK opening grant. Faction warehouse stock is private and does not automatically appear for sale.

**Automatic faction shopping is on** (since bundle 26, while the living economy runs). In the shipped settings factions buy what their stations are short of from sell orders; selling surplus on their own is on too (since bundle 30), while the extended treasury rules stay off. Surplus selling lists datacores, minerals, ice products, moon materials and finished goods (since bundle 30; the server owner can narrow it with `livingEconomyFactionSurplusCategories`). Each faction starts with 50 million ISK of trading capital and gets a daily allowance of 5 million ISK. Missed days do not add up. Remote purchases need a real hauler, high-sec routes of at most 12 jumps and no war on the parties checked, and goods only count when the hauler gets home.

**With faction trading on** (since b21, installed 7 Nov 2026; on in the shipped settings since bundle 26):
- **Price limit:** a faction pays at most 1.5 times its own valuation of a good, and never more than the local price at the destination.
- **Starter shops are protected:** when a faction buys from a starter shop, it leaves players at least a quarter of the original pile (for example 6 of 24). Since bundle 24 the market program holds that quarter itself, so a player buying at the same moment cannot push the pile under it. This needs the market program rebuilt after the update; with an older one the check is made just before the purchase and can still leave less, and the server log says so once.
- **No single supplier:** from a faction's fourth purchase on, one station may supply at most a third of that faction's purchase value. Larger buys are cut down or skipped.
- **Routes are checked before paying:** a purchase is only made if the hauler may fly both the trip out and the trip home through its faction's own space. Otherwise nothing is bought and no money is held.
- **Stuck pickups are refunded once:** a pickup with no progress for 30 minutes is cancelled; a purchase that never starts is refunded after 2 hours. Time the server is down does not count.
- **Stuck fills finish (LU 261204.1):** a faction buy or sell that had stopped part-way because its save kept losing the short save wait now settles. Before, such a fill could retry every 2 seconds for hours (the owner's world had 58 stuck buys on 4 Dec). The fill's saved record is written first, so a retry at the same state is recognised as already saved instead of being written again.
- **Paid haulers (on by default):** with `livingEconomyMarketFreightFeesEnabled` on, a faction pays a freight fee each time its hauler brings home goods it bought at another station: 50,000 ISK plus 5 ISK per m3 of cargo per jump of the trip home. The ISK leaves the game; nobody receives it. A trip pays at most 5% of what it delivers, and a faction pays at most 0.25% of its spendable cash a day in freight (after that, trips run free that day). A trip refunded before the purchase, or a hauler lost on the way, pays nothing. Pirate factions pay no freight fee. The Monitor's market data lists each faction's freight total and its latest trips.
- **Factions fill your buy orders:** with surplus sales also on, a faction sells its surplus into a player's buy order at the same station if your price is at least what it would ask. Best price first, then the oldest order. You receive the goods as normal, and the faction pays the sales tax.
- **No overpriced surplus:** a faction does not list surplus when the price would be more than twice the normal price.
- **No surplus under a buy order** (since bundle 24): a faction surplus sell order lists and reprices at least 2% above the best player or faction buy order in the region, so it cannot be bought and sold straight into that buy order. One already under a buy order is replaced at the next review. If that would put it above twice the normal price, nothing is listed and an older order under that bid is withdrawn. Only buy orders worth at least 1 million ISK (and 5% of the sell order) count; phantom buy orders do not count.
- **Switching surplus selling off clears the shelves** (since bundle 24): the open surplus sell orders come off the market, up to 32 per pass, free. Unsold goods go back into faction stock; the listing fee already paid is not refunded.
- **Older sell rule is off** (since b21.y, installed 8 Nov 2026): the earlier rule that let factions list their mineral and goods surplus as new sell orders now has its own switch, `livingEconomyFactionLegacySurplusSalesEnabled`, off by default. If it is turned on, it follows the same twice-normal price limit and 1% fee cap as surplus listings, waits 24 hours before relisting a cancelled offer, and it shares the faction's daily broker budget below.
- **One daily broker budget** (since bundle 22, installed 9 Nov 2026): every faction listing (surplus, repricing, relisting and the older rule) shares one daily broker-fee budget per faction, 0.25% of its spendable cash at its first listing of the day (`livingEconomyFactionSellDailyBrokerBudgetPercent`). A listing that fails after its fee was paid still counts.
- **Datacores for players** (since bundle 22, installed 9 Nov 2026): factions make 10 times as many datacores (`livingEconomyDatacoreSupplyMultiplier`; 6 times before 6 Dec 2026), and after their own invention needs they set aside up to 7 days of supply as a sale pile, weighted towards Quantum Physics and Hydromagnetic Physics. Surplus selling is on and lists datacores, minerals, ice products, moon materials and finished goods by default (`livingEconomyFactionSurplusCategories`); the pile is offered like any other surplus.
- **Imports by hauler (on by default):** with `livingEconomyMarketImportsEnabled` on (it also needs station trading), an empire station that has been short of a good for 24 hours of server time (time with the server off does not count) may buy it in another region of its own high-sec space, at most 12 jumps away, and one of its own idle haulers brings it home. Offers in its own region always go first, the nearest regions are checked first, and at most a fifth of a faction's haulers are on such trips at once (4 across the whole world). Pirates do not import. Since bundle 29 the server only keeps that 24-hour count for shortages an import can actually serve, so the first imports come about a day after such a shortage starts, not days later.
- **Trade between empires (off by default):** with `livingEconomyCrossFactionTradeEnabled` on (it needs the imports above, and the other empire must have surplus for sale), an empire station short of a good for those 24 hours may also buy a friendly empire's faction surplus (Amarr with Caldari, Gallente with Minmatar) at one of that empire's 2 nearest bases, at most 12 jumps away, and fetch it with its own hauler through the two empires' high-sec only, with no escort. Pirates may still attack that hauler, and nobody comes to help it. Each faction keeps to 2 such trips at a time and a daily limit, and it never re-sells such goods from that station as surplus for 7 days.
- **Escorted low-sec pick-ups (on by default since bundle 30):** with `livingEconomyMarketEscortedRoutesEnabled` on, an empire faction may buy from a sell order at an NPC station in low-sec, at most 12 jumps away and never through null-sec. Its hauler waits at home for a wing of its own freight escort and flies out and back with it. It buys only when a wing is free, the faction has fewer than 2 such pick-ups open, the seller's system was not attacked in the last 30 minutes, no pick-up hauler was lost at that station in the last 24 hours, and the price (plus 1% per jump) is at most 1.1 times the faction's valuation. If no escort comes within 30 minutes the pick-up is called off and the money goes back once. A hauler killed after the purchase is a real loss, and its wreck holds the cargo like any LU hauler's.
- **Pirate pick-ups (off by default):** with `livingEconomyMarketPirateHaulersEnabled` on (it also needs the escorted pick-ups above), a pirate faction short of a good buys from a sell order and fetches it with its own hauler: inside its own null-sec home region without an escort, or at an NPC station in low-sec (at most 12 jumps) only with one of its own escort wings. The same limits as above apply (2 open pick-ups, price, attacked systems, 24-hour cool-off), it never buys at its own station, and all its pick-ups together spend at most 1% of its cash a day (`livingEconomyMarketPiratePickupDailyCashPercent`, 0 = none). Pirate wallets are never refilled. So you can sell to pirates by listing goods in their home region or nearby low-sec, and hunt their haulers there.
- **Build to order (off by default):** with `livingEconomyBuildToOrderEnabled` on, put a buy order for a T1 item (module, ammo, drone or T1 hull) at a faction factory station, priced at least 15% above what the faction's materials for it are worth, and the faction may build it and sell the units straight into your order. It uses only spare factory slots and materials already at that factory; its own replacements always come first. Each faction takes at most 3 such orders a day. The price is checked again when the units are ready: if you lowered it below that line, or cancelled the order, the units stay with the faction. A faction may also fill your order from its shelf before the job is done. While your order waits for a factory slot, the faction keeps one slot free for it. The Monitor lists these orders under Industry > Requests as "Built to order".
- **Trade wars switched off and on (1.0.2):** switching them off pauses the wars; switching them on again continues them with the same war chest.
- **Trade wars (on by default since b33):** with `livingEconomyTradeWarsEnabled` on (it also needs surplus sales, `livingEconomyFactionSurplusSalesEnabled`), when two empire factions keep fighting each other in a region (at least 2 fights between them there in a day), one of them may run a 7-day market campaign there: it sells up to 3 goods 3% under the enemy's faction sell orders and pays 15% more for up to 2 goods the enemy is buying. You can profit by supplying either side. Each faction runs at most one, its budget is 2% of its spendable cash, and it stops early when the budget is used, the fighting stops for two days or the faction's cash runs low; its cheap offers and premium buy orders are then withdrawn. Pirates do not run them. Since bundle 29 a war can also start from border tension: both empires keep armed patrols at the same low-sec border gate at two hourly checks within a day (never at a high-sec gate; `livingEconomyTradeWarBorderTensionEnabled` is on, but it matters only while trade wars themselves are on, which they are by default since b33, so a default install now runs both). After a campaign the same two empires rest 3 days before a new war can start.
- **Unsold surplus gets cheaper (off by default):** with `livingEconomyDeadStockMarkdownEnabled` on (it also needs surplus sales), a faction surplus sell order that sells nothing for 7 days is taken down and listed again about 10% cheaper, at most 5 times. It never goes under half the normal price, under what the faction paid for the goods, or under a standing buy order (times 1.02), and each relist pays its fee from the daily broker budget.
- **Fee cap:** the broker fee for one surplus listing is at most 1% of the faction's spendable cash (setting `livingEconomyFactionSurplusBrokerFeeCapPercent`). A larger listing is cut down, or not listed.

Station trading is on in the shipped settings (since bundle 26), though it only runs when the living economy (`livingEconomyEnabled`) is on, which the shipped play profile (`evejs.config.x-eve.json`) turns on; `config/xeve.json` alone leaves it off; imports and paid haulers ship on with it (since bundle 27); the other rules above that need another switch are off, except those marked on by default since bundle 30. For cheaper unsold surplus, turn on `livingEconomyDeadStockMarkdownEnabled` (surplus sales, `livingEconomyFactionSurplusSalesEnabled`, are on since bundle 30). In the owner's installed world faction trading is on again since 8 Nov 2026, with the older sell rule off. Every faction ISK and stock change now comes from a real market order. Since bundle 28 the server log also says when an imported good arrives home (`[MarketImports] arrived`), why an escorted pick-up was skipped (`[MarketEscort] skip`) and why a build-to-order bid was refused (`[BuildToOrder] refused`); since bundle 29 also when an escorted or pirate pick-up reaches the seller and gets home (`[MarketEscort] arrived`, `[MarketEscort] delivered`) and which player buy orders build to order ignores (`[BuildToOrder] ignored`).

**Phantom buy orders** (since b21, installed 7 Nov 2026). System-funded buy orders let players sell loot, ore, minerals, gas, ice and salvage at a fixed set of NPC stations (since bundle 22: regional hubs and the busiest systems first, at least 10 stations in every region, the same every restart), well below player prices, with daily caps (400 million ISK per character, 10 billion ISK for the world). A price falls as more of its row is sold. Datacore bids pay at most 0.75 times the datacore's base price. What they buy is destroyed. They are **on** in the shipped settings since bundle 26 (`phantomBidsEnabled`); the owner turned them on in his installed world on 8 Nov 2026. While off they buy nothing.

**Turning trading off** does not erase what is already under way. Existing orders, paid purchases and collection work still recover.

**Opening stock.** A new world puts its opening mineral stock at up to five busy stations in every region, each in a different system: high-sec first, low-sec to fill up, never a null-sec seed station. Null-sec keeps its old opening stock. Existing worlds are not changed.

**NPC deliveries do not undercut a faction buy order** (since bundle 24). When the economy restocks an NPC shelf, the new price stays at least 2% above the highest faction buy order (empire or pirate) for that item in the region, so the delivery cannot be bought and sold straight into that order. Player buy orders and phantom buy orders are not part of this rule, and fixed starter-shop prices are not changed.

**A quarter is left for players.** Factions never buy the last quarter of any NPC seed sell pile, and never a pile that started with 1 unit. Player and faction orders have no such reserve. Since bundle 28, piles already down to that quarter no longer stop a faction buying from a dearer pile that still has stock; before, eight such piles could hide every other offer.

**Phantom buy orders after a world-only restore** (since bundle 24). If a world is started or restored on a market kept from a later run, stations used to stay without phantom buy orders for good. Now such a station starts a fresh round and gets its orders back; nothing is paid twice. It is still right to restore the world and the market together.

**Phantom buy orders follow the market (on by default since bundle 26).** While on, a phantom buy order stays 5% under the best player or faction buy and sell price for that item in its region. Far below its own price it is withdrawn until its next re-roll. Since bundle 26 a phantom order follows within seconds when a player or faction order expires or is cancelled: a bid that order held down rises again, and a bid that is now above the next-best bid drops under it (before, this waited for the next price check, up to 6 hours).

**Selling many items at once.** The multi-sell window saves the whole list once instead of once per item, so a sale of dozens of items no longer freezes the client for several seconds.

## Installing and the market seed

A new world can start from **LU Standard Market v4-fresh** (once the owner has sealed it; until then v3 below is the latest): a clean market built from scratch with no history of anyone's game. It has the same skillbook shelves (73,212 sell lines), the Upwell core and Planetary Interaction command center lines at every regional hub, and no starter-shop stock in the file: a new world records its starter shops when it is first created. It also opens with **minerals (Tritanium to Morphite) already on the shelves of 783 stations**, a wider spread than the "opening supply" rule below would give a brand-new world, because the file was built that way and a new world only adds what is missing.

Every LU install or market reset uses the latest **LU Standard Market** version. Until v4-fresh is sealed that is v3: the v1 market (stock only, 78,230 sell lines including 73,041 skillbooks) plus Upwell Quantum Cores and Planetary Interaction command centers for sale at every regional hub. See [install and updates](71-install-and-updates.md#the-market-rule).

## Compared with real EVE

**Same**
- Regional buy and sell books, with goods held at named stations.
- Money, fees, tax, order sizes and remaining stock.
- A remote purchase may need hauling.

**Different**
- LU adds faction buying, private faction warehouses and optional faction shopping.
- Opening stock, starting money and starter shops are set by LU's rules.
- Local prices come from fixed references and stock rules, not from live game prices.

**Missing**
- No live price feed from the real game.
- No model of a mostly player-made economy, or of human speculation.

## Numbers

| What | Value |
| --- | --- |
| Faction buy orders open | 240, up to 40 changes per review |
| Shortage needed to bid | 15% of target |
| Value per faction bid | 100 million ISK regional, 25 million per other station, ×4 for priority, and at most 20% of spendable cash on ordinary bids |
| Priority bid premium | up to 150% of the reference, over 48 hours |
| Bid lifetime | about 10 years in the shipped settings; 30 days if expiry is on |
| Bid review | every 600 seconds |
| Trading, if on | 50 million ISK capital, 5 million ISK a day |
| Opening grant | 10 billion ISK per faction, once |
| NPC station fees | broker 1.5%, sales tax 3.6% at max skills |
| Local price change | freight 1.5% per jump up to 12%, low-sec +5%, null-sec +10% |
| Price limits | 80% to 200% of the reference |
| Repricing | 8 rows per economy check, changes under 3% skipped |
| Faction price limit, if trading is on | 1.5 times its valuation, at most the local price |
| Starter-shop reserve | a quarter of the original pile is left for players |
| One supplier's share | at most a third of a faction's purchase value, from its 4th purchase |
| Stuck pickup refund | 30 minutes without progress; 2 hours if never started |
| Surplus price ceiling | twice the normal price |
| Surplus fee cap | 1% of the faction's spendable cash |
| Skillbooks for sale | 454 types, 73,041 offers, 1,887 NPC stations, 35 regions (b20.2 install count) |

## Known gaps

- **Selling into a gone faction bid:** if a faction buy order is no longer active when you sell into it, nothing is sold, your items stay where they were, and you get the message "That NPC buy order is no longer active. Nothing was sold; your items were not moved." (since bundle 22, installed 9 Nov 2026)
- **Starter-shop reserve needs the rebuilt market program:** with a market program from before bundle 24, a player buying at the same moment as a faction can still leave less than the quarter reserve.
- **Sold-out shelves stay empty unless NPC restock is on.** A depleted shelf stops offering the item; with restock on it comes back after up to 48 hours.
- **New worlds have no starter shop (since 17 Dec 2026).** Any market seed is left as installed; worlds made earlier keep their shop. Actual installs were not inspected.
- **Odd ammo prices.** Tech level adds no price premium, so the fixed shop lists Antimatter Charge S at 22.65 ISK and Void S at 12.72 ISK. This follows the pricing rules.
- **Margin reports:** manufactured and mined stock has zero cash cost, so margins are not full industrial profit.
- **Turnover summary:** it covers faction-side value and is incomplete, so it is not total market volume.

## Not confirmed

**Unverified:** current prices, daily volume and long-run balance, what the client shows, and what is actually in any installed market. No market database was opened for this page. The skillbook counts are the installer's report for b20.2, not re-counted here. Second-pass tests ran on 6 Nov 2026 on the code under test, as documentation evidence only. The pricing and shop-snapshot tests passed, but none covers the starter shops.

## See also

- [Mining](21-mining.md)
- [Industry](20-industry.md)
- [Hauling and logistics](22-hauling-and-logistics.md)
- [Real EVE primer](00-EVE-Online-primer.md)
