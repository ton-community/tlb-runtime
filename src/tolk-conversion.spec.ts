import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect } from '@jest/globals';
import { Address, beginCell } from '@ton/core';

import { runtimeBy, TLBSchemaError } from './index';
import { abiToTLB, TolkABI } from './tolk-abi';

const base = (unique_types: TolkABI['unique_types'], declarations: TolkABI['declarations']): TolkABI => ({
    abi_schema_version: '1.0',
    contract_name: 'Test',
    unique_types,
    declarations,
});

it.each([null, new Address(0, Buffer.alloc(32, 1))])(
    'reads compiler-emitted alias tags and optional address %s',
    (address) => {
        const abi: TolkABI = JSON.parse(
            readFileSync(resolve(__dirname, '../testdata/tolk/AliasAddress.abi.json'), 'utf8'),
        );
        const runtime = runtimeBy(abiToTLB(abi));
        // Tolk 1.5 emits x{1107} for the first two fields of example().
        const cell = beginCell().storeUint(0x1107, 16).storeAddress(address).endCell();
        const data = runtime.decodeCell(cell, { rootType: 'Store', exact: true });
        expect(data.choice).toMatchObject({ x: 7 });
        expect(runtime.encodeCell(data).equals(cell)).toBe(true);
    },
);

it('rejects unsupported nullLiteral unions, wide enum tags, and physical kind fields', () => {
    const nullUnion = base(
        [
            { kind: 'AliasRef', alias_name: 'Choice' },
            { kind: 'StructRef', struct_name: 'A' },
            { kind: 'nullLiteral' },
            {
                kind: 'union',
                variants: [
                    { variant_ty_idx: 1, prefix_num: 0, prefix_len: 1 },
                    { variant_ty_idx: 2, prefix_num: 1, prefix_len: 1 },
                ],
            },
        ],
        [
            { kind: 'alias', name: 'Choice', ty_idx: 0, target_ty_idx: 3 },
            { kind: 'struct', name: 'A', ty_idx: 1, fields: [] },
        ],
    );
    expect(() => abiToTLB(nullUnion)).toThrow(/nullLiteral/);
    const wide = base(
        [
            { kind: 'EnumRef', enum_name: 'Status' },
            { kind: 'uintN', n: 64 },
        ],
        [{ kind: 'enum', name: 'Status', ty_idx: 0, encoded_as_ty_idx: 1, members: [{ name: 'ok', value: '4660' }] }],
    );
    expect(() => abiToTLB(wide)).toThrow(TLBSchemaError);
    const physicalKind = base(
        [
            { kind: 'StructRef', struct_name: 'Store' },
            { kind: 'uintN', n: 8 },
        ],
        [{ kind: 'struct', name: 'Store', ty_idx: 0, fields: [{ name: 'kind', ty_idx: 1 }] }],
    );
    expect(() => abiToTLB(physicalKind)).toThrow(/physical field conflicts/);
});

it('round-trips an underscored struct and enum as independent roots', () => {
    const abi = base(
        [
            { kind: 'uintN', n: 8 },
            { kind: 'EnumRef', enum_name: 'Op_Code' },
            { kind: 'StructRef', struct_name: 'Storage_v2' },
        ],
        [
            { kind: 'enum', ty_idx: 1, name: 'Op_Code', encoded_as_ty_idx: 0, members: [{ name: 'A', value: 7 }] },
            { kind: 'struct', ty_idx: 2, name: 'Storage_v2', fields: [{ name: 'op', ty_idx: 1 }] },
        ],
    );
    const runtime = runtimeBy(abiToTLB(abi));
    const cell = beginCell().storeUint(7, 8).endCell();
    for (const rootType of ['StorageXv2', 'OpXCode']) {
        const data = runtime.decodeCell(cell, { rootType, exact: true });
        expect(runtime.encodeCell(data).equals(cell)).toBe(true);
    }
});

it('keeps an untagged struct distinct from its tagged union variant and an existing root', () => {
    const abi = base(
        [
            { kind: 'uintN', n: 32 },
            { kind: 'StructRef', struct_name: 'Msg_inc' },
            { kind: 'StructRef', struct_name: 'MsgXinc' },
            { kind: 'AliasRef', alias_name: 'Msg' },
            {
                kind: 'union',
                variants: [
                    { variant_ty_idx: 1, prefix_num: 0, prefix_len: 1 },
                    { variant_ty_idx: 2, prefix_num: 1, prefix_len: 1 },
                ],
            },
        ],
        [
            { kind: 'struct', name: 'Msg_inc', ty_idx: 1, fields: [{ name: 'x', ty_idx: 0 }] },
            { kind: 'struct', name: 'MsgXinc', ty_idx: 2, fields: [] },
            { kind: 'alias', name: 'Msg', ty_idx: 3, target_ty_idx: 4 },
        ],
    );
    const runtime = runtimeBy(abiToTLB(abi));
    const payload = beginCell().storeUint(5, 32).endCell();
    for (const [rootType, cell] of [
        ['MsgXincX', payload],
        ['MsgXinc', beginCell().endCell()],
        ['Msg', beginCell().storeBit(0).storeSlice(payload.beginParse()).endCell()],
    ] as const) {
        const data = runtime.decodeCell(cell, { rootType, exact: true });
        expect(runtime.encodeCell(data).equals(cell)).toBe(true);
    }
});

function getterABI(): TolkABI {
    return {
        ...base(
            [
                { kind: 'StructRef', struct_name: 'Storage' },
                { kind: 'uintN', n: 32 },
                { kind: 'StructRef', struct_name: 'Info' },
                { kind: 'int' },
            ],
            [
                { kind: 'struct', name: 'Storage', ty_idx: 0, fields: [{ name: 'count', ty_idx: 1 }] },
                { kind: 'struct', name: 'Info', ty_idx: 2, fields: [{ name: 'total', ty_idx: 3 }] },
            ],
        ),
        get_methods: [{ name: 'info', return_ty_idx: 2, parameters: [] }],
    };
}

it.each([
    { storage: { storage_ty_idx: 0 } },
    { storage: { storage_at_deployment_ty_idx: 0 } },
    { incoming_messages: [{ body_ty_idx: 0 }] },
    { incoming_external: [{ body_ty_idx: 0 }] },
    { outgoing_messages: [{ body_ty_idx: 0 }] },
    { emitted_events: [{ body_ty_idx: 0 }] },
])('exports a serialized root alongside a stack-only getter: %j', (roots) => {
    const schema = abiToTLB({ ...getterABI(), ...roots });
    expect(schema).toBe('_#_ count:uint32 = Storage;');
    const cell = beginCell().storeUint(42, 32).endCell();
    expect(runtimeBy(schema).decodeCell(cell)).toEqual({ kind: 'Storage', count: 42 });
});

it('rejects a getter type when its layout is also needed by storage', () => {
    const abi = getterABI();
    abi.storage = { storage_ty_idx: 0 };
    abi.unique_types.push({ kind: 'cellOf', inner_ty_idx: 2 });
    abi.declarations[0].fields = [{ name: 'info', ty_idx: 4 }];
    expect(() => abiToTLB(abi)).toThrow(new TLBSchemaError('Tolk ABI: Info.total: unsupported field type int'));
});

it('preserves string content across different snake chunk boundaries', () => {
    const abi = base(
        [{ kind: 'string' }, { kind: 'StructRef', struct_name: 'Text' }],
        [{ kind: 'struct', ty_idx: 1, name: 'Text', fields: [{ name: 's', ty_idx: 0 }] }],
    );
    const runtime = runtimeBy(abiToTLB(abi));
    const tail = beginCell().storeStringTail('lo').endCell();
    const split = beginCell().storeStringTail('hel').storeRef(tail).endCell();
    const original = beginCell().storeRef(split).endCell();
    const data = runtime.decodeCell(original, { rootType: 'Text', exact: true });
    expect(data.s).toBe('hello');
    const encoded = runtime.encodeCell(data);
    expect(encoded.equals(beginCell().storeStringRefTail('hello').endCell())).toBe(true);
    expect(encoded.equals(original)).toBe(false);
});

it('exports an unnamed storage layout and rejects an unencodable storage type', () => {
    const abi = getterABI();
    abi.storage = { storage_ty_idx: 1 };
    const rt = runtimeBy(abiToTLB(abi));
    const cell = beginCell().storeUint(42, 32).endCell();
    const data = rt.decodeCell(cell, { exact: true });
    expect(data.value).toBe(42);
    expect(rt.encodeCell(data).equals(cell)).toBe(true);
    abi.storage = { storage_ty_idx: 3 };
    expect(() => abiToTLB(abi)).toThrow(/unsupported field type int/);
});
