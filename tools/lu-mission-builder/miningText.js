"use strict";

// Mission builder v1 (#565), mining: the plain text of the LU mining missions, written for LU (nothing is
// copied from the stock mission text and no arc or storyline is named). Used only by buildMining.js, which
// bakes it into the committed catalog (server/src/_secondary/luMissions/generated/mining.json).
//
// One title per pack pocket (unique, 40); the rest is assembled from the ore, the amount, the rock count and
// the family (ore / ice / gas).

// Pack dungeon ID -> title. A title is never reused for another pocket. The text never claims anything about the
// pocket's scenery (it is the stock pocket, unchanged); it only states the ore, the amount and what the data shows.
const { bringsCruisers } = require("../../server/src/_secondary/luMissions/miningRats");

const POCKETS = Object.freeze({
  2449: "Starting Simple",
  2450: "Asteroid Catastrophe",
  2451: "Burnt Traces",
  2452: "Passing the ISK",
  2453: "Augumene Overflow",
  2454: "Mercium Experiments",
  2456: "Bountiful Banidine",
  2457: "Claimjumpers",
  2458: "Mercium Belt North",
  2459: "Mercium Belt East",
  2460: "Mercium Belt South",
  2461: "No Questions Asked",
  2462: "Down and Dirty",
  2463: "Lyavite Anomaly",
  2464: "Understanding Augumene",
  2465: "Quiet Mercium Field",
  2466: "Persistent Pests",
  2467: "Drone Distribution",
  2468: "Pile of Pithix",
  2469: "Round the Mountain",
  2470: "A Better World",
  2471: "Ours Now",
  2472: "Ours Now Again",
  2473: "Mother Lode",
  2475: "Cloud Harvest North",
  2476: "Cloud Harvest South",
  2478: "Ice Installation",
  2479: "Feeding the Giant",
  2480: "Arisite Envy",
  2481: "Not Gneiss at All",
  2482: "Gas Injections",
  2483: "Cheap Chills",
  2484: "Geodite and Gemology",
  2512: "Arisite Sample Run",
  2596: "Delivery Shortfall",
  2708: "Augumene for the Lab",
  2710: "Recall Ore Recovery",
  2726: "Robot Rock Cleanup",
  2732: "Polygypsum Sample",
  3117: "Frosty Pickings",
});

// mining stays samey on purpose, so each pocket gets its own story instead: what the agent
// says when offering it, on handing it in, and the line on screen when the pilot lands there.
const story = (offer, done, arrive) => Object.freeze({ offer, done, arrive });

const STORIES = Object.freeze({
  2449: story("Everybody starts somewhere. You are starting with a rock. It is a good rock, very patient, and it has never once shot at a new pilot.",
    "Look at you, a miner. Your certificate is in the post. We do not have a post.",
    "There is your rock. It has been waiting for someone like you."),
  2450: story("A huge asteroid has come down on one of our stations. Well, near it. Well, it was heading that way. Please turn it into ore before the insurance people see it.",
    "No asteroid, no claim form. Wonderful.",
    "That is the asteroid in question. Two rats seem to think they own it."),
  2451: story("A rock came out of a refinery fire with a crispy outside. Our chef says the ore inside is still good. Why the chef was consulted is under review.",
    "Lightly toasted and fully paid for. Thank you.",
    "Still smells faintly of barbecue out here."),
  2452: story("A client paid us in advance, we spent it, and now they would like the ore. This is what finance calls a timing difference.",
    "You have just saved the quarterly report. The finance team sends a single, restrained nod.",
    "Somewhere in these rocks is our finance team's dignity."),
  2453: story("The warehouse manager ordered augumene. Then forgot, and ordered it again. Then denied both. We still need the third order, which is the real one.",
    "Received, counted and counted again. Please do not tell the manager it arrived.",
    "One order of augumene, awaiting collection."),
  2454: story("Our scientists want mercium for an experiment. They will not say what it does. They did ask how far away you would like to be standing.",
    "The experiment is under way. If you hear a bang, you were never here.",
    "The scientists ask that you do not lick the sample."),
  2456: story("We found a rock so large that the survey crew named it, wrote it a poem and asked for a day off. Please mine it before they get attached.",
    "The survey crew is inconsolable. The accountants are delighted.",
    "Survey crew's note on the rock: 'Be gentle. Her name is Bettina.'"),
  2457: story("Another outfit says this claim is theirs. They have a flag on it. We have paperwork. Paperwork beats flag, provided the ore is already in our hangar.",
    "Possession is the whole of the law. Or close enough for this station.",
    "There is a very small flag out here. Feel free to ignore it."),
  2458: story("The north end of our mercium belt is ready. The north crew says it is far better than the east or south. They are wrong, but let them have this.",
    "The north crew has put up a plaque about it. Please do not encourage them.",
    "North belt. The finest belt, according to the north belt."),
  2459: story("The east end of our mercium belt is ready. The east crew would like it noted that the sun rises on their side first. There is no sunrise out there.",
    "East crew wins this week's trophy, which is a mug.",
    "East belt. Sunrise not included."),
  2460: story("The south end of our mercium belt is ready. The south crew has stopped competing with north and east and taken up knitting. The rocks remain.",
    "Full order. The south crew made you a scarf. It has three sleeves.",
    "South belt. Quiet, apart from the knitting."),
  2461: story("I need some banidine. You do not need to know why. My mother does not need to know at all. Good rates, short memory.",
    "Lovely. We have never met.",
    "If anyone asks, you are here for the view."),
  2462: story("A dirty job: dusty rocks, grimy ore, and a cargo hold that will never smell the same. Somebody has to do it and I have just had mine cleaned.",
    "Filthy work, clean money. Shower before you come into my office.",
    "Dust everywhere. You will be finding it for weeks."),
  2463: story("This post was abandoned. The records are blank, the last shift left their lunch, and the lyavite is still there. Probably nothing. Bring the lyavite.",
    "Good. Did you hear anything out there? No? Good.",
    "An empty mining post. The lights are still on."),
  2464: story("A professor wants to understand augumene. She has studied it for eleven years without seeing any. Let us end her suffering.",
    "She looked at it, said 'oh' and sat down. Science is complete.",
    "Eleven years of research, and it was parked here the whole time."),
  2465: story("A quiet mercium field. No claim disputes, no paperwork, no surprises. I am mentioning this because you look like you have had a week.",
    "Nothing went wrong. I am as surprised as you are.",
    "Nobody here but you and the rocks. Enjoy it."),
  2466: story("The drones are back. Last time they ate a survey probe and, somehow, the foreman's chair. Get the ore before they start on the furniture.",
    "Ore recovered. The chair remains missing.",
    "Those drones are looking at your seat."),
  2467: story("Rogue drones have found our belt and are helping themselves. It is a race, and they do not take lunch breaks. Neither do you, today.",
    "You beat a swarm of machines to a pile of rocks. Put that on your record.",
    "The drones are on their way, one little group after another. Mine fast."),
  2468: story("There is a fine deposit of pithix by an old mining station. There is also a drone cruiser sitting on it, which my scout described as 'a detail'.",
    "Pithix in, scout reprimanded. A good day.",
    "That 'detail' has friends coming. Deal with it, then dig."),
  2469: story("The claim is behind a mountain of a rock. In space, so it is not a mountain and there is no behind. My foreman drew the map. Do your best.",
    "You found it. The foreman is very smug about his map.",
    "Go round the mountain, says the map. There is no mountain."),
  2470: story("This augumene will help build a better world: schools, clinics and a modest yacht. Mostly the yacht. But think of the schools.",
    "The yacht thanks you. So, in principle, do the children.",
    "Every rock you mine is a plank on somebody's yacht."),
  2471: story("This pithix belonged to a rival outfit until very recently. Their claim lapsed at midnight. It is now ten seconds past. Off you go.",
    "Ours. Properly, legally, gloriously ours.",
    "Ours now."),
  2472: story("Remember that claim we took? We let ours lapse, they took it back, and theirs has just lapsed. Nobody tell the lawyers there is a pattern.",
    "Ours again. I have put a reminder in the calendar this time.",
    "Ours now. Again."),
  2473: story("The mother lode. Polygypsum, rich and fat. I have been sitting on this secret for a month and told only my barber, so hurry.",
    "Beautiful. My barber sends regards, which worries me.",
    "The mother lode. Try not to tell your barber."),
  2475: story("Our lab needs this gas for medical research. That is what the form says. Please do not ask why the lab throws so many parties.",
    "The lab is thrilled. You can hear them from here.",
    "The drones like this cloud too. Expect company every five minutes. Do not inhale."),
  2476: story("The lab's second cloud, for 'follow-up trials'. The first batch went so well that someone proposed marriage to a centrifuge.",
    "Second batch received. The centrifuge said yes.",
    "Same gas, same drones, every five minutes. Breathe through your ship."),
  2478: story("A man wants to build an ice installation. We told him ice melts. He says not in space, and that is why he is building it in space. We cannot fault this.",
    "He has his ice and a dream. We have his money.",
    "Drones are guarding the ice. Nobody knows what they want it for."),
  2479: story("We have a smelter that eats oeryl and complains when it does not get any. It is making a noise now. Please feed the giant.",
    "It has stopped growling. You may approach the smelter again.",
    "Somewhere behind you, a smelter is getting hungry."),
  2480: story("My brother-in-law has a green arisite rock. I want a bigger pile than his. This is a professional contract and nothing to do with the holidays.",
    "Magnificent. I shall invite him over and say nothing, loudly.",
    "I want that rock. All of it."),
  2481: story("It is not gneiss, it is not nice, and the Guristas are not nice about it either. The geologist who named this claim has been asked to stop.",
    "All in, and no geology puns. Thank you for your restraint.",
    "Guristas on the claim, and more where they came from. Very un-gneiss."),
  2482: story("A customer needs gamboge gas for what they call pain relief. They sounded extremely relaxed when they said it.",
    "Delivered. They say they cannot feel their invoices.",
    "A nice quiet cloud. If it starts telling you jokes, check your filters."),
  2483: story("Azure ice, going cheap. Cheap for us, that is. For you it is the same amount of drilling, only with less dignity.",
    "Cold, cheap and delivered. Just how accounting likes it.",
    "Cheap chills, as advertised."),
  2484: story("A geologist friend swears there is geodite out here with a sparkly middle. I have told her it is industrial feedstock. She has already named a shelf.",
    "She has put one piece on the shelf and will not give it back. I have deducted it from her birthday.",
    "Please keep an eye out for sparkly middles."),
  2512: story("Head office wants a sample of green arisite. A small one. Some mercenaries also want it, and they have brought considerably more than a sample bag.",
    "One sample, intact. Head office will look at it for four seconds.",
    "Mercenaries on site, with bigger ships a few minutes behind."),
  2596: story("We promised a delivery, then our hauler delivered it to himself. We need replacement augumene before the customer learns what 'in transit' meant.",
    "The customer will never know. The hauler now walks to work.",
    "The hauler's friends are hanging about. Small ships, big cheek."),
  2708: story("The lab needs augumene for an allergy study. Our researcher is allergic to augumene. She insists this makes her the ideal person to run it.",
    "She says thank you, between sneezes.",
    "Bless you, in advance."),
  2710: story("We sold a batch of ore, then found out our foreman had been storing his sandwiches in it. Recall. Replace. Do not discuss.",
    "Sandwich-free and delivered. The foreman has been given a lunchbox.",
    "Fresh ore, no sandwiches. Some Angels, though, and more if you dawdle."),
  2726: story("A mining robot here has gone on strike and sat down on the job. It wants a day off and a hat. We have neither, so you are doing its shift.",
    "Shift covered. The robot saw you working and is pretending not to care.",
    "A robot watches you work, judging your technique."),
  2732: story("The heiress wants polygypsum for a sculpture of her cat. The cat is not consulted, and neither is good taste. She pays on time.",
    "The sculpture will have four ears. She is very happy.",
    "Somewhere in this rock is a cat."),
  3117: story("Azure ice, the cold kind. That is all ice, says my assistant, who has not been paid to have opinions. Bring a coat.",
    "Frosty indeed. My assistant has been sent to sit in the freezer.",
    "Wrap up warm."),
});

const HOLD = Object.freeze({
  ore: "Bring it back to me here in your ship's cargo hold or ore hold, or drop it in your item hangar at this station.",
  ice: "Bring it back to me here in your ship's cargo hold or ice hold, or drop it in your item hangar at this station. You will need ice harvesters.",
  gas: "Bring it back to me here in your ship's cargo hold or gas hold, or drop it in your item hangar at this station. You will need gas harvesters.",
});

const SHIFT_NOTE = Object.freeze({
  up: " This is a deeper claim than the pocket usually gets, so expect more to carry.",
  down: " This is a light claim for the pocket, a smaller order than usual.",
});

function number(value) {
  return Number(value).toLocaleString("en-US");
}

function pocketTitle(dungeonID) {
  const title = POCKETS[dungeonID];
  if (!title) throw new Error(`miningText: no title for pack dungeon ${dungeonID}`);
  return title;
}

function pocketLine({ family, oreName, rocks }) {
  if (family === "gas") return rocks > 1 ? "Several gas clouds hang in the pocket." : "One dense gas cloud hangs in the pocket.";
  if (family === "ice") return rocks > 1 ? `${rocks} chunks of ${oreName} float in the pocket.` : `A single chunk of ${oreName} floats in the pocket.`;
  return rocks > 1 ? `${rocks} ${oreName} rocks are spread over the pocket.` : `A single ${oreName} rock holds the whole order.`;
}

// Title of a row: the pocket title; a shifted claim says so (unique per content ID).
function titleFor(dungeonID, shifted) {
  const title = pocketTitle(dungeonID);
  if (shifted === "up") return `${title} (Deep Claim)`;
  if (shifted === "down") return `${title} (Light Claim)`;
  return title;
}

function storyOf(dungeonID) {
  const story = STORIES[dungeonID];
  if (!story) throw new Error(`miningText: no story for pack dungeon ${dungeonID}`);
  return story;
}

// The on-screen line when the pilot lands at the pocket (combatObjectiveNotices shows it).
function arrivalFor(dungeonID) {
  return storyOf(dungeonID).arrive;
}

// What the agent says about the rats, from the waves themselves.
function ratWarning(waves) {
  if (!waves.length) return "";
  const when = waves.some((wave) => wave.afterSeconds > 0)
    ? "Expect company out there, and more of it the longer you stay. "
    : "Expect some company out there, so bring something that shoots. ";
  return bringsCruisers(waves) ? `${when}Some of them are cruisers: a mining ship alone will not last. ` : when;
}

function buildLines({ dungeonID, family, oreName, quantity, m3, shifted, waves, rocks }) {
  const line = pocketLine({ family, oreName, rocks });
  const story = storyOf(dungeonID);
  const unit = family === "ice" ? "chunk" : family === "gas" ? "unit" : "unit";
  const what = family === "ice"
    ? `${number(quantity)} ${unit}${quantity === 1 ? "" : "s"} of ${oreName} (about ${number(m3)} m3)`
    : `${number(quantity)} ${unit}s of ${oreName} (about ${number(m3)} m3)`;
  const verb = family === "gas" ? "harvest" : "mine";
  const shiftNote = shifted && SHIFT_NOTE[shifted] ? SHIFT_NOTE[shifted] : "";
  const briefing =
    `${story.offer}<br><br>${line} ` +
    `Warp to the bookmark and ${verb} ${what}.${shiftNote} ` +
    `${ratWarning(waves)}${HOLD[family]}`;
  const short = `${number(quantity)} ${oreName}`;
  return {
    "messages.mission.offered.agentsays": briefing,
    "messages.mission.briefing": briefing,
    "messages.mission.accepted.agentsays":
      `The site is in your Agent Missions folder. ${short} (about ${number(m3)} m3), in your holds or my station's hangar.`,
    "messages.root.missioninprogress.agentsays":
      `I still need ${short} (about ${number(m3)} m3), in your cargo or mining holds or in your item hangar here.`,
    "messages.mission.completed.agentsays": story.done,
    "messages.mission.declined.agentsays": "Another time, then.",
    "messages.mission.quitted.agentsays": "A pity. Someone else will work that claim.",
  };
}

module.exports = { POCKETS, STORIES, pocketTitle, titleFor, arrivalFor, buildLines };
