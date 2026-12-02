import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect } from '@jest/globals';
import { Address, beginCell, Dictionary } from '@ton/core';

import { blockSchema, runtimeBy, TLBRuntime, TolkABI, TLBSchemaError, unwrap } from './index';
import { abiToTLB } from './tolk-abi';

const fixture = (): TolkABI =>
    JSON.parse(readFileSync(resolve(__dirname, '../testdata/tolk/Counter.abi.json'), 'utf8'));

it('decodes compiler-generated ABI and exported TL-B with the same codec', () => {
    const abi = fixture();
    const compiled = runtimeBy(abi);
    const balances = Dictionary.empty(Dictionary.Keys.Uint(16), Dictionary.Values.Uint(32)).set(4, 99);
    const note = beginCell().storeStringRefTail('hello').storeCoins(1000).storeDict(balances).storeUint(7, 8).endCell();
    const storage = beginCell()
        .storeUint(7, 32)
        .storeUint(0x43, 8)
        .storeBit(true)
        .storeBit(true)
        .storeRef(note)
        .endCell();
    for (const runtime of [
        compiled,
        runtimeBy(JSON.stringify(abi)),
        runtimeBy(compiled.toTLB()),
        runtimeBy(runtimeBy(compiled.toTLB()).toTolkABI()),
    ]) {
        const data = runtime.decodeCell(storage, { rootType: 'Storage', exact: true });
        expect(data).toMatchObject({
            kind: 'Storage',
            count: { value: 7 },
            body: { kind: 'Command_reset', enabled: true },
            note: { value: { text: 'hello', amount: 1000n, phase: { kind: 'Phase_enum_done' } } },
        });
        expect(runtime.encodeCell(data).equals(storage)).toBe(true);
    }
});

it('retains ABI metadata and isolates it from callers and schema changes', () => {
    const abi = fixture();
    const runtime = unwrap(TLBRuntime.from(abi));
    expect(runtime.toTolkABI()).toEqual(abi);
    abi.storage = {};
    runtime.toTolkABI().declarations.pop();
    expect(runtime.toTolkABI()).toEqual(fixture());
    const next = unwrap(runtime.changeSchema('_ x:uint8 = Next;'));
    expect(next.toTolkABI().contract_name).toBe('');
    expect(unwrap(next.changeSchema(fixture())).toTolkABI()).toEqual(fixture());
});

it('exports TL-B tagged constructors, nested references and leading zero bits to ABI', () => {
    const schema = 'leaf$001 value:uint12 = Leaf; off$00 = State; on$01 leaf:^Leaf = State;';
    const runtime = runtimeBy(schema);
    expect(runtime.toTLB()).toBe(schema);
    const abi = runtime.toTolkABI();
    expect(abi.unique_types.slice(0, 12)).toEqual(fixture().unique_types.slice(0, 12));
    const leaf = beginCell().storeUint(1, 3).storeUint(42, 12).endCell();
    const cell = beginCell().storeUint(1, 2).storeRef(leaf).endCell();
    const imported = runtimeBy(abi);
    const rebuilt = runtimeBy(runtimeBy(imported.toTLB()).toTolkABI());
    for (const r of [runtime, imported, rebuilt]) {
        const data = r.decodeCell(cell, { rootType: 'State', exact: true });
        expect(data).toEqual({ kind: 'State_on', leaf: { kind: 'Leaf', value: 42 } });
        expect(r.encodeCell(data).equals(cell)).toBe(true);
    }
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
    expect(() => runtimeBy(abi)).toThrow(TLBSchemaError);
});

it('reports an unrepresentable TL-B constraint during ABI export', () => {
    const r = runtimeBy('_ n:(## 8) { n <= 3 } = Limited;');
    expect(() => r.toTolkABI()).toThrow(/Limited.*constraints/);
    expect(r.decodeCell(beginCell().storeUint(2, 8).endCell())).toEqual({ kind: 'Limited', n: 2 });
});

describe('root-scoped ABI export', () => {
    const either = 'left$0 {X:Type} {Y:Type} value:X = Either X Y; right$1 {X:Type} {Y:Type} value:Y = Either X Y;';
    const both = 'pair$_ {X:Type} {Y:Type} first:X second:Y = Both X Y;';
    const tree =
        'bta_leaf$0 {X:Type} {Y:Type} extra:Y leaf:X = BinTreeAug X Y; bta_fork$1 {X:Type} {Y:Type} left:^(BinTreeAug X Y) right:^(BinTreeAug X Y) extra:Y = BinTreeAug X Y;';
    const varuint = 'var_uint$_ {n:#} len:(#< n) value:(uint (len * 8)) = VarUInteger n;';
    const leaf = beginCell().storeBit(0).storeUint(2, 4).storeUint(17, 8).endCell();
    const fork = beginCell().storeBit(1).storeRef(leaf).storeRef(leaf).storeUint(4, 4).endCell();
    it.each([
        [
            either,
            '(Either uint8 int16)',
            [beginCell().storeBit(0).storeUint(42, 8).endCell(), beginCell().storeBit(1).storeInt(-42, 16).endCell()],
        ],
        [both, '(Both uint5 int8)', [beginCell().storeUint(9, 5).storeInt(-12, 8).endCell()]],
        [tree, '(BinTreeAug uint8 uint4)', [leaf, fork]],
        [varuint, '(VarUInteger 16)', [beginCell().storeCoins(0).endCell(), beginCell().storeCoins(300).endCell()]],
    ] as const)('specializes %s and preserves its data and cells', (declaration, field, cells) => {
        const runtime = runtimeBy(declaration + ' _ v:' + field + ' = Example; _ {n:#} a:(bits n) = Unused n;');
        const abi = runtime.toTolkABI({ rootType: 'Example' });
        expect(abi.declarations.map((d) => d.name)).not.toContain('Unused');
        const imported = runtimeBy(abi);
        for (const cell of cells) {
            const options = { rootType: 'Example', exact: true };
            const data = runtime.decodeCell(cell, options);
            expect(imported.decodeCell(cell, options)).toEqual(data);
            expect(imported.encodeCell(data).equals(cell)).toBe(true);
        }
    });

    it('identifies the field and expression of a dependent width', () => {
        const r = runtimeBy('message#_ len:(## 7) { len <= 127 } text:(bits (len * 8)) = Message;');
        expect(() => r.toTolkABI({ rootType: 'Message' })).toThrow(
            expect.objectContaining({
                details: { code: 'variable_width', path: 'Message.text', expression: '(len * 8)' },
            }),
        );
    });

    it.each([
        ['_ {x:#} my_val:(## x) = A x; _ value:(A 8) = Example;', 'Example', beginCell().storeUint(42, 8).endCell()],
        [varuint + ' nanograms$_ amount:(VarUInteger 16) = Grams;', 'Grams', beginCell().storeCoins(123n).endCell()],
        ...[false, true].map((present) => {
            const cell = beginCell().storeBit(present);
            if (present) cell.storeUint(42, 8);
            return [
                'nothing$0 {X:Type} = Maybe X; just$1 {X:Type} value:X = Maybe X; _ v:(Maybe uint8) = Example;',
                'Example',
                cell.endCell(),
            ] as const;
        }),
    ] as const)('preserves decoded values and wire layout for %s', (schema, rootType, cell) => {
        const runtime = runtimeBy(schema);
        const imported = runtimeBy(JSON.parse(JSON.stringify(runtime.toTolkABI({ rootType }))));
        const options = { rootType, exact: true };
        const data = runtime.decodeCell(cell, options);
        expect(imported.decodeCell(cell, options)).toEqual(data);
        expect(imported.encodeCell(data).equals(cell)).toBe(true);
    });

    it('rejects a reserved declaration with a different wire layout', () => {
        const r = runtimeBy('_ amount:uint8 = Grams;');
        expect(() => r.toTolkABI({ rootType: 'Grams' })).toThrow(/Grams: expected amount/);
    });

    it('reports the controlling field of a conditional payload', () => {
        const r = runtimeBy('_ flags:uint8 proto_list:flags.0?uint8 = Record;');
        expect(() => r.toTolkABI({ rootType: 'Record' })).toThrow(
            /Record\.proto_list: presence depends on \(flags \. 0\)/,
        );
    });

    it('rejects an unknown root and a nonstandard VarUInteger declaration', () => {
        const r = runtimeBy(varuint.replace('len * 8', 'len * 7') + ' _ amount:(VarUInteger 16) = Order;');
        for (const rootType of ['Order', 'Missing']) expect(() => r.toTolkABI({ rootType })).toThrow(TLBSchemaError);
    });
});

describe('standalone TL-B from the owner-controlled Counter ABI', () => {
    const abi: TolkABI = JSON.parse(readFileSync(resolve(__dirname, '../testdata/tolk/OwnerCounter.abi.json'), 'utf8'));
    const imported = runtimeBy(abi);
    const tlb = imported.toTLB();
    const exported = runtimeBy(tlb);
    expect.addEqualityTesters([(a, b) => (a instanceof Address && b instanceof Address ? a.equals(b) : undefined)]);
    const owner = new Address(0, Buffer.alloc(32, 23));

    it('includes just the address dependencies, once each', () => {
        for (const tag of ['nothing$0', 'just$1', 'anycast_info$_', 'addr_std$10', 'addr_var$11'])
            expect(tlb.split(tag)).toHaveLength(2);
        expect(tlb).not.toMatch(/MsgAddressExt|HashmapE|VarUInteger/);
        expect(tlb).toContain('_#_ id:uint32 owner:MsgAddressInt counter:uint32 = Storage;');
        expect(tlb).toContain('_#7e8764ef increaseBy:uint32 = IncreaseCounter;');
        expect(tlb).toContain('_#283b4c3f decreaseBy:uint32 = DecreaseCounter;');
        expect(tlb).toContain('_#3a752f06 = ResetCounter;');
    });

    it.each([
        ['Storage', beginCell().storeUint(19, 32).storeAddress(owner).storeUint(55, 32).endCell()],
        ['IncreaseCounter', beginCell().storeUint(0x7e8764ef, 32).storeUint(3, 32).endCell()],
        ['DecreaseCounter', beginCell().storeUint(0x283b4c3f, 32).storeUint(9, 32).endCell()],
        ['ResetCounter', beginCell().storeUint(0x3a752f06, 32).endCell()],
    ] as const)('round-trips the original %s cell through both formats', (rootType, cell) => {
        const options = { rootType, exact: true };
        const data = imported.decodeCell(cell, options);
        expect(exported.decodeCell(cell, options)).toEqual(data);
        expect(exported.encodeCell(data).equals(cell)).toBe(true);
        expect(imported.encodeCell(data).equals(cell)).toBe(true);
    });

    it('keeps an ABI declaration named Maybe distinct from the standard address dependency', () => {
        const schema = '_ value:uint8 = Maybe; _ owner:MsgAddressInt m:Maybe = Packet;';
        const exported = runtimeBy(runtimeBy(schema).toTolkABI()).toTLB();
        expect(exported).toContain('just$1 {X:Type} value:X = MaybeStd X;');
        expect(exported).toContain('addr_std$10 anycast:(MaybeStd Anycast)');
        expect(exported).toContain('_#_ value:uint8 = Maybe;');
    });

    it.each([
        ['00000001', '#01'],
        ['000', '$000'],
        ['001', '$001'],
        ['0000', '#0'],
    ])('retains the width of %s', (bits, tag) => {
        const source = '_$' + bits + ' = Packet;';
        const runtime = runtimeBy(source);
        expect(runtime.toTLB()).toBe(source);
        expect(runtimeBy(runtime.toTolkABI()).toTLB()).toBe('_' + tag + ' = Packet;');
    });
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
    const r = runtimeBy(abi);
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

it.each([
    ['_ {n:#} x:(bits (n * 8)) = Buf n; _ b:(Buf 4) = Root;', beginCell().storeUint(42, 32).endCell()],
    [
        '_ {n:#} m:(HashmapE n uint8) = Map n; _ b:(Map 16) = Root;',
        beginCell()
            .storeDict(Dictionary.empty(Dictionary.Keys.Uint(16), Dictionary.Values.Uint(8)).set(900, 42))
            .endCell(),
    ],
    [
        blockSchema + '\n_ m:(HashmapE 16 uint32) = Root;',
        beginCell()
            .storeDict(Dictionary.empty(Dictionary.Keys.Uint(16), Dictionary.Values.Uint(32)).set(900, 42))
            .endCell(),
    ],
] as const)('preserves a specialized width or dictionary through ABI conversion %#', (schema, cell) => {
    const r = runtimeBy(schema);
    const options = { rootType: 'Root', exact: true };
    const imported = runtimeBy(r.toTolkABI(options));
    const original = r.decodeCell(cell, options);
    expect(r.encodeCell(imported.decodeCell(cell, options)).equals(cell)).toBe(true);
    expect(imported.encodeCell(original).equals(cell)).toBe(true);
});

it('retains logical constants on repeated root-scoped ABI export', () => {
    const r = runtimeBy('_ {n:#} x:(## n) = Box n; _ box:(Box 8) = Root;');
    const options = { rootType: 'Root', exact: true };
    const abi = r.toTolkABI(options);
    const rebuilt = runtimeBy(runtimeBy(abi).toTLB()).toTolkABI(options);
    expect(rebuilt).toEqual(abi);
    const cell = beginCell().storeUint(7, 8).endCell();
    expect(runtimeBy(rebuilt).decodeCell(cell, options)).toEqual(r.decodeCell(cell, options));
});

it('keeps modified hashmap declarations out of native dictionary lowering', () => {
    const schema = blockSchema.replace(/\bhme_empty\$0/, 'hme_empty$00') + '\n_ m:(HashmapE 8 uint8) = Store;';
    expect(schema).toMatch(/\bhme_empty\$00 /);
    expect(() => runtimeBy(schema).toTolkABI({ rootType: 'Store' })).toThrow(TLBSchemaError);
});

it.each([false, true])('specializes VarUInteger bounds with standard declarations present: %s', (declared) => {
    const r = runtimeBy(
        (declared ? blockSchema : '') + '\n_ {n:#} x:(VarUInteger (n * 8)) = Box n; _ b:(Box 2) = Root;',
    );
    const options = { rootType: 'Root', exact: true };
    const imported = runtimeBy(r.toTolkABI(options));
    const cell = beginCell().storeCoins(300n).endCell();
    const data = r.decodeCell(cell, options);
    expect(imported.decodeCell(cell, options)).toEqual(data);
    expect(imported.encodeCell(data).equals(cell)).toBe(true);
});

it('reports overflow during specialization as a schema error', () => {
    const r = runtimeBy('_ {n:#} x:(bits (n * 1000000000000000)) = Buf n; _ b:(Buf 1000) = Root;');
    const convert = () => r.toTolkABI({ rootType: 'Root' });
    expect(convert).toThrow(TLBSchemaError);
    expect(convert).toThrow(/safe integer range/);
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
    expect(() => runtimeBy(recordABI({ kind: 'bool' }, name))).toThrow(TLBSchemaError);
});

it('rejects a physical field shadowing an implicit constant at import', () => {
    const abi = recordABI({ kind: 'bool' });
    abi.declarations[0].tlb_implicit_constants = [{ name: 'value', value: 1 }];
    expect(() => runtimeBy(abi)).toThrow(/duplicate field value/);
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
    const schema = runtimeBy(abi).toTLB();
    abi.unique_types.unshift({ kind: 'bool' });
    abi.declarations[0].ty_idx = 3;
    abi.declarations[0].fields = [{ name: 'value', ty_idx: 2 }];
    if (field.variants) field.variants.forEach((v) => v.variant_ty_idx++);
    else field.inner_ty_idx = 1;
    expect(runtimeBy(abi).toTLB()).toBe(schema);
});

it('uses addr_none and the internal address itself for Tolk address?', () => {
    const abi = recordABI({ kind: 'nullable', inner_ty_idx: 0 });
    abi.unique_types[0] = { kind: 'address' };
    const r = runtimeBy(abi);
    for (const address of [null, new Address(0, Buffer.alloc(32, 7))]) {
        const cell = beginCell().storeAddress(address).endCell();
        const data = r.decodeCell(cell, { rootType: 'Record', exact: true });
        expect(r.encodeCell(data).equals(cell)).toBe(true);
    }
});

it('records the package version in generated ABI metadata', () => {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '../package.json'), 'utf8'));
    expect(runtimeBy('_ = Box;').toTolkABI().compiler_version).toBe(pkg.version);
});

it('uses the modern compiler after loading ABI through from()', () => {
    const next = unwrap(unwrap(TLBRuntime.from(fixture())).changeSchema('_ const:# = Record;'));
    expect(next.decodeCell(beginCell().storeUint(3, 32).endCell())).toEqual({ kind: 'Record', const: 3 });
});

it('emits empty storage for a layout-only ABI and preserves supplied contract storage', () => {
    const abi = fixture();
    expect(runtimeBy(abi).toTolkABI().storage).toEqual(abi.storage);
    expect(runtimeBy('_ x:uint8 = Record;').toTolkABI()).toHaveProperty('storage', {});
});

it('re-exports nullable addresses from a selected ABI root and from standalone TL-B', () => {
    const abi = recordABI({ kind: 'nullable', inner_ty_idx: 0 });
    abi.unique_types[0] = { kind: 'address' };
    const original = runtimeBy(abi);
    for (const exported of [
        () => original.toTolkABI({ rootType: 'Record' }),
        () => runtimeBy(original.toTLB()).toTolkABI(),
    ]) {
        const result = exported();
        expect(result.unique_types).toContainEqual({
            kind: 'nullable',
            inner_ty_idx: result.unique_types.findIndex((t) => t.kind === 'address'),
        });
        const restored = runtimeBy(result);
        for (const addr of [null, new Address(0, Buffer.alloc(32, 7))]) {
            const wire = beginCell().storeAddress(addr).endCell();
            const data = restored.decodeCell(wire, { rootType: 'Record', exact: true });
            expect(data).toEqual(original.decodeCell(wire, { rootType: 'Record', exact: true }));
            expect(restored.encodeCell(data).equals(wire)).toBe(true);
        }
    }
});
