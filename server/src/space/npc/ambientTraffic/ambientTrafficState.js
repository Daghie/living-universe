const path = require("path");
const { createTableRepository } = require(path.join(__dirname, "../../../gameStore/tableRepository"));
const { createAmbientTrafficStorage } = require(path.join(__dirname, "ambientTrafficStorage"));

module.exports = createAmbientTrafficStorage(createTableRepository("in-space", { strict: true }));
