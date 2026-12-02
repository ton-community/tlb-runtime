import { beginCell } from '@ton/core';

import { runtimeBy, TLBDataError, unwrap } from './index';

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
