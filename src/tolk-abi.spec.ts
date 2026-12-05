import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Address, beginCell, Dictionary } from '@ton/core';

import './type-export';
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
    [[{ name: 'A', value: '256' }], 8],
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

it.each([1, 2 ** 32])('rejects an experimental TL-B implicit constant (%i)', (value) => {
    const abi = recordABI({ kind: 'bool' });
    abi.declarations[0].tlb_implicit_constants = [{ name: 'n', value }];
    expect(() => abiToTLB(abi)).toThrow(/tlb_implicit_constants/);
});

it('rejects duplicate physical fields', () => {
    const abi = recordABI({ kind: 'bool' });
    abi.declarations[0].fields = Array(2).fill({ name: 'value', ty_idx: 1 });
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

it('reports a compiler ABI with empty root metadata', () => {
    const abi = fixture();
    abi.storage = {};
    abi.incoming_messages = [];
    expect(() => abiToTLB(abi)).toThrow(
        new TLBSchemaError('Tolk ABI: no serialized roots (storage, messages or events)'),
    );
});

it.each([
    { kind: 'nullable', inner_ty_idx: 0 },
    { kind: 'addressOpt' },
    {
        kind: 'union',
        variants: [
            { variant_ty_idx: 0, prefix_num: 0, prefix_len: 1 },
            { variant_ty_idx: 0, prefix_num: 1, prefix_len: 1 },
        ],
    },
])('keeps decoded storage data when an earlier message uses the same $kind', (field) => {
    const abi = recordABI(field, 'Storage');
    abi.storage = { storage_ty_idx: 2 };
    const builder = beginCell().storeBit(0);
    if (field.kind === 'addressOpt') builder.storeBit(0);
    if (field.kind === 'union') builder.storeUint(42, 8);
    const cell = builder.endCell();
    const decode = () => runtimeBy(abiToTLB(abi)).decodeCell(cell, { rootType: 'Storage', exact: true });
    const before = decode();
    abi.unique_types.push({ kind: 'StructRef', struct_name: 'Notify' });
    abi.declarations.unshift({ name: 'Notify', kind: 'struct', ty_idx: 3, fields: [{ name: 'attached', ty_idx: 1 }] });
    abi.outgoing_messages = [{ body_ty_idx: 3 }];
    expect(decode()).toEqual(before);
});

it.each([{ kind: 'addressOpt' }, { kind: 'nullable', inner_ty_idx: 0 }])(
    'decodes an Owner alias to $kind without an extra wrapper',
    (target) => {
        const abi: TolkABI = {
            abi_schema_version: '1.0',
            contract_name: '',
            unique_types: [{ kind: 'address' }, target, { kind: 'AliasRef', alias_name: 'Owner' }],
            declarations: [{ kind: 'alias', name: 'Owner', ty_idx: 2, target_ty_idx: 1 }],
        };
        const r = runtimeBy(abiToTLB(abi));
        for (const address of [null, new Address(0, Buffer.alloc(32, 7))]) {
            const cell = beginCell().storeAddress(address).endCell();
            const data = r.decodeCell(cell, { rootType: 'Owner', exact: true });
            expect(data.kind).toBe(address ? 'Owner_just' : 'Owner_nothing');
            expect(r.encodeCell(data).equals(cell)).toBe(true);
        }
    },
);

it('accepts the Grams amount layout and rejects a different width', () => {
    const abi = recordABI({ kind: 'varuintN', n: 16 }, 'Grams');
    abi.declarations[0].fields = [{ name: 'amount', ty_idx: 1 }];
    expect(abiToTLB(abi)).toContain('amount:(VarUInteger 16) = Grams;');
    abi.unique_types[1].n = 32;
    expect(() => abiToTLB(abi)).toThrow(/Grams: expected amount/);
});

it('requires both one-bit Bool constructors', () => {
    const abi: TolkABI = {
        abi_schema_version: '1.0',
        contract_name: '',
        unique_types: [
            { kind: 'AliasRef', alias_name: 'Bool' },
            {
                kind: 'union',
                variants: [
                    { variant_ty_idx: 2, prefix_num: 0, prefix_len: 1 },
                    { variant_ty_idx: 3, prefix_num: 1, prefix_len: 1 },
                ],
            },
            { kind: 'StructRef', struct_name: 'Bool_bool_false' },
            { kind: 'StructRef', struct_name: 'Bool_bool_true' },
        ],
        declarations: [
            { kind: 'alias', name: 'Bool', ty_idx: 0, target_ty_idx: 1 },
            { kind: 'struct', name: 'Bool_bool_false', ty_idx: 2, fields: [] },
            { kind: 'struct', name: 'Bool_bool_true', ty_idx: 3, fields: [] },
        ],
    };
    expect(abiToTLB(abi)).toContain('bool_true$1 = Bool;');
    abi.unique_types[1].variants = [{ variant_ty_idx: 2, prefix_num: 0, prefix_len: 1 }];
    expect(() => abiToTLB(abi)).toThrow(/Bool: expected false and true/);
});

it('rejects an instantiation whose template is missing or uses a custom serializer', () => {
    const abi = fixture();
    const template = abi.declarations.find((d) => d.name === 'Box')!;
    template.custom_pack_unpack = { pack_to_builder: true };
    expect(() => abiToTLB(abi)).toThrow(/Box: custom serialization/);
    abi.declarations = abi.declarations.filter((d) => d !== template);
    expect(() => abiToTLB(abi)).toThrow(/missing template/);
});

it('uses address tags for a nullable chain of named aliases', () => {
    const abi = recordABI({ kind: 'nullable', inner_ty_idx: 4 });
    abi.unique_types[0] = { kind: 'address' };
    for (const [i, name] of ['First', 'Second'].entries()) {
        abi.unique_types.push({ kind: 'AliasRef', alias_name: name });
        abi.declarations.push({ kind: 'alias', name, ty_idx: 3 + i, target_ty_idx: i === 0 ? 0 : 3 });
    }
    const runtime = runtimeBy(abiToTLB(abi));
    for (const address of [null, new Address(0, Buffer.alloc(32, 7))]) {
        const cell = beginCell().storeAddress(address).endCell();
        const value = runtime.decodeCell(cell, { rootType: 'Record', exact: true });
        expect(runtime.encodeCell(value).equals(cell)).toBe(true);
    }
});

it('keeps distinct anonymous unions with the same variants but different tag widths', () => {
    const union = (width: number) => ({
        kind: 'union',
        variants: [0, 1].map((bit) => ({ variant_ty_idx: 0, prefix_num: bit, prefix_len: width })),
    });
    const abi = recordABI(union(1));
    abi.unique_types.push(union(2));
    abi.declarations[0].fields = [
        { name: 'a', ty_idx: 1 },
        { name: 'b', ty_idx: 3 },
    ];
    const runtime = runtimeBy(abiToTLB(abi));
    const cell = beginCell().storeBit(0).storeUint(42, 8).storeUint(0, 2).storeUint(42, 8).endCell();
    const data = runtime.decodeCell(cell, { rootType: 'Record', exact: true });
    expect(data.a).not.toEqual(data.b);
    expect(runtime.encodeCell(data).equals(cell)).toBe(true);
});

it.each([
    [1, [0, 1], 'TolkUnionOfuint8Oruint16'],
    [2, [0, 1], 'TolkUnionOfuint8Oruint16WithTags00And01'],
    [2, [1, 0], 'TolkUnionOfuint8Oruint16WithTags01And00'],
] as const)('names the public union for %i-bit tags %j', (width, tags, name) => {
    const variants = tags.map((tag, i) => ({ variant_ty_idx: i === 0 ? 0 : 3, prefix_num: tag, prefix_len: width }));
    const abi = recordABI({ kind: 'union', variants });
    abi.unique_types.push({ kind: 'uintN', n: 16 });
    const runtime = runtimeBy(abiToTLB(abi));
    const cell = beginCell().storeUint(tags[1], width).storeUint(256, 16).endCell();
    const data = runtime.decodeCell(cell, { rootType: 'Record', exact: true });
    expect(data.value).toEqual({ kind: name + '_variant1', value: 256 });
    expect(runtime.encodeCell(data).equals(cell)).toBe(true);
    expect(runtime.toTypeScript()).toContain('type ' + name + ' =');
    expect(runtime.toJSONSchema().definitions).toHaveProperty(name);
});

it.each([
    [{ kind: 'nullable', inner_ty_idx: 3 }, 'TolkMaybeExpr'],
    [
        {
            kind: 'union',
            variants: [
                { variant_ty_idx: 0, prefix_num: 0, prefix_len: 1 },
                { variant_ty_idx: 3, prefix_num: 1, prefix_len: 1 },
            ],
        },
        'TolkUnion',
    ],
] as const)('uses a compact shape digest for a compound $kind helper', (field, prefix) => {
    const abi = recordABI(field);
    abi.unique_types.push({ kind: 'mapKV', key_ty_idx: 0, value_ty_idx: 0 });
    expect(abiToTLB(abi)).toMatch(new RegExp('value:' + prefix + '[0-9a-f]{12} = Record;'));
});

it('keeps union kinds distinct when a variant name contains the Or separator', () => {
    const abi = recordABI({ kind: 'bool' });
    for (const name of ['AOrB', 'C', 'A', 'BOrC']) {
        const ty_idx = abi.unique_types.push({ kind: 'StructRef', struct_name: name }) - 1;
        abi.declarations.push({ kind: 'struct', name, ty_idx, fields: [] });
    }
    const fields = (
        [
            ['first', 3],
            ['second', 5],
        ] as const
    ).map(([name, index]) => {
        const variants = [0, 1].map((bit) => ({ variant_ty_idx: index + bit, prefix_len: 1, prefix_num: bit }));
        return { name, ty_idx: abi.unique_types.push({ kind: 'union', variants }) - 1 };
    });
    const decode = () =>
        runtimeBy(abiToTLB(abi)).decodeCell(beginCell().storeUint(0, 2).endCell(), { rootType: 'Record', exact: true });
    abi.declarations[0].fields = fields;
    const before = decode();
    expect(before.first).not.toEqual(before.second);
    abi.declarations[0].fields = fields.slice().reverse();
    expect(decode()).toEqual(before);
});

it('names an inline union of tagged messages after their types and preserves each opcode', () => {
    const messages = [
        ['IncreaseCounter', 0x7e8764ef, 'increaseCounter'],
        ['ResetCounter', 0x3a752f06, 'resetCounter'],
    ] as const;
    const variants = messages.map(([, opcode], i) => ({ variant_ty_idx: 3 + i, prefix_num: opcode, prefix_len: 32 }));
    const abi = recordABI({ kind: 'union', variants });
    for (const [name, opcode] of messages) {
        const ty_idx = abi.unique_types.push({ kind: 'StructRef', struct_name: name }) - 1;
        abi.declarations.push({
            kind: 'struct',
            name,
            ty_idx,
            prefix: { prefix_num: opcode, prefix_len: 32 },
            fields: [],
        });
    }
    const runtime = runtimeBy(abiToTLB(abi));
    for (const [, opcode, ctor] of messages) {
        const cell = beginCell().storeUint(opcode, 32).endCell();
        const data = runtime.decodeCell(cell, { rootType: 'Record', exact: true });
        expect(data.value).toEqual({ kind: 'TolkUnionOfIncreaseCounterOrResetCounter_' + ctor });
        expect(runtime.encodeCell(data).equals(cell)).toBe(true);
    }
});

it('keeps explicit tags in the name when only one variant declares its own prefix', () => {
    const prefix = { prefix_num: 2, prefix_len: 2 };
    const abi = recordABI({
        kind: 'union',
        variants: [
            { variant_ty_idx: 3, ...prefix },
            { variant_ty_idx: 0, prefix_num: 3, prefix_len: 2 },
        ],
    });
    abi.unique_types.push({ kind: 'StructRef', struct_name: 'Reset' });
    abi.declarations.push({ kind: 'struct', name: 'Reset', ty_idx: 3, prefix, fields: [] });
    expect(abiToTLB(abi)).toContain('value:TolkUnionOfResetOruint8WithTags10And11 = Record;');
});
