"""Export the stock client's SKINR skill constants."""

COSMETIC_MODULES = {
    "inventory": "inventorycommon/const.pyj",
    "sequencing": "cosmetics/common/ships/skins/static_data/sequencing_const.pyj",
    "trading": "cosmetics/common/ships/skins/static_data/trading_const.pyj",
    "savedDesigns": "cosmetics/common/ships/skins/static_data/saved_designs_const.pyj",
}


NATIVE_COSMETICS = r"""
def export_cosmetic_contracts():
    import marshal
    inventory = type(sys)('inventorycommon.const')
    exec marshal.loads(cosmetic_code_bytes['inventory'][8:]) in inventory.__dict__
    parent = type(sys)('eve.common.lib')
    # appConst imports these type IDs from inventorycommon.const. None of the
    # skill symbols used by these modules is redefined by appConst in V24.02.
    parent.appConst = inventory
    builtins = dict(__builtins__) if isinstance(__builtins__, dict) else dict(__builtins__.__dict__)

    def import_cosmetics(name, *args):
        if name == 'eve.common.lib':
            return parent
        raise ImportError('Unexpected import in client cosmetic constants: ' + name)

    builtins['__import__'] = import_cosmetics
    result = {}
    for name in ['sequencing', 'trading', 'savedDesigns']:
        scope = {'__builtins__': builtins}
        exec marshal.loads(cosmetic_code_bytes[name][8:]) in scope
        result[name] = dict((key, record_value(value, {})) for key, value in scope.items()
                            if not key.startswith('_') and key != 'appConst')
    with open(output + '/skinr-contracts.json', 'wb') as stream:
        stream.write(record_json(result))

export_cosmetic_contracts()
"""
