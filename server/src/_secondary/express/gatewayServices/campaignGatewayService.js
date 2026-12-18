"use strict";

const REQUEST_RESPONSE_TYPES = Object.freeze({
  "eve_public.campaign.api.GetAllRequest":
    "eve_public.campaign.api.GetAllResponse",
  "eve_public.campaign.api.requests_pb2.GetAllRequest":
    "eve_public.campaign.api.GetAllResponse",
  "eve_public.campaign.api.GetRequest":
    "eve_public.campaign.api.GetResponse",
  "eve_public.campaign.api.requests_pb2.GetRequest":
    "eve_public.campaign.api.GetResponse",
  "eve_public.campaign.api.GetStatsRequest":
    "eve_public.campaign.api.GetStatsResponse",
  "eve_public.campaign.api.requests_pb2.GetStatsRequest":
    "eve_public.campaign.api.GetStatsResponse",
  "eve_public.campaign.api.GetParticipantStatsRequest":
    "eve_public.campaign.api.GetParticipantStatsResponse",
  "eve_public.campaign.api.requests_pb2.GetParticipantStatsRequest":
    "eve_public.campaign.api.GetParticipantStatsResponse",
  "eve_public.campaign.api.GetAllUnredeemedRewardsRequest":
    "eve_public.campaign.api.GetAllUnredeemedRewardsResponse",
  "eve_public.campaign.api.requests_pb2.GetAllUnredeemedRewardsRequest":
    "eve_public.campaign.api.GetAllUnredeemedRewardsResponse",
  "eve_public.campaign.api.GetLimitsRequest":
    "eve_public.campaign.api.GetLimitsResponse",
  "eve_public.campaign.api.requests_pb2.GetLimitsRequest":
    "eve_public.campaign.api.GetLimitsResponse",
  "eve_public.campaign.objective.api.CommitRequest":
    "eve_public.campaign.objective.api.CommitResponse",
  "eve_public.campaign.objective.api.requests_pb2.CommitRequest":
    "eve_public.campaign.objective.api.CommitResponse",
  "eve_public.campaign.objective.api.ResignRequest":
    "eve_public.campaign.objective.api.ResignResponse",
  "eve_public.campaign.objective.api.requests_pb2.ResignRequest":
    "eve_public.campaign.objective.api.ResignResponse",
  "eve_public.campaign.objective.api.RedeemRewardsRequest":
    "eve_public.campaign.objective.api.RedeemRewardsResponse",
  "eve_public.campaign.objective.api.requests_pb2.RedeemRewardsRequest":
    "eve_public.campaign.objective.api.RedeemRewardsResponse",
  "eve_public.campaign.objective.api.GetStatsRequest":
    "eve_public.campaign.objective.api.GetStatsResponse",
  "eve_public.campaign.objective.api.requests_pb2.GetStatsRequest":
    "eve_public.campaign.objective.api.GetStatsResponse",
  "eve_public.campaign.objective.api.GetParticipantStatsRequest":
    "eve_public.campaign.objective.api.GetParticipantStatsResponse",
  "eve_public.campaign.objective.api.requests_pb2.GetParticipantStatsRequest":
    "eve_public.campaign.objective.api.GetParticipantStatsResponse",
  "eve_public.campaign.contributionmethod.definition.api.GetAllRequest":
    "eve_public.campaign.contributionmethod.definition.api.GetAllResponse",
  "eve_public.campaign.contributionmethod.definition.api.requests_pb2.GetAllRequest":
    "eve_public.campaign.contributionmethod.definition.api.GetAllResponse",
  // Campaigns v2 (client build 3693310, campaigns/client/v2/messengers). The
  // emulator runs no v2 campaigns, so the list requests answer with an empty
  // success: no campaigns and no upcoming ones, no unredeemed rewards, no
  // event matcher definitions.
  "eve_public.campaign.api.GetAllForNamespaceRequest":
    "eve_public.campaign.api.GetAllForNamespaceResponse",
  "eve_public.campaign.api.GetAllUnredeemedParticipantRewardsRequest":
    "eve_public.campaign.api.GetAllUnredeemedParticipantRewardsResponse",
  "eve_public.campaign.trigger.eventmatch.definition.api.GetAllRequest":
    "eve_public.campaign.trigger.eventmatch.definition.api.GetAllResponse",
});

// Campaigns v2 requests that name a campaign, objective or track. With no v2
// campaigns running none of those identifiers exists, and the client maps a 404
// on each of these to its "not found" error (campaigns_messenger.py,
// objective_messenger.py, track_messenger.py), so that is the honest answer.
const NOT_FOUND_RESPONSE_TYPES = Object.freeze({
  "eve_public.campaign.api.GetStatusRequest":
    "eve_public.campaign.api.GetStatusResponse",
  "eve_public.campaign.objective.api.GetRequest":
    "eve_public.campaign.objective.api.GetResponse",
  "eve_public.campaign.objective.api.GetStatusRequest":
    "eve_public.campaign.objective.api.GetStatusResponse",
  "eve_public.campaign.objective.api.GetParticipantStatusRequest":
    "eve_public.campaign.objective.api.GetParticipantStatusResponse",
  "eve_public.campaign.track.api.GetTickingContributionsPredictionRequest":
    "eve_public.campaign.track.api.GetTickingContributionsPredictionResponse",
  "eve_public.campaign.track.api.RedeemParticipantRewardsRequest":
    "eve_public.campaign.track.api.RedeemParticipantRewardsResponse",
});

const HANDLED_REQUEST_TYPES = Object.freeze([
  ...Object.keys(REQUEST_RESPONSE_TYPES),
  ...Object.keys(NOT_FOUND_RESPONSE_TYPES),
]);

function createCampaignGatewayService(context) {
  const emptyPayload = context.emptyPayload || Buffer.alloc(0);
  return {
    name: "public-campaigns",
    handledRequestTypes: HANDLED_REQUEST_TYPES,
    getEmptySuccessResponseType(requestTypeName) {
      return REQUEST_RESPONSE_TYPES[requestTypeName] || null;
    },
    handleRequest(requestTypeName) {
      const notFoundResponseTypeName = NOT_FOUND_RESPONSE_TYPES[requestTypeName];
      if (notFoundResponseTypeName) {
        return {
          statusCode: 404,
          statusMessage: "campaign, objective or track not found",
          responseTypeName: notFoundResponseTypeName,
          responsePayloadBuffer: emptyPayload,
        };
      }
      const responseTypeName = REQUEST_RESPONSE_TYPES[requestTypeName];
      if (!responseTypeName) {
        return null;
      }
      return {
        statusCode: 200,
        statusMessage: "",
        responseTypeName,
        responsePayloadBuffer: emptyPayload,
      };
    },
  };
}

module.exports = {
  HANDLED_REQUEST_TYPES,
  NOT_FOUND_RESPONSE_TYPES,
  REQUEST_RESPONSE_TYPES,
  createCampaignGatewayService,
};
