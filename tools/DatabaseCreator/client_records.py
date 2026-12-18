"""Decode the stock client records used by setup.

Binary FSD uses the installed native loaders. The other formats used by this
extract are plain pickles, the FSD-lite SQLite cache, and schema-based FSD.
"""

from collections import OrderedDict
from contextlib import closing
import io
import json
import pickle
import sqlite3
import struct


NATIVE_JSON = r"""
def record_json(value):
    # The stock ujson formatter rounds to five decimal places by default,
    # including rounding small coefficients to zero. Python 2.7 repr(float)
    # preserves the number on a JSON round trip; ujson is used only for strings.
    if value is None:
        return 'null'
    if isinstance(value, bool):
        return 'true' if value else 'false'
    if isinstance(value, (int, long)):
        return str(value)
    if isinstance(value, float):
        if value != value or value in (float('inf'), -float('inf')):
            raise ValueError('Non-finite number in client records')
        return repr(value)
    if isinstance(value, basestring):
        return ujson.dumps(value)
    if isinstance(value, (list, tuple)):
        return '[' + ','.join(record_json(item) for item in value) + ']'
    if isinstance(value, dict):
        if any(not isinstance(key, basestring) for key in value):
            raise TypeError('Non-string JSON key in client records')
        return '{' + ','.join(ujson.dumps(key) + ':' + record_json(value[key]) for key in sorted(value)) + '}'
    raise TypeError('Unsupported JSON value in client records: %s' % type(value))
"""


NATIVE_VALUES = r"""
def record_value(value, mapping_keys, field=None, integer_map_keys=True):
    kind = type(value)
    if value is None or isinstance(value, (bool, int, long, float, basestring)):
        return value
    if isinstance(value, (tuple, list)) or (kind.__module__ == 'cfsd' and kind.__name__ == 'list'):
        return [record_value(item, mapping_keys, integer_map_keys=integer_map_keys) for item in value]
    if kind.__name__.endswith('_vector') and hasattr(value, 'n_sequence_fields'):
        return [record_value(value[i], mapping_keys, integer_map_keys=integer_map_keys) for i in range(value.n_sequence_fields)]
    if kind is dict or (kind.__module__ == 'cfsd' and kind.__name__ == 'dict'):
        result = {}
        key_field = mapping_keys.get(field)
        for key in value.keys():
            if isinstance(key, bool) or not isinstance(key, (basestring, int, long)):
                raise TypeError('Unsupported native mapping key: %s' % type(key))
            if not (key_field or integer_map_keys) and not isinstance(key, basestring):
                raise TypeError('Unexpected non-string native mapping key: %s' % key)
            name = unicode(key)
            if name in result:
                raise ValueError('Duplicate JSON mapping key: %s' % name)
            decoded = record_value(value[key], mapping_keys, integer_map_keys=integer_map_keys)
            if key_field and isinstance(decoded, dict):
                decoded.setdefault(key_field, key)
            result[name] = decoded
        return result
    if kind.__module__.endswith('Loader'):
        fields = (name for name in dir(value) if not name.startswith('_'))
        return dict((name, record_value(getattr(value, name), mapping_keys, name, integer_map_keys)) for name in fields)
    raise TypeError('Unsupported native field type: %s' % kind)
"""


NATIVE_RECORDS = NATIVE_JSON + NATIVE_VALUES + r"""
for dataset in sorted(tasks):
    task = tasks[dataset]
    mapping_keys = task.get('mapping_keys', {})
    rows = __import__(task['loader']).load(task['path'])
    with open(output + '/' + dataset + '.jsonl', 'wb') as stream:
        keys = task.get('selected_keys')
        if keys is None:
            keys = sorted(rows.keys())
        for key in keys:
            try:
                value = record_value(rows[key], mapping_keys, integer_map_keys=task.get('integer_map_keys', True))
            except Exception as error:
                raise ValueError('%s[%s]: %s' % (dataset, key, error))
            row = dict(value, _key=key) if isinstance(value, dict) else {'_key': key, 'value': value}
            stream.write(record_json(row) + '\n')
"""


class DataUnpickler(pickle.Unpickler):
    def find_class(self, module, name):
        if module == "collections" and name == "OrderedDict":
            return OrderedDict
        raise pickle.UnpicklingError(f"Unexpected class in client static data: {module}.{name}")


def load_pickle(data):
    return DataUnpickler(io.BytesIO(data), encoding="utf-8").load()


def unpack_int(data, offset, limit, unsigned=False):
    if offset < 0 or offset + 4 > limit:
        raise ValueError("Truncated integer in client FSD data")
    return struct.unpack_from("<I" if unsigned else "<i", data, offset)[0]


def unpack_value(data, offset, limit, format):
    size = struct.calcsize("<" + format)
    if offset < 0 or offset + size > limit:
        raise ValueError("Truncated value in client FSD data")
    return struct.unpack_from("<" + format, data, offset)


def unsigned_int(schema):
    return schema.get("min", -1) >= 0 or schema.get("exclusiveMin", -2) >= -1


def read_fsd_value(data, offset, limit, schema):
    kind = schema["type"]
    if kind in {"int", "typeID", "localizationID", "fsdReference", "factionID"}:
        return unpack_int(data, offset, limit, unsigned=unsigned_int(schema))
    if kind == "bool":
        return unpack_value(data, offset, limit, "B")[0] == 255
    if kind == "float" or kind in {"vector2", "vector3", "vector4"}:
        count = 1 if kind == "float" else int(kind[-1])
        values = unpack_value(data, offset, limit, ("d" if schema.get("precision") == "double" else "f") * count)
        return values[0] if kind == "float" else list(values)
    if kind in {"string", "unicode", "resPath"}:
        count = unpack_int(data, offset, limit, unsigned=True)
        start = offset + 4
        if start + count > limit:
            raise ValueError("Truncated string in client FSD data")
        return data[start:start + count].decode("utf-8")
    if kind == "object":
        # V24.02 fsd/schemas/loaders/objectLoader.py: variable objects always
        # reserve eight bytes for optional-presence bits, even without options.
        offsets = {key: offset + relative for key, relative in schema["constantAttributeOffsets"].items()}
        if "size" in schema:
            if offset + schema["size"] > limit:
                raise ValueError("Truncated fixed object in client FSD data")
        else:
            header = offset + schema["endOfFixedSizeData"]
            bits = unpack_value(data, header, limit, "Q")[0]
            optional = schema["optionalValueLookups"]
            fields = [key for key in schema["attributesWithVariableOffsets"]
                      if key not in optional or bits & optional[key]]
            base = header + 8 + 4 * len(fields)
            if base > limit:
                raise ValueError("Truncated object offsets in client FSD data")
            for index, key in enumerate(fields):
                relative = unpack_int(data, header + 8 + 4 * index, base, unsigned=True)
                offsets[key] = base + relative
        result = {}
        for key, attribute in schema["attributes"].items():
            if key in offsets:
                result[key] = read_fsd_value(data, offsets[key], limit, attribute)
            elif "default" in attribute:
                result[key] = attribute["default"]
            elif not attribute.get("isOptional"):
                raise ValueError(f"Missing required client FSD object attribute: {key}")
        return result
    if kind == "list":
        fixed_length = "length" in schema
        count = schema["length"] if fixed_length else unpack_int(data, offset, limit, unsigned=True)
        start = offset if fixed_length else offset + 4
        stride = schema.get("fixedItemSize", 4)
        if start + count * stride > limit:
            raise ValueError("Truncated list in client FSD data")
        result = []
        for index in range(count):
            item_offset = start + index * stride
            if "fixedItemSize" not in schema:
                item_offset = offset + unpack_int(data, item_offset, limit, unsigned=True)
                if item_offset < start + count * stride:
                    raise ValueError("Invalid client FSD list offset")
            result.append(read_fsd_value(data, item_offset, limit, schema["itemTypes"]))
        return result
    if kind == "dict" and schema["keyTypes"].get("type") == "int" and schema["keyTypes"]["size"] == 4:
        footer = schema["keyFooter"]
        stride = footer["fixedItemSize"]
        fields = {"key": 0, "offset": 4}
        if stride == 12:
            fields["size"] = 8
        if stride not in (8, 12) or footer["itemTypes"]["constantAttributeOffsets"] != fields:
            raise ValueError("Unsupported client FSD dictionary index")
        end = offset + unpack_int(data, offset, limit, unsigned=True)
        footer_size = unpack_int(data, end, limit, unsigned=True)
        start = end - footer_size
        data_start = offset + 4
        if not data_start <= start < end:
            raise ValueError("Invalid client FSD dictionary index offset")
        count = unpack_int(data, start, end, unsigned=True)
        if footer_size != 4 + stride * count:
            raise ValueError("Invalid client FSD dictionary index length")
        result = {}
        key_format = "I" if unsigned_int(schema["keyTypes"]) else "i"
        offset_format = "II" if stride == 12 else "I"
        for key, relative, *sizes in struct.iter_unpack("<" + key_format + offset_format, memoryview(data)[start + 4:end]):
            value_offset = data_start + relative
            value_limit = value_offset + sizes[0] if sizes else start
            if not value_offset < value_limit <= start or key in result:
                raise ValueError("Invalid or repeated client FSD dictionary entry")
            result[key] = read_fsd_value(data, value_offset, value_limit, schema["valueTypes"])
        return result
    raise ValueError(f"Unsupported client FSD type: {kind}")


def read_fsd(data):
    size = unpack_int(data, 0, len(data), unsigned=True)
    if size > len(data) - 4:
        raise ValueError("Truncated client FSD schema")
    return read_fsd_value(data, 4 + size, len(data), load_pickle(data[4:4 + size]))


def read_cached_rows(path):
    # Immutable read avoids opening or creating SQLite sidecars in the cache.
    rows = {}
    with closing(sqlite3.connect(path.as_uri() + "?immutable=1&mode=ro", uri=True)) as database:
        for key, value in database.execute("SELECT key, value FROM cache"):
            key = int(key)
            if key in rows:
                raise ValueError(f"Repeated client cache key: {key}")
            rows[key] = json.loads(value)
    return rows


def client_rows(resource):
    if resource.extension == ".pickle":
        value = load_pickle(resource.path.read_bytes())
        if resource.name.startswith("localization_fsd_"):
            language, messages = value
            return {
                key: {"languageID": language, "text": text, "metadata": metadata, "tokens": tokens}
                for key, (text, metadata, tokens) in messages.items()
            }
        return value
    with resource.path.open("rb") as stream:
        if stream.read(16) == b"SQLite format 3\0":
            return read_cached_rows(resource.path)
    return read_fsd(resource.path.read_bytes())


def write_records(path, records):
    with path.open("w", encoding="utf-8", newline="\n") as stream:
        for key in sorted(records):
            value = records[key]
            row = dict(value, _key=key) if isinstance(value, dict) else {"_key": key, "value": value}
            stream.write(json.dumps(row, allow_nan=False, ensure_ascii=False, separators=(",", ":")) + "\n")
