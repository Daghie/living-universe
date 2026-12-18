"use strict";

const { StringDecoder } = require("node:string_decoder");

function readerError(message, cause = null) {
  const error = new Error(`LARGE_JSON_ARRAY_READ_FAILED: ${message}`,
    cause ? { cause } : undefined);
  error.code = "LARGE_JSON_ARRAY_READ_FAILED";
  return error;
}

function createLargeJsonArrayTableReader({ fs }) {
  if (!fs || typeof fs.openSync !== "function" || typeof fs.readSync !== "function") {
    throw new TypeError("large JSON array reader requires an fs dependency");
  }

  function read(filePath, arrayKey, options = {}) {
    const normalizedKey = String(arrayKey || "").trim();
    if (!normalizedKey) {
      throw new TypeError("large JSON array reader requires an array key");
    }
    const chunkBytes = Math.max(64 * 1024, Number(options.chunkBytes) || 1024 * 1024);
    const prefixLimitBytes = Math.max(
      chunkBytes,
      Number(options.prefixLimitBytes) || 4 * 1024 * 1024,
    );
    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(chunkBytes);
    const rows = [];
    const rowParts = [];
    let prefix = "";
    let header = null;
    let arrayStarted = false;
    let arrayClosed = false;
    let suffix = "";
    let inRow = false;
    let inString = false;
    let escaped = false;
    let depth = 0;
    // Where the array is between rows. A row or the closing bracket may follow the opening
    // bracket ("start"); a comma or the closing bracket follows a row ("separator"); only a
    // row follows a comma ("row"). This is what rejects `[{},]` and `[{}{}]` as JSON.parse does.
    let expect = "start";

    function appendRow() {
      const serialized = rowParts.join("");
      rowParts.length = 0;
      expect = "separator";
      let row;
      try {
        row = JSON.parse(serialized);
      } catch (error) {
        throw readerError(`invalid ${normalizedKey} row`, error);
      }
      if (!row || typeof row !== "object" || Array.isArray(row)) {
        throw readerError(`${normalizedKey} must contain JSON objects`);
      }
      rows.push(row);
    }

    function consumeArrayText(text) {
      let segmentStart = inRow ? 0 : -1;
      for (let index = 0; index < text.length; index += 1) {
        const character = text[index];
        if (arrayClosed) {
          suffix += text.slice(index);
          return;
        }
        if (!inRow) {
          if (/\s/.test(character)) {
            continue;
          }
          if (character === ",") {
            if (expect !== "separator") {
              throw readerError(`misplaced comma in ${normalizedKey} array`);
            }
            expect = "row";
            continue;
          }
          if (character === "]") {
            if (expect === "row") {
              throw readerError(`trailing comma in ${normalizedKey} array`);
            }
            arrayClosed = true;
            suffix += text.slice(index + 1);
            return;
          }
          if (character !== "{") {
            throw readerError(`unexpected token in ${normalizedKey} array`);
          }
          if (expect === "separator") {
            throw readerError(`missing comma between ${normalizedKey} rows`);
          }
          inRow = true;
          inString = false;
          escaped = false;
          depth = 1;
          segmentStart = index;
          continue;
        }

        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (character === "\\") {
            escaped = true;
          } else if (character === "\"") {
            inString = false;
          }
          continue;
        }
        if (character === "\"") {
          inString = true;
        } else if (character === "{" || character === "[") {
          depth += 1;
        } else if (character === "}" || character === "]") {
          depth -= 1;
          if (depth < 0 || (depth === 0 && character !== "}")) {
            throw readerError(`unbalanced ${normalizedKey} row`);
          }
          if (depth === 0) {
            rowParts.push(text.slice(segmentStart, index + 1));
            appendRow();
            inRow = false;
            segmentStart = -1;
          }
        }
      }
      if (inRow && segmentStart >= 0) {
        rowParts.push(text.slice(segmentStart));
      }
    }

    function consume(text) {
      if (arrayStarted) {
        consumeArrayText(text);
        return;
      }
      prefix += text;
      if (Buffer.byteLength(prefix, "utf8") > prefixLimitBytes) {
        throw readerError(`${normalizedKey} array was not found within the prefix limit`);
      }
      const marker = new RegExp(`${JSON.stringify(normalizedKey)}\\s*:\\s*\\[`);
      const match = marker.exec(prefix);
      if (!match) return;
      const openingBracket = match.index + match[0].lastIndexOf("[");
      try {
        header = JSON.parse(prefix.slice(0, openingBracket + 1) + "]}");
      } catch (error) {
        throw readerError(`invalid JSON object prefix for ${normalizedKey}`, error);
      }
      if (!header || !Array.isArray(header[normalizedKey])) {
        throw readerError(`${normalizedKey} prefix did not produce an array`);
      }
      arrayStarted = true;
      const remainder = prefix.slice(openingBracket + 1);
      prefix = "";
      consumeArrayText(remainder);
    }

    let handle = null;
    let bytes = 0;
    try {
      handle = fs.openSync(filePath, "r");
      for (;;) {
        const count = fs.readSync(handle, buffer, 0, buffer.length, null);
        if (count === 0) break;
        bytes += count;
        consume(decoder.write(buffer.subarray(0, count)));
      }
      consume(decoder.end());
    } catch (error) {
      if (error && error.code === "LARGE_JSON_ARRAY_READ_FAILED") throw error;
      throw readerError(`could not read ${filePath}`, error);
    } finally {
      if (handle !== null) fs.closeSync(handle);
    }

    if (!arrayStarted || !arrayClosed || inRow || inString || depth !== 0) {
      throw readerError(`incomplete ${normalizedKey} array`);
    }
    if (!/^\s*}\s*$/.test(suffix)) {
      throw readerError(`${normalizedKey} must be the final object member`);
    }
    header[normalizedKey] = rows;
    if (
      Number.isInteger(header.count) && header.count >= 0 &&
      header.count !== rows.length
    ) {
      throw readerError(
        `${normalizedKey} count ${header.count} does not match ${rows.length} rows`,
      );
    }
    return { data: header, bytes };
  }

  return Object.freeze({ read });
}

module.exports = {
  createLargeJsonArrayTableReader,
};
