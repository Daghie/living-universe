"use strict";

// Dogma modifier operators, numbered as the client numbers them in
// tools/ClientCodeGrabber/Latest/dogma/const.py (build 3396210):
//
//   dgmAssPreAssignment = -1   dgmAssPostMul = 4
//   dgmAssPreMul = 0           dgmAssPostDiv = 5
//   dgmAssPreDiv = 1           dgmAssPostPercent = 6
//   dgmAssModAdd = 2           dgmAssPostAssignment = 7
//   dgmAssModSub = 3           dgmAssPostPercentUnNerfed = 8
//
// SDE modifierInfo rows carry these numbers. Every file that builds or applies
// Dogma modifier entries takes its operator numbers from here, so one table
// decides what each number means.
const DOGMA_OPERATION = Object.freeze({
  PRE_ASSIGNMENT: -1,
  PRE_MUL: 0,
  PRE_DIV: 1,
  MOD_ADD: 2,
  MOD_SUB: 3,
  POST_MUL: 4,
  POST_DIV: 5,
  POST_PERCENT: 6,
  POST_ASSIGNMENT: 7,
  POST_PERCENT_UNNERFED: 8,
});

// Dbuff collections name their operation instead of numbering it. The client
// turns the name into one of the operators above in dbuff/storage.py
// (OPERATION_IDS_BY_NAME, DbuffCollection.operation). The stored number in an
// older import can be wrong, so the name decides.
const DOGMA_OPERATION_BY_DBUFF_NAME = Object.freeze({
  PreAssignment: DOGMA_OPERATION.PRE_ASSIGNMENT,
  PreMul: DOGMA_OPERATION.PRE_MUL,
  PreDiv: DOGMA_OPERATION.PRE_DIV,
  ModAdd: DOGMA_OPERATION.MOD_ADD,
  ModSub: DOGMA_OPERATION.MOD_SUB,
  PostMul: DOGMA_OPERATION.POST_MUL,
  PostDiv: DOGMA_OPERATION.POST_DIV,
  PostPercent: DOGMA_OPERATION.POST_PERCENT,
  PostAssignment: DOGMA_OPERATION.POST_ASSIGNMENT,
});

module.exports = {
  DOGMA_OPERATION,
  DOGMA_OPERATION_BY_DBUFF_NAME,
};
