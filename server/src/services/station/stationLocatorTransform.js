"use strict";

const { toFiniteNumber } = require("../../common/numbers");
const DEFAULT_POSITION = Object.freeze({ x: 0, y: 0, z: 0 });
const DEFAULT_FORWARD = Object.freeze({ x: 0, y: 0, z: 1 });
const DEFAULT_ROTATION = Object.freeze([0, 0, 0]);

function cloneVector(vector, fallback = DEFAULT_POSITION) {
  return {
    x: toFiniteNumber(vector && vector.x, fallback.x),
    y: toFiniteNumber(vector && vector.y, fallback.y),
    z: toFiniteNumber(vector && vector.z, fallback.z),
  };
}

function addVectors(left, right) {
  return {
    x: toFiniteNumber(left && left.x, 0) + toFiniteNumber(right && right.x, 0),
    y: toFiniteNumber(left && left.y, 0) + toFiniteNumber(right && right.y, 0),
    z: toFiniteNumber(left && left.z, 0) + toFiniteNumber(right && right.z, 0),
  };
}

function scaleVector(vector, scalar) {
  return {
    x: toFiniteNumber(vector && vector.x, 0) * scalar,
    y: toFiniteNumber(vector && vector.y, 0) * scalar,
    z: toFiniteNumber(vector && vector.z, 0) * scalar,
  };
}

function magnitude(vector) {
  const resolved = cloneVector(vector);
  return Math.sqrt((resolved.x ** 2) + (resolved.y ** 2) + (resolved.z ** 2));
}

function normalizeVector(vector, fallback = DEFAULT_FORWARD) {
  const resolved = cloneVector(vector, fallback);
  const length = magnitude(resolved);
  if (!Number.isFinite(length) || length <= 0) {
    return cloneVector(fallback);
  }
  return scaleVector(resolved, 1 / length);
}

function normalizeRotation(rotation) {
  if (!Array.isArray(rotation) || rotation.length < 3) {
    return [...DEFAULT_ROTATION];
  }

  return [
    toFiniteNumber(rotation[0], 0),
    toFiniteNumber(rotation[1], 0),
    toFiniteNumber(rotation[2], 0),
  ];
}

function quaternionFromYawPitchRollDegrees(rotation) {
  const [yawDegrees, pitchDegrees, rollDegrees] = normalizeRotation(rotation);
  const yaw = yawDegrees * (Math.PI / 180);
  const pitch = pitchDegrees * (Math.PI / 180);
  const roll = rollDegrees * (Math.PI / 180);
  const cy = Math.cos(yaw / 2);
  const sy = Math.sin(yaw / 2);
  const cp = Math.cos(pitch / 2);
  const sp = Math.sin(pitch / 2);
  const cr = Math.cos(roll / 2);
  const sr = Math.sin(roll / 2);
  return {
    w: cy * cp * cr + sy * sp * sr,
    x: cy * sp * cr + sy * cp * sr,
    y: sy * cp * cr - cy * sp * sr,
    z: cy * cp * sr - sy * sp * cr,
  };
}

function rotateVectorByQuaternion(quaternion, vector) {
  const resolvedVector = cloneVector(vector);
  const tx = 2 * (
    quaternion.y * resolvedVector.z - quaternion.z * resolvedVector.y
  );
  const ty = 2 * (
    quaternion.z * resolvedVector.x - quaternion.x * resolvedVector.z
  );
  const tz = 2 * (
    quaternion.x * resolvedVector.y - quaternion.y * resolvedVector.x
  );
  return {
    x:
      resolvedVector.x +
      quaternion.w * tx +
      (quaternion.y * tz - quaternion.z * ty),
    y:
      resolvedVector.y +
      quaternion.w * ty +
      (quaternion.z * tx - quaternion.x * tz),
    z:
      resolvedVector.z +
      quaternion.w * tz +
      (quaternion.x * ty - quaternion.y * tx),
  };
}

function rotateVectorByRotation(vector, rotation) {
  return rotateVectorByQuaternion(
    quaternionFromYawPitchRollDegrees(rotation),
    vector,
  );
}

module.exports = {
  DEFAULT_FORWARD, cloneVector, addVectors, scaleVector, magnitude, normalizeVector,
  normalizeRotation, rotateVectorByRotation,
};
