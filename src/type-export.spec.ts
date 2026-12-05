import { resolve } from 'node:path';

import Ajv from 'ajv';
import ts from 'typescript';
import { Address, beginCell, Dictionary } from '@ton/core';

import './type-export';
import { runtimeBy, parseTLB, TLBRuntime, unwrap, replacer, TLBDataError, TLBSchemaError } from './index';
import { TLBStd, TLBLib } from './tesdata';
import { resolveTypeGraph } from './type-graph';

const share = `
text$01 data:^SnakeString = Schema;
json$01 data:^SnakeString = Data;
cell$01 data:^Cell = Boc;
hex$10 data:^SnakeString = Boc;
none$00 = Payload;
boc$01 value:Boc = Payload;
data$10 value:Data = Payload;
share_v1#01 schema:Schema payload:Payload = Share;`;

describe('resolved type graph', () => {
    it('specializes nested arguments, deduplicates instances and reserves user names before traversal', () => {
        const schema =
            TLBStd.Maybe +
            TLBStd.Either +
            `
            _ = Maybe_uint8; _ = A; _ = B;
            _ x:(Maybe uint8) y:(Maybe ^Cell) z:(Maybe (Either A B)) again:(Maybe uint8) = Root;`;
        const r = runtimeBy(schema);
        const g = resolveTypeGraph(r.getTypes(), 'Root', { rootType: 'Root' });
        expect([...g.types.keys()]).toEqual([
            'Root',
            'Maybe_uint8_1',
            'Maybe_Cell',
            'A',
            'B',
            'Either_A_B',
            'Maybe_Either_A_B',
        ]);
        const fields = g.types.get('Root')!.variants[0].fields;
        expect(fields[3].type).toEqual(fields[0].type);
        expect(r.toJSONSchema().definitions).toHaveProperty('Maybe_uint8');
        expect(r.toJSONSchema().$ref).toBe('#/definitions/Root');
        expect(r.toTypeScript()).toBe(runtimeBy(schema).toTypeScript());
    });
    it('binds numeric arguments, handles pure generics, and rejects invalid options', () => {
        const r = runtimeBy('_ {n:#} x:(## n) = Tree n;');
        const j = r.toJSONSchema({ rootType: 'Tree', args: [8] });
        expect(j.definitions!.Tree_8.properties!.x).toMatchObject({ minimum: 0, maximum: 255, description: '(## n)' });
        expect(() => r.toTypeScript({ rootType: 'Missing' })).toThrow(TLBDataError);
        expect(() => r.toJSONSchema({ args: [] })).toThrow(TLBDataError);
        for (const args of [[-1], [1.5], [8, 9]])
            expect(() => r.toTypeScript({ rootType: 'Tree', args })).toThrow(TLBDataError);
        expect(runtimeBy(TLBStd.Maybe).toTypeScript()).toContain('value: unknown');
    });
    it('closes recursive and mutually recursive references, bounds expanding specializations', () => {
        const s = 'end$0 {X:Type} = List X; cons$1 {X:Type} item:X tail:^(List X) = List X; _ x:(List uint8) = R;';
        expect(runtimeBy(s).toTypeScript({ rootType: 'R' })).toContain('tail: List_uint8;');
        const graph = runtimeBy('a$0 = A; b$1 next:^B = A; _ parent:^A = B;').toJSONSchema({ rootType: 'A' });
        expect(Object.keys(graph.definitions!)).toEqual(['A', 'B']);
        const growing = TLBStd.Maybe + '_ {X:Type} child:^(Loop (Maybe X)) = Loop X; _ x:(Loop uint8) = R;';
        expect(() => runtimeBy(growing).toTypeScript({ rootType: 'R' })).toThrow(TLBSchemaError);
        const doubling = TLBStd.Either + '_ {X:Type} child:^(Nest (Either X X)) = Nest X; _ n:(Nest uint8) = R;';
        expect(() => runtimeBy(doubling).toJSONSchema({ rootType: 'R' })).toThrow(TLBSchemaError);
    });
});

describe('Draft-07 JSON Schema', () => {
    const ajv = new Ajv();
    it('validates actual Share cells for every branch and preserves literal field descriptions', () => {
        const r = runtimeBy(share);
        const j = r.toJSONSchema({ rootType: 'Share', title: 'Schema for Share' });
        expect(j.title).toBe('Schema for Share');
        expect(j.$schema).toBe('http://json-schema.org/draft-07/schema#');
        expect(JSON.parse(JSON.stringify(j))).toEqual(j);
        expect(ajv.validateSchema(j)).toBe(true);
        expect(j.definitions!.Schema.properties!.data.description).toBe('^SnakeString');
        const validate = ajv.compile(j);
        const content = beginCell().storeUint(42, 8).endCell();
        const payloads = [
            { bits: '00', expected: { kind: 'Payload_none' } },
            {
                bits: '0101',
                ref: content,
                expected: { kind: 'Payload_boc', value: { kind: 'Boc_cell', data: content } },
            },
            {
                bits: '0110',
                ref: beginCell().storeStringTail('2a').endCell(),
                expected: { kind: 'Payload_boc', value: { kind: 'Boc_hex', data: '2a' } },
            },
            {
                bits: '1001',
                ref: beginCell().storeStringTail('{}').endCell(),
                expected: { kind: 'Payload_data', value: { kind: 'Data', data: '{}' } },
            },
        ];
        for (const { bits, ref, expected } of payloads) {
            const builder = beginCell().storeUint(1, 8).storeUint(1, 2).storeStringRefTail('_ = A;');
            builder.storeUint(parseInt(bits, 2), bits.length);
            if (ref) builder.storeRef(ref);
            const cell = builder.endCell();
            const decoded = r.decodeCell(cell, { rootType: 'Share', exact: true });
            expect(JSON.stringify(decoded.payload, replacer)).toBe(JSON.stringify(expected, replacer));
            expect(r.encodeCell(decoded).equals(cell)).toBe(true);
            const data = JSON.parse(JSON.stringify(decoded, replacer));
            expect(validate(data)).toBe(true);
            expect(validate({ ...data, typo: 1 })).toBe(false);
            expect(validate({ ...data, payload: { kind: 'Payload_boc', value: { kind: 'Data', data: 'oops' } } })).toBe(
                false,
            );
            expect(ajv.validate(r.toJSONSchema({ additionalProperties: true }), { ...data, typo: 1 })).toBe(true);
        }
    });
    it('validates arrays, Maybe values, and the 32-bit integer boundary against both codecs', () => {
        const schema =
            TLBStd.Maybe +
            '_ n:uint32 wide:uint33 neg:int33 bits:bits1 values:(2 * uint4) choice:(Maybe ^Cell) = Mixed;';
        const r = runtimeBy(schema);
        const j = r.toJSONSchema({ rootType: 'Mixed' });
        const validate = ajv.compile(j);
        for (const choice of [{ kind: 'Maybe_nothing' }, { kind: 'Maybe_just', value: beginCell().endCell() }]) {
            const value = {
                kind: 'Mixed',
                n: 2 ** 32 - 1,
                wide: 2n ** 32n,
                neg: -(2n ** 32n),
                bits: true,
                values: [0, 15],
                choice,
            };
            const decoded = r.decodeCell(r.encodeCell(value), { rootType: 'Mixed' });
            expect(decoded).toEqual(value);
            const json = JSON.parse(JSON.stringify(decoded, replacer));
            expect(validate(json)).toBe(true);
            expect(validate({ ...json, values: [0] })).toBe(false);
            expect(validate({ ...json, wide: '-1' })).toBe(false);
            expect(validate({ ...json, choice: { kind: 'Maybe_just' } })).toBe(false);
        }
    });
    it('matches numbers, bit strings, conditional fields, anonymous groups, and numeric-key dictionaries', () => {
        const schema =
            TLBLib.MsgAddress +
            TLBLib.HashmapE.replace(TLBStd.Maybe, '') +
            `
            _ i:int4 u:uint5 big:uint256 flags:uint1 opt:flags?uint8 bytes:bits16 dst:MsgAddress
              table:(HashmapE 8 uint4) ^[ uint3 ] = Values;`;
        const r = runtimeBy(schema),
            j = r.toJSONSchema({ rootType: 'Values' });
        const p = j.definitions!.Values.properties!;
        expect(p.i).toMatchObject({ minimum: -8, maximum: 7 });
        expect(p.u).toMatchObject({ minimum: 0, maximum: 31 });
        expect(j.definitions!.Values.required).not.toContain('opt');
        for (const flags of [0, 1]) {
            const v = {
                kind: 'Values',
                i: -2,
                u: 7,
                big: 1n << 120n,
                flags,
                ...(flags ? { opt: 6 } : {}),
                bytes: 'hi',
                dst: Address.parseRaw('0:' + '12'.repeat(32)),
                table: { '3': 9 },
                anon1: 5,
            };
            const d = r.decodeCell(r.encodeCell(v), { rootType: 'Values' });
            const json = JSON.parse(
                JSON.stringify(d, (k, v) =>
                    v instanceof Dictionary
                        ? Object.fromEntries([...v].map(([key, value]) => [String(key), value]))
                        : replacer(k, v),
                ),
            );
            expect(ajv.validate(j, json)).toBe(true);
            expect(ajv.validate(j, { ...json, u: 32 })).toBe(false);
            expect(ajv.validate(j, { ...json, table: { '3': 16 } })).toBe(false);
        }
        const coins = parseTLB('_ a:Coins = R;');
        const value = coins.decodeCell(beginCell().storeCoins(25n).endCell());
        expect(ajv.validate(coins.toJSONSchema(), JSON.parse(JSON.stringify(value, replacer)))).toBe(true);
    });
});

// Compile a virtual consumer in the project directory so normal package resolution is exercised.
function diagnostics(source: string) {
    const name = resolve('type-export-consumer.ts');
    const options: ts.CompilerOptions = {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        strict: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        skipLibCheck: true,
        esModuleInterop: true,
        types: ['node'],
    };
    const host = ts.createCompilerHost(options);
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (file, ...args) =>
        file === name ? ts.createSourceFile(name, source, options.target!) : read(file, ...args);
    return ts
        .getPreEmitDiagnostics(ts.createProgram([name], options, host))
        .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

describe('TypeScript declarations', () => {
    it('imports just the native types in use and respects emitter options', () => {
        const r = runtimeBy(
            TLBLib.MsgAddress + TLBLib.HashmapE + '_ dst:MsgAddress table:(HashmapE 64 ^Cell) bits:bits16 = R;',
        );
        expect(r.toTypeScript({ rootType: 'R' }).split('\n')[0]).toBe(
            "import type { Address, BitString, Cell, Dictionary, ExternalAddress } from '@ton/core';",
        );
        const plain = r.toTypeScript({
            rootType: 'R',
            includeImports: false,
            exportTypes: false,
            includeComments: false,
        });
        expect(plain).not.toMatch(/import |export |\/\*\*/);
        expect(plain).toContain('Dictionary<bigint, Cell>');
        expect(runtimeBy('_ n:uint32 = R;').toTypeScript()).not.toContain('import ');
        expect(unwrap(TLBRuntime.from('_ x:bits16 = R;', { autoText: false })).toTypeScript()).toContain(
            'x: BitString;',
        );
    });
    it('compiles a strict consumer, discriminates every branch and detects invalid inputs', () => {
        const r = runtimeBy(share + ' leaf$0 n:uint256 b:bits16 = Tree; node$1 next:^Tree = Tree;');
        const tsCode =
            r.toTypeScript() +
            `
import { beginCell } from '@ton/core';
import { runtimeBy } from './src';
const runtime = runtimeBy<Share>(${JSON.stringify(share)});
const inputs: Payload[] = [
    { kind: 'Payload_none' },
    { kind: 'Payload_boc', value: { kind: 'Boc_cell', data: beginCell().endCell() } },
    { kind: 'Payload_boc', value: { kind: 'Boc_hex', data: '2a' } },
    { kind: 'Payload_data', value: { kind: 'Data', data: '{}' } },
];

function preview({ payload }: Share) {
    switch (payload.kind) {
        case 'Payload_none': return undefined;
        case 'Payload_data': return payload.value.data.toUpperCase();
        case 'Payload_boc': {
            const boc = payload.value;
            switch (boc.kind) {
                case 'Boc_cell': return boc.data.toBoc();
                case 'Boc_hex': return boc.data.toUpperCase();
            }
            return boc satisfies never;
        }
    }
    return payload satisfies never;
}

for (const payload of inputs) {
    const share: Share = { kind: 'Share', schema: { kind: 'Schema', data: '' }, payload };
    preview(runtime.decodeCell(runtime.encodeCell(share)));
}
export const tree: Tree = { kind: 'Tree_node', next: { kind: 'Tree_leaf', n: 42n, b: 'hi' } };
`;
        expect(diagnostics(tsCode)).toEqual([]);
        expect(diagnostics(tsCode + "\nexport const bad: Boc = {kind:'Boc_cell',data:'abc'};")).toEqual([
            expect.stringContaining("not assignable to type 'Cell'"),
        ]);
    });
});

it('exports address variants and constructor choices accepted by the codec', () => {
    const schema = TLBLib.MsgAddress + 'a$0 = Choice; b$1 = Choice; _ i:MsgAddressInt e:MsgAddressExt c:Choice = Root;';
    const runtime = runtimeBy(schema);
    const types = runtime.toTypeScript({ rootType: 'Root' });
    expect(types).toContain('i: Address;');
    expect(types).toContain('e: ExternalAddress | null;');
    expect(types).toContain('Choice_a');
    expect(types).toContain('Choice_b');
    const fields = runtime.toJSONSchema({ rootType: 'Root' }).definitions!.Root.properties!;
    expect(fields.i).toMatchObject({ type: 'string', 'x-tlb-type': 'MsgAddressInt' });
    expect(fields.e.oneOf).toEqual([{ type: 'string' }, { type: 'null' }]);
});

it('exports anonymous group records without a discriminator', () => {
    const runtime = runtimeBy('_ r:^[ y:uint8 ] = C;');
    const data = runtime.decodeCell(beginCell().storeRef(beginCell().storeUint(2, 8)).endCell());
    expect(new Ajv().validate(runtime.toJSONSchema(), data)).toBe(true);
    expect(runtime.toTypeScript()).not.toMatch(/kind: "TYPE_\d+"/);
});

it('uses the physical kind field in both generated types', () => {
    const r = runtimeBy('foo#_ kind:uint32 x:uint8 = Foo;');
    const data = r.decodeCell(beginCell().storeUint(7, 32).storeUint(3, 8).endCell());
    expect(new Ajv().compile(r.toJSONSchema())(data)).toBe(true);
    expect(r.toTypeScript().match(/\bkind:/g)).toHaveLength(1);
    expect(r.toTypeScript()).toContain('kind: number;');
});

it('requires kind for both states of a conditional physical field', () => {
    const r = runtimeBy('foo#_ f:uint1 kind:f?uint32 = Foo;');
    const validate = new Ajv().compile(r.toJSONSchema());
    for (const cell of [beginCell().storeBit(0).endCell(), beginCell().storeBit(1).storeUint(7, 32).endCell()])
        expect(validate(r.decodeCell(cell))).toBe(true);
    expect(validate({ f: 0 })).toBe(false);
    expect(validate({ f: 0, kind: 'Other' })).toBe(false);
    expect(r.toTypeScript()).toContain('kind: number | "Foo";');
});

it('accepts overlapping decoded shapes when both constructors overwrite kind', () => {
    const r = runtimeBy('a$0 kind:uint8 x:uint8 = Foo; b$1 kind:uint8 x:uint8 = Foo;');
    const validate = new Ajv().compile(r.toJSONSchema());
    for (const tag of [0, 1]) {
        const data = r.decodeCell(beginCell().storeBit(tag).storeUint(7, 8).storeUint(1, 8).endCell());
        expect(validate(data)).toBe(true);
    }
    expect(validate({ kind: 7 })).toBe(false);
});

it('keeps ExprType fields aligned with the decoder', () => {
    const r = runtimeBy('_ x:Bool = ExprType;');
    const cell = beginCell().storeBit(1).endCell();
    const data = r.decodeCell(cell);
    expect(data).toEqual({ kind: 'ExprType', x: true });
    expect(new Ajv().validate(r.toJSONSchema(), data)).toBe(true);
    expect(r.toTypeScript()).toContain('x: boolean;');
});

it('exports static uint and dictionary key bounds to JSON Schema', () => {
    const r = runtimeBy(TLBLib.HashmapE + '_ x:uint40 values:(HashmapE 8 uint8) = Bounds;');
    const schema = r.toJSONSchema();
    const validate = new Ajv().compile(schema);
    expect(validate({ kind: 'Bounds', x: 2 ** 40 - 1, values: { '255': 1 } })).toBe(true);
    expect(validate({ kind: 'Bounds', x: '1099511627775', values: { '255': 1 } })).toBe(true);
    expect(validate({ kind: 'Bounds', x: 2 ** 40, values: {} })).toBe(false);
    expect(validate({ kind: 'Bounds', x: '1099511627776', values: {} })).toBe(false);
    expect(validate({ kind: 'Bounds', x: 1, values: { '256': 1 } })).toBe(false);
    expect(validate({ kind: 'Bounds', x: 1, values: { '0001': 1 } })).toBe(false);
});

it.each([
    ['bits8', 'A', 'string'],
    ['^Cell', beginCell().endCell(), 'Cell'],
] as const)('preserves the decoded ExprType.x representation for %s', (type, x, tsType) => {
    const runtime = runtimeBy('_ x:' + type + ' = ExprType;');
    const data = runtime.decodeCell(runtime.encodeCell({ kind: 'ExprType', x }));
    expect(new Ajv().validate(runtime.toJSONSchema(), JSON.parse(JSON.stringify(data, replacer)))).toBe(true);
    expect(runtime.toTypeScript()).toContain(tsType);
});

it('preserves the negative endpoint for signed decimal strings', () => {
    const validate = new Ajv().compile(runtimeBy('_ x:int40 = Bounds;').toJSONSchema());
    const accepts = (x: bigint) => validate({ kind: 'Bounds', x: String(x) });
    expect(accepts(-(1n << 39n))).toBe(true);
    expect(accepts(-(1n << 39n) - 1n)).toBe(false);
    expect(accepts((1n << 39n) - 1n)).toBe(true);
    expect(accepts(1n << 39n)).toBe(false);
});

it('keeps the decimal pattern compact at the maximum cell width', () => {
    const schema = runtimeBy('_ x:(## 1023) = Wide;').toJSONSchema();
    const pattern = schema.definitions!.Wide.properties!.x.oneOf![0].pattern!;
    expect(pattern.length).toBeLessThan(8000);
    const validate = new Ajv().compile(schema);
    expect(validate({ kind: 'Wide', x: String((1n << 1023n) - 1n) })).toBe(true);
    expect(validate({ kind: 'Wide', x: String(1n << 1023n) })).toBe(false);
});

it.each([
    ['uint8', 0, 255],
    ['int8', -128, 127],
    ['(#<= 10)', 0, 10],
] as const)('retains the %s range when ExprType.x is promoted to bigint', (field, min, max) => {
    const runtime = runtimeBy('_ x:' + field + ' = ExprType;');
    const validate = new Ajv().compile(runtime.toJSONSchema());
    for (const n of [min - 1, min, max, max + 1]) {
        for (const x of [n, String(n)]) {
            expect(validate({ kind: 'ExprType', x })).toBe(n >= min && n <= max);
        }
    }
    expect(runtime.toTypeScript()).toContain('x: bigint;');
});

it('exports a single zero alternative for a zero-bounded decimal string', () => {
    const schema = runtimeBy('_ x:(#< 1) = ExprType;').toJSONSchema();
    const pattern = schema.definitions!.ExprType.properties!.x.oneOf![0].pattern;
    expect(pattern).toBe('^0*0$');
    const validate = new Ajv().compile(schema);
    for (const x of ['0', '00', '1', '-1', '']) expect(validate({ kind: 'ExprType', x })).toBe(/^0+$/.test(x));
});

it.each(['', TLBStd.VarUInteger])('exports the wire bounds of VarUInteger with prelude %j', (prelude) => {
    for (const limit of [0, 1, 2, 5, 16]) {
        const runtime = runtimeBy(prelude + `_ x:(VarUInteger ${limit}) = T;`);
        const validate = new Ajv().compile(runtime.toJSONSchema());
        const max = limit === 0 ? -1n : (1n << BigInt(8 * (limit - 1))) - 1n;
        for (const n of [-1n, 0n, max, max + 1n]) {
            const inputs = Number.isSafeInteger(Number(n)) ? [String(n), Number(n)] : [String(n)];
            for (const x of inputs) {
                const data = { kind: 'T', x };
                const fits = n >= 0n && n <= max;
                expect(validate(data)).toBe(fits);
                if (fits) expect(runtime.decodeCell(runtime.encodeCell(data)).x).toBe(n);
                else expect(() => runtime.encodeCell(data)).toThrow();
            }
        }
    }
});

it('uses bound type arguments and leaves a field-dependent byte limit to the codec', () => {
    const runtime = runtimeBy('_ {n:#} x:(VarUInteger n) = T n;');
    const validate = new Ajv().compile(runtime.toJSONSchema({ rootType: 'T', args: [2] }));
    expect(validate({ kind: 'T', x: '255' })).toBe(true);
    expect(validate({ kind: 'T', x: '256' })).toBe(false);
    const dynamic = runtimeBy('_ n:uint8 x:(VarUInteger n) = T;');
    expect(new Ajv().validate(dynamic.toJSONSchema(), { kind: 'T', n: 3, x: '256' })).toBe(true);
});

it.each([
    ['(VarUInteger 128)', 127],
    ['(VarUInteger 129)', 126],
    ['Coins', 15],
] as const)('bounds %s by the payload that fits after its prefix', (type, bytes) => {
    const runtime = runtimeBy(`_ x:${type} = T;`);
    const validate = new Ajv().compile(runtime.toJSONSchema());
    const overflow = 1n << BigInt(bytes * 8);
    const largest = { kind: 'T', x: String(overflow - 1n) };
    const tooLarge = { kind: 'T', x: String(overflow) };
    expect(validate(largest)).toBe(true);
    expect(runtime.decodeCell(runtime.encodeCell(largest)).x).toBe(overflow - 1n);
    expect(validate(tooLarge)).toBe(false);
    expect(() => runtime.encodeCell(tooLarge)).toThrow();
});

it('uses the actual length prefix for legacy VarUInteger and respects custom declarations', () => {
    const legacy = parseTLB('_ x:(VarUInteger 3) = T;');
    const validate = new Ajv().compile(legacy.toJSONSchema());
    for (const x of [0xffffff, 0x1000000]) {
        const data = { kind: 'T', x };
        expect(validate(data)).toBe(x === 0xffffff);
        if (x === 0xffffff) expect(legacy.decodeCell(legacy.encodeCell(data)).x).toBe(BigInt(x));
        else expect(() => legacy.encodeCell(data)).toThrow();
    }
    const custom = runtimeBy('_ {n:#} value:uint32 = VarUInteger n; _ x:(VarUInteger 2) = T;');
    const data = { kind: 'T', x: 256 };
    expect(custom.decodeCell(custom.encodeCell(data)).x).toBe(256n);
    expect(new Ajv().validate(custom.toJSONSchema(), data)).toBe(true);
});
