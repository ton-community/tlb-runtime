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
