"use strict";

// Mission builder v1 (#565): the words of the hand-made LU combat designs (thirteen since combat mix B2), three jobs each.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md section 2.5.
//
// Plain text written for LU (no stock text). Tokens, filled per pirate faction by the build tool:
//   {pirate}      adjective / name   "Guristas", "Angel Cartel", "Blood Raider", "Sansha", "Serpentis"
//   {thePirates}  the group          "the Guristas", "the Angel Cartel", "the Blood Raiders", "Sansha's Nation", "the Serpentis"
//   {ThePirates}  the same at the start of a sentence ("The Guristas ...")
//   {aPirate}     article + adjective "a Guristas", "an Angel Cartel", "a Blood Raider", "a Sansha", "a Serpentis"
//   {target}      the target structure's name (Destroy job), {item} the item to bring back (Recover job).
// The build fails on any token left over. Every title gets "LU - " (shells.luTitle).

const PIRATE_WORDS = Object.freeze({
  guristas: { pirate: "Guristas", thePirates: "the Guristas", ThePirates: "The Guristas", aPirate: "a Guristas" },
  angels: { pirate: "Angel Cartel", thePirates: "the Angel Cartel", ThePirates: "The Angel Cartel", aPirate: "an Angel Cartel" },
  blood: { pirate: "Blood Raider", thePirates: "the Blood Raiders", ThePirates: "The Blood Raiders", aPirate: "a Blood Raider" },
  sanshas: { pirate: "Sansha", thePirates: "Sansha's Nation", ThePirates: "Sansha's Nation", aPirate: "a Sansha" },
  serpentis: { pirate: "Serpentis", thePirates: "the Serpentis", ThePirates: "The Serpentis", aPirate: "a Serpentis" },
  rogue_drones: { pirate: "Rogue Drone", thePirates: "the rogue drones", ThePirates: "The rogue drones", aPirate: "a rogue drone" },
});

const DECLINED = "Very well. I will find another pilot for this.";

// Per design: a scene line (shared), then per job: title, the job line, progress, completion, quit line.
const DESIGN_TEXT = Object.freeze({
  listeningPost: {
    scene: "Our scouts traced a stream of coded chatter to {aPirate} listening post hidden in a quiet pocket " +
      "nearby. A picket guards the way in; the post itself sits behind an acceleration gate.",
    clear: {
      title: "{pirate} Listening Post",
      job: "Go in, break the picket and destroy every ship guarding the post. Without its guards the post is blind.",
      progress: "The post is still guarded. Destroy every {pirate} ship at the site.",
      done: "The chatter has stopped. Good work, capsuleer.",
      quit: "Unfortunate. {ThePirates} will keep listening, then.",
    },
    destroy: {
      title: "Silence the {pirate} Listening Post",
      job: "The {target} is what does the listening. Destroy it; the guards matter only if they get in your way.",
      progress: "The {target} is still transmitting. Destroy it.",
      done: "The {target} is gone and the channel is dead. Well done.",
      quit: "Then the {target} keeps transmitting. A pity.",
    },
    recover: {
      title: "{pirate} Listening Post Logs",
      job: "The post commander carries its recordings. Recover the {item} and bring it to me before " +
        "{thePirates} wipe it.",
      progress: "I still need the {item} from the listening post.",
      done: "The {item}. Our analysts will be busy for weeks. Thank you.",
      quit: "Then the logs are lost. A pity.",
    },
  },
  supplyCacheRaid: {
    scene: "{thePirates} have stocked a supply cache close to our lanes, fuel and ammunition for their next " +
      "raids. It sits in one open pocket with a guard on it.",
    clear: {
      title: "{pirate} Supply Cache",
      job: "Wipe out the ships guarding the cache. Without an escort it is no use to them.",
      progress: "The cache is still guarded. Destroy every {pirate} ship there.",
      done: "The cache stands unguarded. That will slow their raids.",
      quit: "Then the cache keeps feeding their raids.",
    },
    destroy: {
      title: "Burn the {pirate} Supply Cache",
      job: "Destroy the {target}. Every crate in it is one more raid on our people.",
      progress: "The {target} is still standing. Destroy it.",
      done: "The {target} went up nicely. Good work.",
      quit: "Then their raids go on supplied. A pity.",
    },
    recover: {
      title: "{pirate} Cache Manifest",
      job: "The cache overseer keeps the records of who supplies them. Recover the {item} from the overseer and bring it here.",
      progress: "I still need the {item} from the supply cache.",
      done: "The {item}. Now we know who is selling to them. Thank you.",
      quit: "Then we never learn who supplies them.",
    },
  },
  smugglerWaystation: {
    scene: "Contraband is moving through {aPirate} waystation one acceleration gate deep in a " +
      "pocket off the main lanes. The outer room is a checkpoint; the waystation is behind it.",
    clear: {
      title: "{pirate} Smuggler Waystation",
      job: "Clear the checkpoint and the waystation of every {pirate} ship. A route nobody guards is a route " +
        "nobody uses.",
      progress: "The waystation is still guarded. Destroy every {pirate} ship at the site.",
      done: "The waystation is empty. The smugglers will need a new route.",
      quit: "Then the contraband keeps moving.",
    },
    destroy: {
      title: "Close the {pirate} Waystation",
      job: "Destroy the {target} at the heart of the waystation. Without it the route closes.",
      progress: "The {target} is still in place. Destroy it.",
      done: "With the {target} gone the route is closed. Good work.",
      quit: "Then the route stays open. A pity.",
    },
    recover: {
      title: "{pirate} Smuggler Ledger",
      job: "The waystation boss keeps a log of every shipment. Recover the {item} and bring it back to me.",
      progress: "I still need the {item} from the waystation.",
      done: "The {item}. Names, dates, buyers. Excellent work.",
      quit: "Then the ledger stays with them.",
    },
  },
  hiddenShipyard: {
    scene: "{thePirates} are fitting out new ships at a hidden shipyard three rooms deep in a pocket near " +
      "here. Each room is guarded, and the yard itself is the best defended.",
    clear: {
      title: "{pirate} Hidden Shipyard",
      job: "Fight through all three rooms and destroy every {pirate} ship at the yard before the new hulls " +
        "are crewed.",
      progress: "The shipyard is still guarded. Destroy every {pirate} ship at the site.",
      done: "The yard is undefended now. That is a fleet they will not field.",
      quit: "Then the yard keeps building.",
    },
    destroy: {
      title: "Wreck the {pirate} Shipyard",
      job: "The {target} is the heart of the yard. Reach the last room and destroy it.",
      progress: "The {target} is still working. Destroy it.",
      done: "The {target} is scrap. That will set them back months.",
      quit: "Then the yard keeps working. A pity.",
    },
    recover: {
      title: "{pirate} Shipyard Plans",
      job: "The yard master carries the plans. Recover the {item} and bring it here.",
      progress: "I still need the {item} from the shipyard.",
      done: "The {item}. Our engineers will learn a lot from it. Thank you.",
      quit: "Then the plans stay with them.",
    },
  },
  convoyAmbush: {
    scene: "{aPirate} convoy is regrouping in a pocket on its way to resupply their bases. It arrives in " +
      "groups: the escorts first, the rest soon after.",
    clear: {
      title: "{pirate} Convoy Ambush",
      job: "Hit the convoy as it gathers and destroy every ship, the late arrivals too.",
      progress: "Ships of the convoy are still out there. Destroy every {pirate} ship at the site.",
      done: "The convoy never reached its base. Well done.",
      quit: "Then the convoy gets through.",
    },
    destroy: {
      title: "Stop the {pirate} Convoy",
      job: "The {target} carries the cargo. Destroy it before the convoy moves on; the escorts will try to stop you.",
      progress: "The {target} is still afloat. Destroy it.",
      done: "The {target} is gone and the cargo with it. Good work.",
      quit: "Then the cargo gets through. A pity.",
    },
    recover: {
      title: "{pirate} Convoy Cargo",
      job: "The convoy leader carries what we want. Recover the {item} and bring it to me.",
      progress: "I still need the {item} from the convoy.",
      done: "The {item}. Exactly what we hoped for. Thank you.",
      quit: "Then the cargo is lost to us.",
    },
  },
  commandRelay: {
    scene: "{thePirates} coordinate their raids in this region through a command relay three rooms deep in a " +
      "fortified pocket. Expect heavy resistance all the way in.",
    clear: {
      title: "{pirate} Command Relay",
      job: "Fight through every room and destroy every {pirate} ship defending the relay.",
      progress: "The relay is still defended. Destroy every {pirate} ship at the site.",
      done: "The relay's defenders are gone. Their raids will be uncoordinated for a while.",
      quit: "Then the relay keeps them organised.",
    },
    destroy: {
      title: "Cut the {pirate} Command Relay",
      job: "Destroy the {target} in the last room. Without it their raiding groups are on their own.",
      progress: "The {target} is still working. Destroy it.",
      done: "The {target} is down. Good work, capsuleer.",
      quit: "Then the relay keeps working. A pity.",
    },
    recover: {
      title: "{pirate} Command Codes",
      job: "The relay commander carries their current command codes. Recover the {item} from the last room and bring it " +
        "to me.",
      progress: "I still need the {item} from the command relay.",
      done: "The {item}. We will be listening to their orders now. Excellent.",
      quit: "Then the codes stay with them.",
    },
  },
  // Combat mix B2 (22 Nov 2026): words of the seven added designs.
  boosterLab: {
    scene: '{ThePirates} are cooking illegal boosters in a lab hidden behind a quiet pocket nearby. Pickets watch the approach; the lab sits behind an acceleration gate.',
    clear: {
      title: '{pirate} Booster Lab',
      job: 'Break the pickets and destroy every ship guarding the lab. Without guards the cooks will scatter.',
      progress: 'The lab is still guarded. Destroy every {pirate} ship at the site.',
      done: 'The lab is unguarded and the cooks have fled. Good work.',
      quit: 'Then the boosters keep flowing.',
    },
    destroy: {
      title: 'Shut Down the {pirate} Booster Lab',
      job: 'Destroy the {target} in the lab room; that is where the batches are made.',
      progress: 'The {target} is still standing. Destroy it.',
      done: 'The {target} is wrecked and the lab is finished. Well done.',
      quit: 'Then the lab keeps cooking. A pity.',
    },
    recover: {
      title: '{pirate} Booster Contacts',
      job: 'The chemist in charge keeps a list of buyers. Recover the {item} and bring it to me.',
      progress: 'I still need the {item} from the booster lab.',
      done: 'The {item}. Their buyers are about to get some visitors. Thank you.',
      quit: 'Then the list stays with them.',
    },
  },
  gateCamp: {
    scene: '{ThePirates} are camping a ruined gate in a pocket our haulers use. Expect more of them to warp in once the shooting starts.',
    clear: {
      title: '{pirate} Gate Camp',
      job: 'Break the camp: destroy every {pirate} ship there, including the ones who come to help.',
      progress: 'The camp is still there. Destroy every {pirate} ship at the site.',
      done: 'The camp is broken. Our haulers thank you.',
      quit: 'Then the camp stays. Our haulers will have to go around.',
    },
    destroy: {
      title: 'Break the {pirate} Gate Camp',
      job: 'Destroy the {target} they use to hold the gate; the ships matter only if they get in your way.',
      progress: 'The {target} is still holding the gate. Destroy it.',
      done: 'The {target} is gone and the gate is open again. Well done.',
      quit: 'Then they keep holding the gate.',
    },
    recover: {
      title: '{pirate} Camp Logs',
      job: 'The camp boss logs every ship they catch. Recover the {item} and bring them to me.',
      progress: 'I still need the {item} from the gate camp.',
      done: 'The {item}. Now we know who they caught. Thank you.',
      quit: 'Then the logs stay with them.',
    },
  },
  miningColonyRaid: {
    scene: '{ThePirates} have taken over a small mining colony and its belt. The miners are hiding; the raiders are stripping the place.',
    clear: {
      title: '{pirate} Colony Raid',
      job: 'Clear the belt, then the colony: destroy every {pirate} ship you find.',
      progress: 'The raiders are still there. Destroy every {pirate} ship at the colony.',
      done: 'The colony is free again. The miners send their thanks.',
      quit: 'Then the miners stay in hiding.',
    },
    destroy: {
      title: 'Stop the {pirate} Colony Raid',
      job: 'The raiders have taken the {target} for themselves. Destroy it before they ship it out.',
      progress: 'The {target} is still in their hands. Destroy it.',
      done: 'The {target} is gone and so is their reason to stay. Well done.',
      quit: 'Then they keep what they took.',
    },
    recover: {
      title: '{pirate} Colony Samples',
      job: "The raid leader stole the colony's survey samples. Recover the {item} and bring them to me.",
      progress: 'I still need the {item} from the colony.',
      done: 'The {item}. The colony can start over with these. Thank you.',
      quit: "Then the colony's work is lost.",
    },
  },
  slaverCompound: {
    scene: '{ThePirates} hold captives in a walled compound in a pocket nearby. Get past the wall; the holding pens are behind a gate.',
    clear: {
      title: '{pirate} Slaver Compound',
      job: 'Destroy every ship guarding the compound so a rescue team can go in.',
      progress: 'The compound is still guarded. Destroy every {pirate} ship at the site.',
      done: 'The guards are gone. The rescue team is on its way.',
      quit: 'Then the captives stay where they are.',
    },
    destroy: {
      title: 'Breach the {pirate} Compound',
      job: 'Destroy the {target} in the holding pens; it keeps the captives locked in.',
      progress: 'The {target} is still standing. Destroy it.',
      done: 'The {target} is down and the pens are open. Well done.',
      quit: 'Then the pens stay locked.',
    },
    recover: {
      title: '{pirate} Captive Records',
      job: 'The slavemaster keeps records of every captive. Recover the {item} and bring it to me so we can find their families.',
      progress: 'I still need the {item} from the compound.',
      done: 'The {item}. We can bring these people home. Thank you.',
      quit: 'Then their families will never know.',
    },
  },
  wreckYard: {
    scene: '{ThePirates} are stripping wrecks in a ship graveyard close to our lanes. A salvage crew works there; its escort is never far away.',
    clear: {
      title: '{pirate} Wreck Yard',
      job: 'Drive them out: destroy the salvage crew and the escort that comes for them.',
      progress: 'The yard is still busy. Destroy every {pirate} ship at the site.',
      done: 'The yard is quiet again. Good work.',
      quit: 'Then they keep stripping the wrecks.',
    },
    destroy: {
      title: 'Wreck the {pirate} Salvage Yard',
      job: 'Destroy the {target} they use to work the wrecks; the crew will have nothing left to do.',
      progress: 'The {target} is still working. Destroy it.',
      done: 'The {target} is gone and the yard is useless to them. Well done.',
      quit: 'Then the yard keeps working.',
    },
    recover: {
      title: '{pirate} Salvage Find',
      job: 'The yard boss pulled something valuable out of a wreck. Recover the {item} and bring it to me.',
      progress: 'I still need the {item} from the wreck yard.',
      done: 'The {item}. That belonged to us in the first place. Thank you.',
      quit: 'Then they keep what they found.',
    },
  },
  fuelDepot: {
    scene: '{ThePirates} run a fuel depot in a pocket nearby that keeps their raiders flying. Pumps in the first room, tanks behind a gate.',
    clear: {
      title: '{pirate} Fuel Depot',
      job: 'Destroy every ship guarding the depot. Without guards it is just a target.',
      progress: 'The depot is still guarded. Destroy every {pirate} ship at the site.',
      done: 'The depot stands unguarded. Their raiders will run dry soon.',
      quit: 'Then the depot keeps them fuelled.',
    },
    destroy: {
      title: 'Burn the {pirate} Fuel Depot',
      job: 'Destroy the {target}; without it the depot cannot supply anyone.',
      progress: 'The {target} is still standing. Destroy it.',
      done: 'The {target} is gone. Their raiders will be grounded for a while. Well done.',
      quit: 'Then the depot keeps running.',
    },
    recover: {
      title: '{pirate} Depot Accounts',
      job: 'The depot master keeps the books: who buys fuel and who pays. Recover the {item} and bring them to me.',
      progress: 'I still need the {item} from the fuel depot.',
      done: 'The {item}. Now we know who pays for their raids. Thank you.',
      quit: 'Then their buyers stay hidden.',
    },
  },
  asteroidHideout: {
    scene: '{ThePirates} have dug a hideout into a large asteroid three rooms deep. Pickets outside, docks in the middle, the hideout itself at the end.',
    clear: {
      title: '{pirate} Asteroid Hideout',
      job: 'Fight your way in and destroy every {pirate} ship in all three rooms.',
      progress: 'The hideout is still defended. Destroy every {pirate} ship at the site.',
      done: 'The hideout is empty. They will need a new place to hide.',
      quit: 'Then they keep their hideout.',
    },
    destroy: {
      title: 'Clear Out the {pirate} Hideout',
      job: 'Destroy the {target} in the last room; it keeps the hideout running.',
      progress: 'The {target} is still standing. Destroy it.',
      done: 'The {target} is down and the hideout is finished. Well done.',
      quit: 'Then the hideout stays open.',
    },
    recover: {
      title: '{pirate} Hideout Keys',
      job: 'The hideout boss holds the keys to their network. Recover the {item} and bring it to me.',
      progress: 'I still need the {item} from the hideout.',
      done: 'The {item}. Their network is open to us now. Excellent.',
      quit: 'Then the network stays closed to us.',
    },
  },
  // Variety batch (12 Dec 2026): nine more designs. Every job line says what to DO in plain words first.
  beaconRace: {
    scene: "{thePirates} have lit a distress beacon in a quiet pocket nearby, and every few seconds it calls another ship " +
      "in. The call is not endless: after a last stand there is nobody left to answer.",
    clear: {
      title: "{pirate} Beacon Race",
      job: "Destroy every ship at the beacon site. Reinforcements warp in about every 25 seconds, in a fixed number of waves " +
        "ending with a commander. Kill fast and do not let them pile up.",
      progress: "The beacon site is not clear. Destroy every {pirate} ship, including the reinforcements still arriving.",
      done: "The last of them is gone and the beacon is quiet. Good work.",
      quit: "Then the beacon keeps calling them in.",
    },
    destroy: {
      title: "Kill the {pirate} Beacon",
      job: "Destroy the {target}. It calls reinforcements about every 25 seconds, in a fixed number of waves ending with a " +
        "commander, so the faster it dies the fewer ships you face.",
      progress: "The {target} is still calling reinforcements. Destroy it.",
      done: "The {target} is dark. Well done, and quickly done.",
      quit: "Then the {target} keeps calling them in.",
    },
    recover: {
      title: "{pirate} Beacon Logs",
      job: "Destroy the commander of the last stand at the beacon and recover the {item} it carries. Reinforcements warp in " +
        "about every 25 seconds, in a fixed number of waves, and the commander comes last.",
      progress: "I still need the {item} from the beacon commander.",
      done: "The {item}. Those logs say who answered the call. Thank you.",
      quit: "Then the logs stay out there.",
    },
  },
  siegeBattery: {
    scene: "{thePirates} have taken an old orbital gun platform and turned it on the lane. Its approach is picketed, the " +
      "battery line behind it is manned, and the platform itself is guarded by their heaviest hulls.",
    clear: {
      title: "{pirate} Siege Battery",
      job: "Fight through the approach, the battery line and the gun platform, and destroy every ship at the site. " +
        "Expect few, large ships that shoot from far away.",
      progress: "The battery is still manned. Destroy every {pirate} ship at the site.",
      done: "The guns are silent. Traffic can use the lane again.",
      quit: "Then the guns keep shelling the lane.",
    },
    destroy: {
      title: "Silence the {pirate} Siege Battery",
      job: "Reach the gun platform and destroy the {target}. Expect few, large ships that shoot from far away.",
      progress: "The {target} is still firing. Destroy it.",
      done: "The {target} is wreckage. Good shooting.",
      quit: "Then the {target} keeps firing. A pity.",
    },
    recover: {
      title: "{pirate} Siege Fire Plans",
      job: "Destroy the siege commander at the gun platform and recover the {item} it carries. Expect few, large ships " +
        "that shoot from far away.",
      progress: "I still need the {item} from the siege commander.",
      done: "The {item}. Their firing plans are ours now. Thank you.",
      quit: "Then their plans stay with them.",
    },
  },
  bloodPit: {
    scene: "{thePirates} run a pit where captured pilots are forced to fight for a crowd. The organisers send fighters in " +
      "one class at a time, and the crowd watches from the stands.",
    clear: {
      title: "{pirate} Blood Pit",
      job: "Enter the pit and destroy every fighter. They come one class at a time on a fixed list that ends with the pit " +
        "master, and nothing comes after him.",
      progress: "The pit is still running. Destroy every {pirate} fighter and the pit master.",
      done: "The pit is silent. The crowd has gone home.",
      quit: "Then the pit keeps running.",
    },
    destroy: {
      title: "Close the {pirate} Blood Pit",
      job: "Destroy the {target}. The fighters arrive in a fixed list of waves ending with the pit master; after the " +
        "{target} falls the show is over.",
      progress: "The {target} still stands. Destroy it.",
      done: "The {target} is gone and the pit is closed. Good work.",
      quit: "Then the pit stays open.",
    },
    recover: {
      title: "{pirate} Pit Betting Book",
      job: "Destroy the pit master and recover the {item} it carries. The fighters arrive in a fixed list of waves and the " +
        "pit master comes last.",
      progress: "I still need the {item} from the pit master.",
      done: "The {item}. Every bet and every backer, in one book. Thank you.",
      quit: "Then the backers stay hidden.",
    },
  },
  blackMarket: {
    scene: "{thePirates} are running a floating bazaar for stolen goods. The stall keepers are armed, fast and many; " +
      "they would rather jam your ship than trade with you.",
    clear: {
      title: "{pirate} Black Market",
      job: "Destroy every ship at the bazaar gate and in the market. Expect many small, fast ships; the market has " +
        "no heavy armour.",
      progress: "The market is still open. Destroy every {pirate} ship at the site.",
      done: "The stalls are empty. The goods will have to find another market.",
      quit: "Then the market stays open for business.",
    },
    destroy: {
      title: "Shut the {pirate} Black Market",
      job: "Destroy the {target} in the market. Expect many small, fast ships guarding it.",
      progress: "The {target} is still open for business. Destroy it.",
      done: "The {target} is wreckage and the market is shut. Good work.",
      quit: "Then the market keeps trading.",
    },
    recover: {
      title: "{pirate} Market Manifest",
      job: "Destroy the bazaar fixer and recover the {item} it carries. Expect many small, fast ships on the way.",
      progress: "I still need the {item} from the bazaar fixer.",
      done: "The {item}. Every sale in one list. Thank you.",
      quit: "Then the sales stay secret.",
    },
  },
  droneHive: {
    scene: "A rogue drone cluster has grown a hive inside an asteroid and keeps building workers. The outer rock is " +
      "swarming with them; the hive core sits at the end of the tunnels.",
    clear: {
      title: "{pirate} Hive",
      job: "Destroy every drone in the hive. Expect swarms of small drones first and larger ones deeper in, ending with " +
        "the overseer; the hive builds nothing new once it falls.",
      progress: "The hive is still alive. Destroy every {pirate} drone, the overseer last.",
      done: "The hive is dead. It will take them a long time to grow another.",
      quit: "Then the hive keeps growing.",
    },
    destroy: {
      title: "Burn the {pirate} Hive",
      job: "Destroy the {target} at the heart of the hive. Expect swarms of small drones on the way in.",
      progress: "The {target} is still alive. Destroy it.",
      done: "The {target} is gone. The workers will wander off now.",
      quit: "Then the {target} keeps spawning.",
    },
    recover: {
      title: "{pirate} Hive Samples",
      job: "Destroy the hive overseer and recover the {item} it carries. Expect swarms of small drones on the way in.",
      progress: "I still need the {item} from the hive overseer.",
      done: "The {item}. The researchers will be glad of it. Thank you.",
      quit: "Then the samples stay in the hive.",
    },
  },
  researchLab: {
    scene: "An abandoned research lab out here still holds intact data cores, and {thePirates} have moved in to guard " +
      "them. The yard is picketed; the lab itself is held by its guardians.",
    clear: {
      title: "{pirate} Derelict Lab",
      job: "Destroy every ship in the yard and the lab. Without its guards the lab is open to our salvagers.",
      progress: "The lab is still guarded. Destroy every {pirate} ship at the site.",
      done: "The lab is open. Our salvagers go in tomorrow.",
      quit: "Then the data cores stay behind their guards.",
    },
    destroy: {
      title: "Wreck the {pirate} Derelict Lab",
      job: "Destroy the {target} in the lab before {thePirates} strip it. The yard is guarded first.",
      progress: "The {target} is still intact. Destroy it.",
      done: "The {target} is gone. Nobody will be selling its secrets now.",
      quit: "Then the lab goes to them intact.",
    },
    recover: {
      title: "{pirate} Lab Data Cores",
      job: "Destroy the lab warden and recover the {item} it carries. The yard is guarded first.",
      progress: "I still need the {item} from the lab warden.",
      done: "The {item}. Years of research, saved. Thank you.",
      quit: "Then the research is lost.",
    },
  },
  ransomHulk: {
    scene: "{thePirates} are holding a kidnapped executive on a prison hulk, and the ransom clock is running. Escorts picket " +
      "the approach and heavier ships guard the hulk itself.",
    clear: {
      title: "{pirate} Ransom Hulk",
      job: "Destroy every escort and guard at the hulk. They are the only thing between you and the ledger of ransoms.",
      progress: "The hulk is still guarded. Destroy every {pirate} ship at the site.",
      done: "The hulk is undefended. The ransom is off.",
      quit: "Then the ransom stays on.",
    },
    destroy: {
      title: "Break the {pirate} Prison Hulk",
      job: "Destroy the {target}. The prisoners are moved off before you arrive, so you may shoot it freely. Expect " +
        "heavier ships close to the hulk.",
      progress: "The {target} is still holding. Destroy it.",
      done: "The {target} is open to space. Good work.",
      quit: "Then the {target} keeps its prisoners.",
    },
    recover: {
      title: "{pirate} Ransom Ledger",
      job: "Destroy the hulk captain and recover the {item} it carries. Heavier ships guard the hulk close in.",
      progress: "I still need the {item} from the hulk captain.",
      done: "The {item}. Every ransom, every name. Thank you.",
      quit: "Then the ransoms keep coming.",
    },
  },
  stolenArmory: {
    scene: "A stolen armoury has been fortified at a yard nearby: weapons, ammunition and crates of equipment taken from the " +
      "navies, now held by {thePirates}. The yard is picketed and the armoury itself is held by heavy ships.",
    clear: {
      title: "{pirate} Stolen Armory",
      job: "Destroy every ship at the yard and the armoury. Expect a small number of heavy ships, no swarms.",
      progress: "The armoury is still held. Destroy every {pirate} ship at the site.",
      done: "The armoury is ours again. Good work.",
      quit: "Then the weapons stay in their hands.",
    },
    destroy: {
      title: "Blow the {pirate} Armory",
      job: "Destroy the {target} in the armoury. Expect a small number of heavy ships, no swarms.",
      progress: "The {target} still stands. Destroy it.",
      done: "The {target} went up in a very satisfying way. Well done.",
      quit: "Then the weapons stay armed.",
    },
    recover: {
      title: "{pirate} Armory Manifest",
      job: "Destroy the armoury master and recover the {item} it carries. Expect a small number of heavy ships, no swarms.",
      progress: "I still need the {item} from the armoury master.",
      done: "The {item}. Now we know which weapons are missing. Thank you.",
      quit: "Then the thefts stay unaccounted for.",
    },
  },
  cultSanctum: {
    scene: "A zealot cell has turned a derelict chapel into a shrine. Pickets watch the approach and the faithful hold " +
      "the sanctum, fighting with neutralisers and webs.",
    clear: {
      title: "{pirate} Cult Sanctum",
      job: "Destroy every zealot at the approach and in the sanctum. Their neutralisers drain your capacitor, so bring a " +
        "fit that can last.",
      progress: "The sanctum is still held. Destroy every {pirate} ship at the site.",
      done: "The sanctum is silent. The cell is broken.",
      quit: "Then the faithful keep their shrine.",
    },
    destroy: {
      title: "Desecrate the {pirate} Sanctum",
      job: "Destroy the {target} in the sanctum. Their neutralisers drain your capacitor, so bring a fit that can last.",
      progress: "The {target} still stands. Destroy it.",
      done: "The {target} is rubble. The cell has lost its heart.",
      quit: "Then the shrine stays lit.",
    },
    recover: {
      title: "{pirate} Sanctum Records",
      job: "Destroy the high priest and recover the {item} it carries. Their neutralisers drain your capacitor, so bring " +
        "a fit that can last.",
      progress: "I still need the {item} from the high priest.",
      done: "The {item}. Their recruits and their funders, on one chip. Thank you.",
      quit: "Then the cell keeps its secrets.",
    },
  },
});

// b31 briefing bands (owner order 52 item 5, design ADDENDUM 52 B3): the same site reads differently by level. Three bands
// (L1-2 local trouble, L3 organised operation, L4-5 major threat) x 2 variants; the variant is the level's place in its
// band (L1/L3/L4 = 0, L2/L5 = 1), so no two levels of one design, job and faction share a briefing. Each band adds an
// opening line before the scene, a faction line, a stakes line after the job and a closing line on completion.
// Titles: the 450 v1 missions (bases 0-5) keep theirs; the B2 bases add the band's title suffix from L3.
// S1 (R17): each band has a POOL of 4 openings / stakes / closings; the line is pool[(hash(design, job) + variant) % 4],
// so the 39 offers at one agent do not all open alike and two levels of one band still differ.
const BANDS = Object.freeze([
  { key: "local", levels: [1, 2], titleSuffix: "",
    open: ["A local matter, but one I want handled.", "Nothing the navy would bother with, which is why I am asking you.",
      "The station has been complaining for days. Time someone dealt with it.", "Small trouble on our doorstep. Let us keep it small."],
    stakes: ["Small fry, but small fry grow.", "Keep it quick and clean; the locals will thank you.",
      "Nothing a steady pilot cannot handle, if you keep your head.", "Done properly, this never reaches anyone's report."],
    close: ["The lanes here are a little safer tonight.", "The locals will sleep easier. So will I.",
      "One less thing for the haulers to worry about.", "Quietly done. That is how I like it."] },
  { key: "organised", levels: [3], titleSuffix: ": Escalation",
    open: ["This is no longer a few raiders. Someone is organising them.", "Our analysts call this an organised operation, not a raid.",
      "They have a plan this time, and supply lines to go with it.", "This one has a chain of command behind it."],
    stakes: ["Expect them to fight as a unit, and to call for help.", "Break it now, before it becomes a staging point.",
      "Cruisers at least; they will not fold at the first volley.", "Take out their leaders and the rest loses its nerve."],
    close: ["Whoever planned this will have to start over.", "That operation will not be repeated soon.",
      "Their organisers just lost a season's work.", "That cell is broken. Good flying."] },
  { key: "major", levels: [4, 5], titleSuffix: ": Major Threat",
    open: ["I will be direct: this is a major threat to the region.", "Command has flagged this one. Lives depend on it.",
      "This is the kind of force that ends careers if it is ignored.", "Every agent in the region is watching how this goes."],
    stakes: ["Bring a ship that can take battleship fire.", "Do not go in alone unless you are sure of your fit.",
      "Expect battleships, and frigates to pin you while they work.", "If it turns against you, warp out and come back ready."],
    close: ["Command will hear your name for this.", "A major blow against them. The region owes you.",
      "That was a fleet action, and you won it.", "The region is safer for it. I will not forget this."] },
]);

// One line per faction and band, mixed into the briefing after the scene.
const FACTION_LINES = Object.freeze({
  guristas: ["Guristas crews like missiles and jammers; keep your distance in mind.",
    "The Guristas run this like a business. Hurt the business.",
    "This is a Guristas strike group with real backing from Venal."],
  angels: ["Angel Cartel pilots are fast; do not let them pick the range.",
    "The Cartel has put money and ships into this. Take both away.",
    "The Angel Cartel only commits forces like this when the prize is large."],
  blood: ["Blood Raiders will drain your capacitor. Plan for it.",
    "The Covenant sends its zealots in numbers. Expect neutralisers.",
    "Blood Raider fleets of this size are hunting crews, not cargo."],
  sanshas: ["Sansha's slaves fight without fear. Do not expect them to run.",
    "Sansha's Nation is building something here. End it.",
    "True Slaves in these numbers mean Kuvakei wants this place."],
  serpentis: ["Serpentis ships dampen your sensors and web you down.",
    "The Serpentis are protecting a profitable line here.",
    "A Serpentis force like this guards something worth billions to them."],
  rogue_drones: ["Rogue drones swarm in numbers and do not stop. Keep your tackle clear and your drones close.",
    "The hive keeps building here. Cut it down before it spreads.",
    "A drone swarm this size means a hive is growing nearby. Burn it out."],
});

function poolPick(pool, designKey, job, variant) {
  let hash = 0;
  for (const ch of `${designKey}:${job}`) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return pool[(hash + variant) % pool.length];
}

function bandOf(level) {
  const index = BANDS.findIndex((band) => band.levels.includes(Number(level)));
  if (index < 0) throw new Error(`lu-mission-builder: no briefing band for level ${level}`);
  const band = BANDS[index];
  return { band, index, variant: band.levels.indexOf(Number(level)) % 2 };
}

function fill(template, tokens) {
  const text = String(template).replace(/\{(\w+)\}/g, (match, name) =>
    (Object.prototype.hasOwnProperty.call(tokens, name) ? tokens[name] : match));
  const left = text.match(/\{\w+\}/);
  if (left) throw new Error(`lu-mission-builder: token ${left[0]} left in "${text}"`);
  return text;
}

/** Title and agent lines of one (design, job, faction), as the shell's localizedMessages keys. */
function missionText(designKey, job, factionKey, { target = "", item = "", level = null, frozenTitle = true } = {}) {
  const design = DESIGN_TEXT[designKey];
  if (!design || !design[job]) throw new Error(`lu-mission-builder: no text for ${designKey}/${job}`);
  const tokens = { ...PIRATE_WORDS[factionKey], target, item };
  if (!PIRATE_WORDS[factionKey]) throw new Error(`lu-mission-builder: no words for faction ${factionKey}`);
  const words = design[job];
  const scene = fill(design.scene, tokens);
  const jobLine = fill(words.job, tokens);
  // Sentences start with a capital even when a token opens them ("the Guristas" -> "The Guristas").
  const capital = (line) => line.charAt(0).toUpperCase() + line.slice(1);
  const banded = level === null ? null : bandOf(level);
  const open = banded ? `${poolPick(banded.band.open, designKey, job, banded.variant)} ` : "";
  const flavour = banded ? ` ${FACTION_LINES[factionKey][banded.index]}` : "";
  const stakes = banded ? ` ${poolPick(banded.band.stakes, designKey, job, banded.variant)}` : "";
  const close = banded ? ` ${poolPick(banded.band.close, designKey, job, banded.variant)}` : "";
  const title = fill(words.title, tokens) + (banded && !frozenTitle ? banded.band.titleSuffix : "");
  return {
    title,
    lines: {
      "messages.mission.offered.agentsays": `${open}${capital(scene)}${flavour}<br><br>${jobLine}${stakes}`,
      "messages.mission.briefing": `${open}${capital(scene)}${flavour} ${jobLine}${stakes}`,
      "messages.mission.accepted.agentsays": "Good. The bookmark is in your Agent Missions folder.",
      "messages.root.missioninprogress.agentsays": fill(words.progress, tokens),
      "messages.mission.completed.agentsays": `${fill(words.done, tokens)}${close}`,
      "messages.mission.declined.agentsays": DECLINED,
      "messages.mission.quitted.agentsays": capital(fill(words.quit, tokens)),
    },
  };
}

module.exports = { PIRATE_WORDS, DESIGN_TEXT, BANDS, FACTION_LINES, bandOf, missionText };
