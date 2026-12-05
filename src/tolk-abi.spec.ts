import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Address, beginCell, Dictionary } from '@ton/core';

import { runtimeBy, TLBSchemaError } from './index';
import { abiToTLB, type TolkABI } from './tolk-abi';

const fixture = (name = 'Counter'): TolkABI =>
    JSON.parse(readFileSync(resolve(__dirname, '../testdata/tolk/' + name + '.abi.json'), 'utf8'));

it('reads and writes the compiler-generated Counter storage layout', () => {
    const runtime = runtimeBy(abiToTLB(fixture()));
    const balances = Dictionary.empty(Dictionary.Keys.Uint(16), Dictionary.Values.Uint(32)).set(4, 99);
    const note = beginCell().storeStringRefTail('hello').storeCoins(1000).storeDict(balances).storeUint(7, 8).endCell();
    const storage = beginCell()
        .storeUint(7, 32)
        .storeUint(0x43, 8)
        .storeBit(true)
        .storeBit(true)
        .storeRef(note)
        .endCell();
    const data = runtime.decodeCell(storage, { rootType: 'Storage', exact: true });
    expect(runtime.encodeCell(data).equals(storage)).toBe(true);
});

it('preserves the OwnerCounter message prefix', () => {
    const runtime = runtimeBy(abiToTLB(fixture('OwnerCounter')));
    const cell = beginCell().storeUint(0x7e8764ef, 32).storeUint(3, 32).endCell();
    const data = runtime.decodeCell(cell, { rootType: 'IncreaseCounter', exact: true });
    expect(data.increaseBy).toBe(3);
    expect(runtime.encodeCell(data).equals(cell)).toBe(true);
});

it.each([
    (abi: TolkABI) => {
        abi.abi_schema_version = '2.0';
    },
    (abi: TolkABI) => {
        abi.declarations[0].custom_pack_unpack = {};
    },
    (abi: TolkABI) => {
        abi.declarations[0].ty_idx = 1000;
    },
    (abi: TolkABI) => {
        abi.unique_types[abi.declarations[0].ty_idx as number].kind = 'unknown';
    },
])('returns a schema error for an incompatible ABI', (change) => {
    const abi = fixture();
    change(abi);
    expect(() => abiToTLB(abi)).toThrow(TLBSchemaError);
});

it.each(['Foo_variant0', 'Variant0', 'Foo_123', 'Foo_'])('round-trips both union tags alongside %s', (name) => {
    const abi: TolkABI = {
        abi_schema_version: '1.0',
        contract_name: '',
        unique_types: [
            { kind: 'uintN', n: 8 },
            { kind: 'StructRef', struct_name: name },
            { kind: 'AliasRef', alias_name: 'Foo' },
            {
                kind: 'union',
                variants: [
                    { variant_ty_idx: 0, prefix_num: 0, prefix_len: 1 },
                    { variant_ty_idx: 1, prefix_num: 1, prefix_len: 1 },
                ],
            },
        ],
        declarations: [
            { kind: 'struct', name, ty_idx: 1, fields: [] },
            { kind: 'alias', name: 'Foo', ty_idx: 2, target_ty_idx: 3 },
        ],
    };
    const r = runtimeBy(abiToTLB(abi));
    const kinds = [beginCell().storeBit(0).storeUint(42, 8).endCell(), beginCell().storeBit(1).endCell()].map(
        (cell) => {
            const data = r.decodeCell(cell, { rootType: 'Foo', exact: true });
            expect(r.encodeCell(data).equals(cell)).toBe(true);
            return data.kind;
        },
    );
    expect(new Set(kinds).size).toBe(2);
});

it.each([
    [[], 8],
    [[{ name: 'A', value: '' }], 8],
    [[{ name: 'A', value: ' 0' }], 8],
    [
        [
            { name: 'A', value: '0' },
            { name: 'A', value: '1' },
        ],
        8,
    ],
    [[{ name: 'A', value: '0' }], 257],
] as const)('rejects invalid enum members %j or unsigned width %i', (members, n) => {
    const abi = fixture();
    const decl = abi.declarations.find((d) => d.kind === 'enum')!;
    decl.members = members;
    abi.unique_types[decl.encoded_as_ty_idx as number].n = n;
    expect(() => abiToTLB(abi)).toThrow(TLBSchemaError);
});

function recordABI(field: TolkABI['unique_types'][number], name = 'Record'): TolkABI {
    return {
        abi_schema_version: '1.0',
        contract_name: '',
        unique_types: [{ kind: 'uintN', n: 8 }, field, { kind: 'StructRef', struct_name: name }],
        declarations: [{ kind: 'struct', name, ty_idx: 2, fields: [{ name: 'value', ty_idx: 1 }] }],
    };
}

it.each(['Any', 'VarInteger'])('rejects a declaration shadowing built-in %s', (name) => {
    expect(() => abiToTLB(recordABI({ kind: 'bool' }, name))).toThrow(TLBSchemaError);
});

it('rejects a physical field shadowing an implicit constant at import', () => {
    const abi = recordABI({ kind: 'bool' });
    abi.declarations[0].tlb_implicit_constants = [{ name: 'value', value: 1 }];
    expect(() => abiToTLB(abi)).toThrow(/duplicate field value/);
});

it.each([
    { kind: 'nullable', inner_ty_idx: 0 },
    {
        kind: 'union',
        variants: [
            { variant_ty_idx: 0, prefix_num: 0, prefix_len: 1 },
            { variant_ty_idx: 0, prefix_num: 1, prefix_len: 1 },
        ],
    },
])('keeps helper names when unrelated type indices shift', (field) => {
    const abi = recordABI(field);
    const schema = abiToTLB(abi);
    abi.unique_types.unshift({ kind: 'bool' });
    abi.declarations[0].ty_idx = 3;
    abi.declarations[0].fields = [{ name: 'value', ty_idx: 2 }];
    if (field.variants) field.variants.forEach((v) => v.variant_ty_idx++);
    else field.inner_ty_idx = 1;
    expect(abiToTLB(abi)).toBe(schema);
});

it('uses addr_none and the internal address itself for Tolk address?', () => {
    const abi = recordABI({ kind: 'nullable', inner_ty_idx: 0 });
    abi.unique_types[0] = { kind: 'address' };
    const r = runtimeBy(abiToTLB(abi));
    for (const address of [null, new Address(0, Buffer.alloc(32, 7))]) {
        const cell = beginCell().storeAddress(address).endCell();
        const data = r.decodeCell(cell, { rootType: 'Record', exact: true });
        expect(r.encodeCell(data).equals(cell)).toBe(true);
    }
});
