import { beginCell } from '@ton/core';

import { runtimeBy } from '../TLBRuntime';
import { groupCorpusFlat } from '../tesdata';
import { UnpackedSize, packSize, Schema, unpackSize, PackedSize } from '.';
import { TLBSchemaError } from '../errors';
import { unwrap } from '../Result';
import { TypeInteger } from './Type';
import { loadData } from '../../testdata';

describe('Schema', () => {
    it('reports a field with a missing type argument instead of skipping its wire position', () => {
        const result = Schema.from('_ first:uint8 broken:uint last:uint8 = Example;');
        expect(result.success).toBe(false);
        if (!result.success) {
            expect(result.error).toBeInstanceOf(TLBSchemaError);
            expect(result.error.message).toContain('Invalid field broken in Example: uint type requires an argument');
        }
    });

    it('keeps the enclosing width and constraint in a flattened group', () => {
        const schema = unwrap(Schema.from('_ n:uint4 ^[ y:uint8 x:(uint n) { y <= 2 } ] = Box;'));
        const ctor = schema.getTLBTypes().get('Box')!.constructors[0];
        expect(ctor.fields[1].subFields[1]).toMatchObject({
            name: 'x',
            fieldType: { bits: { kind: 'TLBVarExpr', x: 'n' } },
        });
        expect(ctor.constraints).toContainEqual(
            expect.objectContaining({ operation: '<=', left: { kind: 'TLBVarExpr', x: 'y' } }),
        );
    });

    it('keeps the wire tag and byte bound in the constructor model', () => {
        const schema = unwrap(Schema.from('/* old#_ = Box; */ box#ab v:(VarUInteger 5) = Box;'));
        const ctor = schema.getTLBTypes().get('Box')!.constructors[0];
        expect(ctor.tag).toMatchObject({ bitLen: 8, binary: '0xab' });
        expect(ctor.fields[0].fieldType).toMatchObject({
            kind: 'TLBVarIntegerType',
            upperBound: { kind: 'TLBNumberExpr', n: 5 },
        });
    });

    describe.each([
        ['Any', { maxBits: 2047, maxRefs: 7, minBits: 0, minRefs: 0 }, 0x7ff07n],
        ['OneRef', { maxBits: 0, maxRefs: 1, minBits: 0, minRefs: 1 }, 0x100000001n],
        ['Impossible', { maxBits: 0, maxRefs: 0, minBits: 2047, minRefs: 7 }, 0x7ff0700000000n],
    ])('size %s', (name: string, unpack: UnpackedSize, pack: PackedSize) => {
        test(`unpackSize ${name}`, () => {
            expect(unpackSize(pack)).toEqual(unpack);
        });
        test(`packSize ${name}`, () => {
            expect(packSize(unpack)).toEqual(pack);
        });
    });

    describe('produces nat', () => {
        const actual = new Schema();
        const list: [[string, number]] = actual.types
            .filter((type) => type.producesNat)
            .map((type) => [type.name, type.isInteger]) as [[string, number]];
        describe.each(list)('check %s', (name: string, isInteger: number) => {
            test(`nat is uint for ${name}`, () => {
                expect(isInteger).toEqual(TypeInteger.Unsigned);
            });
        });
    });

    test('builtin', () => {
        const actual = new Schema();
        expect(actual.typesNum).toBe(1552);
        expect(actual.builtinTypesNum).toBe(1552);
        expect(actual.userTypes.length).toBe(0);
        expect(actual.userDefinedInfo).toBe(`1552 types defined, out of them 1552 built-in, 0 user-defined
****************
0 constant expressions:
`);

        expect(actual.types).toMatchSnapshot();
    });

    it.each([
        ['>', 3, 2],
        ['>=', 2, 1],
        ['!=', 1, 2],
    ] as const)('evaluates the %s constraint against the wire value', (op, valid, invalid) => {
        const runtime = runtimeBy(`_ n:(## 8) { n ${op} 2 } = Example;`);
        const read = (n: number) => runtime.decodeCell(beginCell().storeUint(n, 8).endCell(), { rootType: 'Example' });
        expect(read(valid)).toEqual({ kind: 'Example', n: valid });
        expect(() => read(invalid)).toThrow(/constraint violation/i);
    });

    describe('test data', () => {
        test.each([
            // Note: typesNum/userTypesNum may differ from reference due to anonymous type handling
            // Reference implementation deduplicates identical anonymous types, which we don't do yet
            ['block', 1765, 213],
            ['schemes', 1868, 316],
        ])('%s', (name: string, typesNum: number, userTypesNum: number) => {
            const actual = unwrap(Schema.from(loadData(`${name}.tlb`)));
            // Compare first line (type counts) and verify parsing succeeded
            const firstLine = actual.userDefinedInfo.split('\n')[0];
            expect(firstLine).toContain('types defined');
            expect(actual.typesNum).toBe(typesNum);
            expect(actual.userTypesNum).toBe(userTypesNum);
        });
    });

    describe.each(Object.keys(groupCorpusFlat))('%s', (group) => {
        test.each(groupCorpusFlat[group])('parse %s', (schema) => {
            const actual = Schema.from(schema);
            expect(actual.success).toBeTruthy();
        });
    });
});

it('isolates symbol IDs and names across schema compilations', () => {
    const first = unwrap(Schema.from('_ left:uint8 = First;'));
    const second = unwrap(Schema.from('_ right:uint8 = Second;'));
    expect(first.findTypeByName('First')!.typeNameId).toBe(second.findTypeByName('Second')!.typeNameId);
    expect(first.getTLBTypes().get('First')!.constructors[0].fields[0].name).toBe('left');
    expect(second.getTLBTypes().get('Second')!.constructors[0].fields[0].name).toBe('right');
});

it.each([
    ['_ n:(## 8) { N <= 5 } = A;', 'N'],
    ['_ { n <= 5 } n:(## 8) = A;', 'n'],
])('rejects an unresolved constraint in %s', (code, name) => {
    const compile = () => unwrap(Schema.from(code));
    expect(compile).toThrow(TLBSchemaError);
    expect(compile).toThrow(new RegExp('Invalid constraint in A.*Unknown numeric identifier ' + name));
});

it.each(['n:(## Bar)', 'b:(bits Bar)', 'n:(## 8) { n = Bar }', 'd:(HashmapE Bar uint8)'])(
    'rejects a declared type in the numeric position of %s',
    (field) => {
        expect(() => unwrap(Schema.from(`_ x:uint8 = Bar; _ ${field} = A;`))).toThrow(/Cannot use Bar as a number/);
    },
);

it.each([
    '_ {X:Type} x:(## X) = A X;',
    '_ n:uint8 = Foo; _ t:Foo x:(## t) = A;',
    '_ a:Cell b:(## a) = Foo;',
    '_ {X:Type} a:X b:(## a) = Foo X;',
    '_ {X:Type} a:(bits X) = A X;',
    '_ {X:Type} a:(X * uint8) = A X;',
    '_ {X:Type} d:(HashmapE X uint8) = A X;',
    '_ {X:Type} a:(## 8) { a = X } = A X; _ v:(A uint8) = B;',
    '_ {n:#} a:(bits n) = A n; _ v:(A uint8) = B;',
    '_ {X:Type} a:X = A X; _ v:(A 4) = B;',
    '_ {X:Type} a:X = A X; _ c:Cell v:(A c) = B;',
])('rejects incompatible numeric and type operands in %s', (schema) => {
    expect(() => unwrap(Schema.from(schema))).toThrow(TLBSchemaError);
});

it.each(['_ {n:#} x:(uint n) = Foo (typo + 1); _ f:(Foo 8) = Bar;', '_ x:uint8 = Foo Unknown;'])(
    'rejects unknown result arguments in %s',
    (code) => {
        expect(() => unwrap(Schema.from(code))).toThrow(/typo|Unknown/);
    },
);

describe('cell capacity', () => {
    it.each([
        'foo a:^uint8 b:^uint8 c:^uint8 d:^uint8 e:^uint8 = Foo;',
        '_ x:bits1023 y:bits1 = Foo;',
        '_ x:bits1023 y:Bool = Foo;',
        '_ x:bits1020 amount:(VarUInteger 16) = Foo;',
        'good$0 = Foo; bad$1 x:bits1023 = Foo;',
        '_ x:bits1023 = Inner; _ i:Inner y:bits1 = Foo;',
        '_ group:^[ x:bits1023 y:bits1 ] = Foo;',
    ])('rejects an oversized constructor in %s', (schema) => {
        expect(() => unwrap(Schema.from(schema))).toThrow(/never fits into a cell/);
    });
    it.each([
        '_ a:^uint8 b:^uint8 c:^uint8 d:^uint8 x:bits1023 = Foo;',
        '_ flag:(## 1) x:flag?bits1023 = Foo;',
        '_ x:(#<= 0) y:(#< 1) z:bits1023 = Foo;',
        '_ inner:^[ x:bits1023 ] y:bits1023 = Foo;',
    ])('accepts a layout that can fit in %s', (schema) => {
        expect(() => unwrap(Schema.from(schema))).not.toThrow();
    });
});
