import { beginCell, Dictionary } from '@ton/core';

import { DecodeLimitError, runtimeBy, TLBDataError, unwrap } from './index';

const cell = beginCell().storeUint(42, 8).endCell();
it('continues after partial matches within one type and between root types', () => {
    const runtime = runtimeBy('short$_ x:uint4 = Value; full$_ x:uint8 = Value; _ x:uint4 = Other;');
    expect(runtime.decodeCell(cell).kind).toBe('Other');
    expect(runtime.decodeCell(cell, { rootType: 'Value' }).kind).toBe('Value_short');
    for (const rootType of [undefined, 'Value']) {
        expect(runtime.decodeCell(cell, { rootType, exact: true })).toEqual({ kind: 'Value_full', x: 42 });
    }
    expect(() => runtime.decodeCell(cell, { rootType: 'Other', exact: true })).toThrow('4 bits and 0 refs');
    const extra = beginCell().storeSlice(cell.beginParse()).storeRef(cell).endCell();
    expect(() => runtime.decodeCell(extra, { exact: true })).toThrow(TLBDataError);
    expect(runtime.deserialize(extra, { exact: true }).success).toBe(false);
});

it('shares exact retries across root selection and constructor choices, then resets them', () => {
    const schema = 'short$_ x:uint4 = Value; full$_ x:uint8 = Value; _ x:uint4 = Other;';
    const runtime = runtimeBy(schema, { maxExactRetries: 1 });
    expect(() => runtime.decodeCell(cell, { exact: true })).toThrow(DecodeLimitError);
    expect(runtime.decodeCell(cell, { rootType: 'Value', exact: true }).kind).toBe('Value_full');
    expect(runtime.decodeCell(cell).kind).toBe('Other');
    expect(runtimeBy(schema, { maxExactRetries: 2 }).decodeCell(cell, { exact: true }).kind).toBe('Value_full');
});

it('reads dictionary value alternatives without spending root retries', () => {
    const runtime = runtimeBy('wide$_ a:uint16 = L; narrow$_ a:uint8 = L; _ d:(HashmapE 16 L) = R;', {
        maxExactRetries: 0,
    });
    const dictionary = Dictionary.empty(Dictionary.Keys.Uint(16), Dictionary.Values.Uint(8));
    dictionary.set(1, 42);
    const wire = beginCell().storeDict(dictionary).endCell();
    const exact = runtime.decodeCell(wire, { rootType: 'R', exact: true });
    expect(Array.from(exact.d as Dictionary<number, unknown>)).toEqual([[1, { kind: 'L_narrow', a: 42 }]]);
    expect(runtime.encodeCell(exact).equals(wire)).toBe(true);
});

it('checks only the root, preserves tie order and accepts numeric bindings', () => {
    const nested = runtimeBy('_ x:uint4 = Short; _ nested:^Short = Parent;');
    expect(nested.decodeCell(beginCell().storeRef(cell).endCell(), { rootType: 'Parent', exact: true }).kind).toBe(
        'Parent',
    );
    const tie = runtimeBy('_ x:uint8 = A; _ y:uint8 = B;');
    expect(tie.decodeCell(cell, { exact: true })).toEqual(tie.decodeCell(cell));
    const sized = runtimeBy('_ {n:#} x:(uint n) = Sized n;');
    expect(unwrap(sized.deserialize(cell, { rootType: 'Sized', args: [8], exact: true }))).toMatchObject({ x: 42 });
    expect(() => sized.decodeCell(cell, { args: [] })).toThrow(TLBDataError);
});

it('consumes the bits and references of an inline Cell in exact mode', () => {
    const runtime = runtimeBy('_ header:uint8 body:Cell = Msg;');
    const body = beginCell().storeBit(1).storeRef(cell).endCell();
    const msg = beginCell().storeUint(7, 8).storeSlice(body.beginParse()).endCell();
    const options = { rootType: 'Msg', exact: true };
    for (const decoded of [runtime.decodeCell(msg, options), unwrap(runtime.deserialize(msg, options))]) {
        expect(decoded).toMatchObject({ kind: 'Msg', header: 7 });
        expect(runtime.encodeCell(decoded).equals(msg)).toBe(true);
    }
});

it.each([
    ['#', 32, 1],
    ['uint8', 8, 8],
] as const)('reads only the explicit %s field for a constant result argument', (field, bits, argument) => {
    const runtime = runtimeBy(`_ n:${field} = P ${argument};`);
    const wire = beginCell().storeUint(7, bits).endCell();
    const options = { rootType: 'P', exact: true };
    const data = { kind: 'P', n: 7 };
    expect(runtime.decodeCell(wire, options)).toEqual(data);
    expect(runtime.encodeCell(data).equals(wire)).toBe(true);
    const extra = beginCell().storeUint(5, 32).storeSlice(wire.beginParse()).endCell();
    expect(() => runtime.decodeCell(extra, options)).toThrow(TLBDataError);
});

it('reports an incomplete root even when a fieldless helper exactly fits the empty cell', () => {
    const runtime = runtimeBy('unit$_ = Unit; _ x:uint32 = Root;');
    expect(() => runtime.decodeCell(beginCell().endCell(), { exact: true })).toThrow(TLBDataError);
});

it('finds an earlier exact root after a missing reference or an incomplete tag', () => {
    const leaf = beginCell().endCell();
    const runtime = runtimeBy('_ a:^Cell = Inner; _ i:^Inner = Outer;');
    const cell = beginCell().storeRef(leaf).endCell();
    expect(runtime.decodeCell(cell, { exact: true })).toEqual({ kind: 'Inner', a: leaf });
    const tagged = runtimeBy('a$10 = A; b$1010 = B;');
    expect(tagged.decodeCell(beginCell().storeUint(2, 2).endCell(), { exact: true })).toEqual({ kind: 'A' });
});

it('tries a fully consuming root after a nested anonymous group runs out of references', () => {
    const runtime = runtimeBy('_ leaf:^Cell = Earlier; _ ^[ ^[ a:uint8 ] ] = Outer;');
    const leaf = beginCell().endCell();
    const wire = beginCell().storeRef(leaf).endCell();
    expect(runtime.decodeCell(wire, { exact: true })).toEqual({ kind: 'Earlier', leaf });
});

it('checks tagless constraints before accepting a fully consumed root', () => {
    const runtime = runtimeBy('_ a:uint8 = A; _ b:(## 8) { b <= 3 } = B;');
    const wire = beginCell().storeUint(200, 8).endCell();
    expect(runtime.decodeCell(wire, { exact: true })).toEqual({ kind: 'A', a: 200 });
});

it('keeps a nested tagged read error over an exact alternative', () => {
    const runtime = runtimeBy('some$1 r:^Cell = Option; _ a:uint8 = A; _ m:Option = Outer;');
    const wire = beginCell().storeUint(128, 8).endCell();
    expect(() => runtime.decodeCell(wire, { exact: true })).toThrow(TLBDataError);
});

it('preserves a matched payload error even when a catch-all consumes the entire cell', () => {
    const runtime = runtimeBy('known#ab x:uint8 = Msg; _ rest:Cell = Msg; _ msg:Msg = Box;');
    const truncated = beginCell().storeUint(0xab, 8).endCell();
    expect(() => runtime.decodeCell(truncated, { rootType: 'Box', exact: true })).toThrow();
    const unknown = beginCell().storeUint(0xac, 8).endCell();
    expect(runtime.decodeCell(unknown, { rootType: 'Box', exact: true })).toMatchObject({
        kind: 'Box',
        msg: { kind: 'Msg__' },
    });
});

it('selects a fully consumed tagless root after an unsolvable equality', () => {
    const r = runtimeBy('_ x:(## 8) = Small; _ x:(## 8) { y:# } { 2 * y = x } = Even;');
    expect(r.decodeCell(beginCell().storeUint(5, 8).endCell(), { exact: true })).toEqual({ kind: 'Small', x: 5 });
    expect(r.decodeCell(beginCell().storeUint(4, 8).endCell(), { exact: true })).toEqual({ kind: 'Even', x: 4, y: 2 });
});

it('skips an ineligible compound result without consuming the following field in exact mode', () => {
    const runtime = runtimeBy(
        'even$1 {n:#} x:uint8 = Choice (2 * n); odd$_ = Choice 1; _ c:(Choice 1) tail:uint8 = Box;',
    );
    const wire = beginCell().storeUint(0x80, 8).endCell();
    const data = runtime.decodeCell(wire, { rootType: 'Box', exact: true });
    expect(data).toEqual({ kind: 'Box', c: { kind: 'Choice_odd' }, tail: 128 });
    expect(runtime.encodeCell(data).equals(wire)).toBe(true);
});

it('keeps trailing data behind a matched tag out of the tagless catch-all', () => {
    const runtime = runtimeBy('known#ab x:uint8 = Msg; _ rest:Cell = Msg;');
    const wire = beginCell().storeUint(0xab0102, 24).endCell();
    expect(() => runtime.decodeCell(wire, { rootType: 'Msg', exact: true })).toThrow(/8 bits and 0 refs remaining/);
});

it('reports trailing data behind a matched tag even when an earlier root fits', () => {
    const runtime = runtimeBy('_ a:uint16 b:uint8 = Gen; known#ab x:uint8 = Msg;');
    const wire = beginCell().storeUint(0xab0102, 24).endCell();
    expect(runtime.decodeCell(wire)).toEqual({ kind: 'Msg', x: 1 });
    expect(() => runtime.decodeCell(wire, { exact: true })).toThrow('Msg: 8 bits and 0 refs remaining');
});

it('preserves a nested payload error when a sibling leaves trailing bits', () => {
    const runtime = runtimeBy('some$1 r:^Cell = Option; _ a:uint8 = A; _ s:uint4 = Outer; _ m:Option = Outer;');
    const wire = beginCell().storeUint(128, 8).endCell();
    for (const rootType of [undefined, 'Outer']) {
        expect(() => runtime.decodeCell(wire, { rootType, exact: true })).toThrow(/No more references/);
    }
});

it('tries the full-width nested tagless alternative at the end of the root', () => {
    const r = runtimeBy('short$_ x:uint4 = V; full$_ x:uint8 = V; _ v:V = Root;');
    const cell = beginCell().storeUint(42, 8).endCell();
    expect(r.decodeCell(cell, { rootType: 'Root', exact: true })).toEqual({
        kind: 'Root',
        v: { kind: 'V_full', x: 42 },
    });
    expect(r.decodeCell(cell, { rootType: 'Root' })).toEqual({ kind: 'Root', v: { kind: 'V_short', x: 2 } });
});

describe('exact inline tails', () => {
    const alternatives = 'short$_ x:uint8 = T; full$_ x:uint8 y:uint8 = T;';
    const body = beginCell().storeUint(0x0102, 16);
    const ref = beginCell().storeUint(7, 8).endCell();

    it.each(['r:^Cell', '^[ z:uint8 ]', 'r:^Cell s:^Cell'])('reserves the following refs for %s', (suffix) => {
        const r = runtimeBy(alternatives + ' _ t:T ' + suffix + ' = Root;');
        const cell = beginCell().storeBuilder(body).storeRef(ref);
        if (suffix.includes('s:^Cell')) cell.storeRef(ref);
        const wire = cell.endCell();
        const data = r.decodeCell(wire, { rootType: 'Root', exact: true });
        expect(data.t).toEqual({ kind: 'T_full', x: 1, y: 2 });
        expect(r.encodeCell(data).equals(wire)).toBe(true);
    });

    it.each([
        ['_ {X:Type} v:X = Box X;', 'Box', false],
        ['nothing$0 {X:Type} = Maybe X; just$1 {X:Type} v:X = Maybe X;', 'Maybe', true],
    ] as const)('forwards the tail through %s', (schema, type, tagged) => {
        const r = runtimeBy(alternatives + schema + ' _ b:(' + type + ' T) = Root;');
        const cell = beginCell();
        if (tagged) cell.storeBit(true);
        const wire = cell.storeBuilder(body).endCell();
        const data = r.decodeCell(wire, { rootType: 'Root', exact: true });
        expect(r.encodeCell(data).equals(wire)).toBe(true);
    });

    it('reserves parent and wrapper refs while the inline body reads its own ref', () => {
        const r = runtimeBy(
            'short$_ x:uint8 = T; full$_ x:uint8 value:^Cell = T; _ {X:Type} v:X a:^Cell = Box X; _ b:(Box T) z:^Cell = Root;',
        );
        const cell = beginCell().storeUint(1, 8).storeRef(ref).storeRef(ref).storeRef(ref).endCell();
        const data = r.decodeCell(cell, { rootType: 'Root', exact: true });
        expect(data).toMatchObject({ b: { v: { kind: 'T_full' } } });
        expect(r.encodeCell(data).equals(cell)).toBe(true);
    });
});

it('rejects unclaimed references after reserving the declared suffix', () => {
    const r = runtimeBy('_ n:uint8 = Body; _ body:Body r:^Cell = Root;');
    const ref = beginCell().endCell();
    const wire = beginCell().storeUint(42, 8).storeRef(ref).storeRef(ref).endCell();
    expect(() => r.decodeCell(wire, { rootType: 'Root', exact: true })).toThrow(TLBDataError);
    expect(r.decodeCell(wire, { rootType: 'Root' }).body).toEqual({ kind: 'Body', n: 42 });
});

it.each([0, 1])('reserves an active conditional reference with flag %i', (flag) => {
    const r = runtimeBy('short$_ a:uint8 = Inner; long$_ a:uint16 = Inner; _ f:(## 1) x:Inner y:f?^Cell = T;');
    const builder = beginCell().storeBit(flag).storeUint(0x1234, 16);
    if (flag) builder.storeRef(beginCell().endCell());
    const cell = builder.endCell();
    const data = r.decodeCell(cell, { rootType: 'T', exact: true });
    expect(data.x).toEqual({ kind: 'Inner_long', a: 0x1234 });
    expect(r.encodeCell(data).equals(cell)).toBe(true);
});

it.each([
    ['_ raw:uint24 = Earlier; _ child:Msg = Root;', undefined],
    ['wrap$_ child:Msg = Root; fallback$_ raw:uint24 = Root;', 'Root'],
] as const)('reports trailing data behind a nested tag with %s', (suffix, rootType) => {
    const runtime = runtimeBy('known#ab x:uint8 = Msg; ' + suffix);
    const wire = beginCell().storeUint(0xab0102, 24).endCell();
    expect(() => runtime.decodeCell(wire, { exact: true, rootType })).toThrow('Msg: 8 bits and 0 refs remaining');
});

it('passes the root boundary to an active conditional inline value', () => {
    const runtime = runtimeBy('short$_ x:uint4 = V; full$_ x:uint8 = V; _ flag:(## 1) v:flag?V = Root;');
    const data = { kind: 'Root', flag: 1, v: { kind: 'V_full', x: 42 } };
    expect(runtime.decodeCell(runtime.encodeCell(data), { rootType: 'Root', exact: true })).toEqual(data);
});

it.each(['x:uint32', 'r:^Cell'])('preserves a nested tagged payload error for %s', (field) => {
    const runtime = runtimeBy('known#ab ' + field + ' = Msg; wrap$_ child:Msg = Root; fallback$_ raw:uint24 = Root;');
    const wire = beginCell().storeUint(0xab0102, 24).endCell();
    for (const exact of [false, true]) {
        expect(() => runtime.decodeCell(wire, { rootType: 'Root', exact })).toThrow(TLBDataError);
    }
});

it('allows an exact fallback when only the enclosing tagless layout leaves a tail', () => {
    const child = 'known#ab x:uint8 = Msg; ';
    const wire = beginCell().storeUint(0xab010203, 32).endCell();
    const wrapped = runtimeBy(child + 'wrap$_ child:Msg tail:uint8 = Root; fallback$_ raw:uint32 = Root;');
    expect(wrapped.decodeCell(wire, { rootType: 'Root', exact: true }).kind).toBe('Root_fallback');

    const inferred = runtimeBy(child + '_ raw:uint32 = Earlier; _ child:Msg tail:uint8 = Root;');
    expect(inferred.decodeCell(wire, { exact: true }).kind).toBe('Earlier');
});

it.each([1, 2])('passes the exact boundary to the last of %i inline elements', (count) => {
    const runtime = runtimeBy(`short$_ x:uint4 = V; full$_ x:uint8 = V; _ v:(${count} * V) ref:^Cell = Root;`);
    const v = [...Array(count - 1).fill({ kind: 'V_short', x: 7 }), { kind: 'V_full', x: 42 }];
    const data = { kind: 'Root', v, ref: beginCell().endCell() };
    expect(runtime.decodeCell(runtime.encodeCell(data), { rootType: 'Root', exact: true })).toEqual(data);
});

it('uses declaration order for an ambiguous repetition that exactly consumes the root', () => {
    const runtime = runtimeBy('short$_ x:uint4 = V; full$_ x:uint8 = V; _ v:(2 * V) = Root;');
    const wire = beginCell().storeUint(0x2a1, 12).endCell();
    const first = {
        kind: 'Root',
        v: [
            { kind: 'V_full', x: 42 },
            { kind: 'V_short', x: 1 },
        ],
    };
    const second = {
        kind: 'Root',
        v: [
            { kind: 'V_short', x: 2 },
            { kind: 'V_full', x: 161 },
        ],
    };
    expect(runtime.encodeCell(first).equals(wire)).toBe(true);
    expect(runtime.encodeCell(second).equals(wire)).toBe(true);
    expect(runtime.decodeCell(wire, { rootType: 'Root', exact: true })).toEqual(second);
});
