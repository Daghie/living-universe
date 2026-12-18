"""Read scanning contracts with the installed client's original bytecode."""

SCANNING_MODULES = {
    "inventory": "inventorycommon/const.pyj",
    "dogma": "dogma/const.pyj",
    "scanning": "probescanning/const.pyj",
    "formations": "probescanning/formations.pyj",
}


NATIVE_SCANNING = r"""
def export_scanning_contracts():
    import marshal, math, imp
    geo2 = imp.load_dynamic('_geo2', binary + '/_geo2.dll')
    builtins = dict(__builtins__) if isinstance(__builtins__, dict) else dict(__builtins__.__dict__)
    inventory = type(sys)('inventorycommon')
    dogma = type(sys)('dogma')
    scanning = type(sys)('probescanning')
    collections = type(sys)('collections')
    scanning.customFormations = type(sys)('probescanning.customFormations')

    # The client declares this namedtuple but does not use it to construct the
    # stock formations. Reject its use rather than emulate an unrelated helper.
    class UnusedFormation(object):
        def __init__(self, *args, **kwargs):
            raise TypeError('The client now constructs Formation objects; update the extractor')

    def unused_namedtuple(name, fields):
        if name != 'Formation' or fields != ['offsets', 'defaultSize']:
            raise TypeError('Unexpected namedtuple in client formations')
        return UnusedFormation

    collections.namedtuple = unused_namedtuple

    def import_scanning(name, globals=None, locals=None, fromlist=(), level=-1):
        modules = {'inventorycommon.const': inventory, 'dogma.const': dogma,
                   'geo2': geo2, 'math': math, 'collections': collections}
        if name == 'probescanning.const':
            return scanning.const if fromlist else scanning
        if name == 'probescanning.customFormations':
            return scanning.customFormations if fromlist else scanning
        if name not in modules:
            raise ImportError('Unexpected import in client scanning data: ' + name)
        return modules[name]

    builtins['__import__'] = import_scanning

    def module(name, key):
        result = type(sys)(name)
        result.__dict__['__builtins__'] = builtins
        exec marshal.loads(scanning_code_bytes[key][8:]) in result.__dict__
        return result

    inventory.const = module('inventorycommon.const', 'inventory')
    dogma.const = module('dogma.const', 'dogma')
    scanning.const = module('probescanning.const', 'scanning')
    formations = module('probescanning.formations', 'formations')
    scalar = lambda value: isinstance(value, (bool, int, long, float, basestring))
    constants = lambda source: dict((key, value) for key, value in source.__dict__.items()
                                    if not key.startswith('_') and scalar(value))
    result = {
        'constants': constants(scanning.const),
        'formationConstants': constants(formations),
        'formations': dict((str(key), [[list(position), size] for position, size in probes])
                           for key, probes in formations.formations.items()),
        'probeScanGroups': dict((str(key), sorted(values)) for key, values in scanning.const.probeScanGroups.items()),
        'signatureStrengthAttributes': sorted(scanning.const.probeScanCosmicSignatureAttributes),
        'inventoryGroups': dict((key, getattr(inventory.const, key)) for key in
                               ['groupCosmicSignature', 'groupCosmicAnomaly', 'groupScannerProbe', 'groupScanProbeLauncher']),
        'strengthAttributes': dict((key, getattr(dogma.const, key)) for key in
                                  ['attributeScanRadarStrength', 'attributeScanLadarStrength',
                                   'attributeScanMagnetometricStrength', 'attributeScanGravimetricStrength',
                                   'attributeScanAllStrength', 'attributeScanWormholeStrength']),
    }
    with open(output + '/probe-contracts.json', 'wb') as stream:
        stream.write(record_json(result))

export_scanning_contracts()
"""
