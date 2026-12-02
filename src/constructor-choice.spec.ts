import { beginCell } from '@ton/core';

import { runtimeBy, TLBDataError } from './index';

it.each(['Choice', '^Choice'])('requires a discriminator for ambiguous %s fields', (field) => {
    const r = runtimeBy(`a$0 x:uint8 = Choice; b$1 x:uint8 = Choice; _ c:${field} = Box;`);
    for (const c of [{ x: 8 }, { kind: 'Choice', x: 8 }, { kind: 'Other', x: 8 }]) {
        expect(() => r.encodeCell({ kind: 'Box', c })).toThrow(TLBDataError);
    }
    for (const [tag, kind] of [
        [0, 'Choice_a'],
        [1, 'Choice_b'],
    ] as const) {
        const inner = beginCell().storeBit(tag).storeUint(8, 8).endCell();
        const expected = field === 'Choice' ? inner : beginCell().storeRef(inner).endCell();
        expect(r.encodeCell({ kind: 'Box', c: { kind, x: 8 } }).equals(expected)).toBe(true);
    }
});

it('infers a constructor from a unique result argument or a single definition', () => {
    const r = runtimeBy('a$0 x:uint8 = Choice 0; b$1 x:uint8 = Choice 1; _ y:(Choice 1) = Only; _ c:Only = Box;');
    expect(
        r.encodeCell({ kind: 'Box', c: { y: { x: 8 } } }).equals(beginCell().storeBit(1).storeUint(8, 8).endCell()),
    ).toBe(true);
});

it.each(['_ rest:Cell', 'unknown$_ op:uint32 query_id:uint64'])('tries a matching tag before %s', (fallback) => {
    const r = runtimeBy(`transfer#0f8a7ea5 query_id:uint64 = Msg; ${fallback} = Msg; _ msg:Msg = Box;`);
    const wire = beginCell().storeUint(0x0f8a7ea5, 32).storeUint(17, 64).endCell();
    const msg = { kind: 'Msg_transfer', query_id: 17n };
    expect(r.decodeCell(wire, { rootType: 'Msg' })).toEqual(msg);
    expect(r.decodeCell(wire)).toEqual({ kind: 'Box', msg });
});

it('uses the catch-all only when the transfer tag does not match', () => {
    const runtime = runtimeBy('transfer#0f8a7ea5 query_id:uint64 = Msg; _ rest:Cell = Msg; _ msg:Msg = Box;');
    const unknown = beginCell().storeUint(123, 32).endCell();
    const decoded = runtime.decodeCell(unknown);
    expect(decoded).toMatchObject({ kind: 'Box', msg: { kind: 'Msg__' } });
    expect(runtime.encodeCell(decoded).equals(unknown)).toBe(true);
    const truncated = beginCell().storeUint(0x0f8a7ea5, 32).endCell();
    for (const rootType of ['Msg', 'Box', undefined]) {
        expect(() => runtime.decodeCell(truncated, { rootType })).toThrow(/out of bounds/);
    }
});

it('checks the vector length before treating the empty tag as a match', () => {
    const r = runtimeBy(
        'empty$0 {X:Type} = Vec 0 X; cons$_ {n:#} {X:Type} head:X tail:(Vec n X) = Vec (n + 1) X; _ v:(Vec 2 uint8) = Box;',
    );
    const cell = beginCell().storeUint(10, 8).storeUint(20, 8).storeBit(0).endCell();
    const data = r.decodeCell(cell, { rootType: 'Box' });
    expect(data).toMatchObject({ v: { head: 10, tail: { head: 20, tail: { kind: 'Vec_empty' } } } });
    expect(r.encodeCell(data).equals(cell)).toBe(true);
});

it.each([
    ['a$1 {n:#} x:uint8 = Choice (2 * n);', 0x80],
    ['a$0 x:uint8 = Choice (1 + 1);', 5],
] as const)('skips the ineligible tagged result %s', (tagged, x) => {
    const r = runtimeBy(tagged + ' b$_ x:uint8 = Choice 1; _ c:(Choice 1) = Box;');
    const cell = beginCell().storeUint(x, 8).endCell();
    const data = r.decodeCell(cell, { rootType: 'Box' });
    expect(data).toMatchObject({ c: { kind: 'Choice_b', x } });
    expect(r.encodeCell(data).equals(cell)).toBe(true);
});

it.each([0x80, 0])('leaves the trailing byte %i intact after an empty vector', (tail) => {
    const r = runtimeBy(
        'empty$_ {X:Type} = Vec 0 X; cons$1 {n:#} {X:Type} head:X tail:(Vec n X) = Vec (n + 1) X; _ v:(Vec 0 uint8) tail:uint8 = Box;',
    );
    const cell = beginCell().storeUint(tail, 8).endCell();
    const data = r.decodeCell(cell, { rootType: 'Box' });
    expect(data).toMatchObject({ v: { kind: 'Vec_empty' }, tail });
    expect(r.encodeCell(data).equals(cell)).toBe(true);
});

it('preserves a truncated payload error when the compound result is eligible', () => {
    const r = runtimeBy('a$1 {n:#} x:uint8 = Choice (2 * n); b$_ x:uint8 = Choice 2; _ c:(Choice 2) = Box;');
    expect(() => r.decodeCell(beginCell().storeUint(0x80, 8).endCell(), { rootType: 'Box' })).toThrow(/out of bounds/);
});
