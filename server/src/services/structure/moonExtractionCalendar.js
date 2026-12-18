"use strict";

const calendar = require("../calendar/calendarRuntimeState");
const calendarNotifications = require("../calendar/calendarNotifications");
const { SCOPE_CORPORATION } = require("../calendar/calendarConstants");
const { dateToFiletimeString } = require("../calendar/calendarAccess");

// Build 3698585 appConst.calendarAutoEventMoonExtaction.
const MOON_EXTRACTION_EVENT_TYPE = 2;

function seedKey(extraction) {
  return `moon-extraction:${extraction.structureID}:${extraction.extractionID}`;
}

function linkedEvent(extraction) {
  const key = seedKey(extraction);
  const linked = calendar.getEvent(extraction.calendarEventID);
  const event = linked?.seedKey === key ? linked : calendar.getServerEventBySeedKey(key);
  return event?.ownerID === extraction.ownerID && event.autoEventType === MOON_EXTRACTION_EVENT_TYPE ? event : null;
}

function publish(extraction, structureName, persistExtraction) {
  const existing = linkedEvent(extraction);
  if (existing) return existing.isDeleted ? 0 : existing.eventID;
  persistExtraction();
  const event = calendar.createServerEventRecord({
    scope: SCOPE_CORPORATION,
    ownerID: extraction.ownerID,
    eventDateTime: dateToFiletimeString(extraction.chunkAvailableTimeMs),
    title: "Moon extraction ready",
    description: structureName ? `Moon extraction at ${String(structureName).slice(0, 380)}.` : "A moon extraction is scheduled to be ready.",
    importance: 0,
    autoEventType: MOON_EXTRACTION_EVENT_TYPE,
    seedKey: seedKey(extraction),
    serverEditable: false,
    allowAnyDate: true,
  });
  calendarNotifications.notifyNewCalendarEvent(calendarNotifications.listOnlineViewerCharacterIDs(event), event);
  return event.eventID;
}

function withdraw(extraction, persistExtraction) {
  const linked = linkedEvent(extraction);
  if (!linked || linked.isDeleted) return;
  persistExtraction();
  const event = calendar.deleteServerEventRecord(linked.eventID, seedKey(extraction));
  if (!event) return;
  calendarNotifications.notifyRemoveCalendarEvent(calendarNotifications.listOnlineViewerCharacterIDs(event), event, true);
}

module.exports = { publish, withdraw };
