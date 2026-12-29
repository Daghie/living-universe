"use strict";

// Chat command replies: the channel a command answers in (named in the call options), sending
// the reply as a system message, and the handled-result shape every command returns.

function getFeedbackChannel(options) {
  if (!options || typeof options !== "object") {
    return null;
  }

  const candidate =
    options.feedbackChannel || options.channelID || options.channelName || null;
  if (typeof candidate !== "string") {
    return null;
  }

  const trimmed = candidate.trim();
  return trimmed || null;
}

function emitChatFeedback(chatHub, session, options, message) {
  if (!message) {
    return;
  }

  if (
    chatHub &&
    session &&
    (!options || options.emitChatFeedback !== false)
  ) {
    chatHub.sendSystemMessage(session, message, getFeedbackChannel(options));
  }
}

function handledResult(chatHub, session, options, message, success = true) {
  emitChatFeedback(chatHub, session, options, message);
  return {
    handled: true,
    success: success === true,
    message,
  };
}

// Stock's own answer, for stock commands that do not say whether they did it or refused.
function answeredResult(chatHub, session, options, message) {
  emitChatFeedback(chatHub, session, options, message);
  return { handled: true, message };
}

// A command that answered but refused. Same reply path, `success: false` on the
// result, so a caller can tell "I handled this and did it" from "I handled this
// and said no" without parsing the message text.
function rejectedResult(chatHub, session, options, message) {
  return handledResult(chatHub, session, options, message, false);
}

module.exports = {
  getFeedbackChannel,
  emitChatFeedback,
  answeredResult,
  handledResult,
  rejectedResult,
};
