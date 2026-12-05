import { beginCell } from '@ton/core';

import { parseTLB, runtimeBy } from './index';

const runtime = runtimeBy(
    [
        'none$0 {X:Type} = Maybe X;',
        'some$1 {X:Type} item:X = Maybe X;',
        '_ n:uint8 = Inner;',
        '_ entry:(Maybe Inner) = Box;',
    ].join(' '),
);

const inner = { kind: 'Inner', n: 42 };
const absent = beginCell().storeBit(0).endCell();
const present = beginCell().storeBit(1).storeUint(42, 8).endCell();

it.each([
    ['none', { kind: 'Maybe_none' }, absent],
    ['some', { kind: 'Maybe_some', item: inner }, present],
] as const)('round-trips the declared %s constructor', (_name, entry, wire) => {
    const box = runtime.decodeCell(wire, { rootType: 'Box', exact: true });
    expect(box.entry).toEqual(entry);
    expect(runtime.encodeCell(box).equals(wire)).toBe(true);
});

it('accepts a typed inner value as shorthand for a present Maybe', () => {
    expect(runtime.encodeCell({ kind: 'Box', entry: inner }).equals(present)).toBe(true);
});

it('preserves the legacy Maybe wrappers when the schema omits their declarations', () => {
    const legacy = parseTLB('_ entry:(Maybe uint8) = Box;');
    expect(legacy.encodeCell({ kind: 'Box', entry: { kind: 'Maybe_nothing' } }).equals(absent)).toBe(true);
    expect(legacy.encodeCell({ kind: 'Box', entry: { kind: 'Maybe_just', value: 42 } }).equals(present)).toBe(true);
});

it.each([runtimeBy, parseTLB])('uses the declared Maybe tag and field for shorthand', (make) => {
    const r = make('none$1 {X:Type} = Maybe X; some$0 {X:Type} item:X = Maybe X; _ m:(Maybe uint8) tail:uint8 = Box;');
    for (const m of [12, null]) {
        const body = beginCell().storeBit(m === null);
        if (m !== null) body.storeUint(m, 8);
        const wire = body.storeUint(31, 8).endCell();
        const explicit = {
            kind: 'Box',
            m: m === null ? { kind: 'Maybe_none' } : { kind: 'Maybe_some', item: m },
            tail: 31,
        };
        expect(r.encodeCell({ kind: 'Box', m, tail: 31 }).equals(wire)).toBe(true);
        expect(r.decodeCell(wire)).toEqual(explicit);
        expect(r.encodeCell(explicit).equals(wire)).toBe(true);
    }
});

it('requires an explicit Maybe variant when two constructors accept a payload', () => {
    const r = runtimeBy('a$0 {X:Type} x:X = Maybe X; b$1 {X:Type} y:X = Maybe X; _ m:(Maybe uint8) = Box;');
    expect(() => r.encodeCell({ kind: 'Box', m: 12 })).toThrow(
        'Maybe shorthand requires a unique matching constructor',
    );
    const explicit = { kind: 'Box', m: { kind: 'Maybe_b', y: 12 } };
    expect(r.decodeCell(r.encodeCell(explicit))).toEqual(explicit);
});

it.each([runtimeBy, parseTLB])('round-trips a singleton Maybe record and its shorthand', (make) => {
    const r = make('some$0 {X:Type} item:X = Maybe X; _ m:(Maybe uint8) tail:uint8 = Box;');
    const wire = beginCell().storeBit(0).storeUint(12, 8).storeUint(31, 8).endCell();
    const record = r.decodeCell(wire);
    expect(record).toEqual({ kind: 'Box', m: { kind: 'Maybe', item: 12 }, tail: 31 });
    expect(r.encodeCell(record).equals(wire)).toBe(true);
    expect(r.encodeCell({ kind: 'Box', m: 12, tail: 31 }).equals(wire)).toBe(true);
});
