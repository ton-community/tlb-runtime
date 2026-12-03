import { beginCell } from '@ton/core';

import { runtimeBy, TLBDataError, TLBSchemaError } from './index';

it('counts only string cells, preserves UTF-8 bytes across splits and ignores sibling refs', () => {
    const schema = 'm$1 child:^Cell prefix:uint8 text:SnakeString = M;';
    const limited = runtimeBy(schema, { maxSnakeDepth: 2 });
    let child = beginCell().endCell();
    for (let i = 0; i < 8; i++) child = beginCell().storeRef(child).endCell();
    const data = { kind: 'M', child, prefix: 0, text: 'я'.repeat(126) };
    const cell = runtimeBy(schema).encodeCell(data);
    expect(limited.encodeCell(data).equals(cell)).toBe(true);
    expect(limited.decodeCell(cell, { exact: true })).toEqual(data);
    const longer = { ...data, text: data.text + 'xx' };
    expect(() => limited.encodeCell(longer)).toThrow(TLBDataError);
    expect(() => limited.decodeCell(runtimeBy(schema).encodeCell(longer), { rootType: 'M' })).toThrow(
        'exceeds 2 cells',
    );
});

it('applies the same inclusive limit to referenced strings, including empty cells', () => {
    const limited = runtimeBy('_ s:^SnakeString = S;', { maxSnakeDepth: 1 });
    for (const s of ['', 'x'.repeat(127)]) expect(limited.decodeCell(limited.encodeCell({ kind: 'S', s })).s).toBe(s);
    expect(() => limited.encodeCell({ kind: 'S', s: 'x'.repeat(128) })).toThrow('exceeds 1 cells');
    expect(() => runtimeBy('_ = S;', { maxSnakeDepth: 0 })).toThrow(TLBSchemaError);
});

it('reads and writes ten thousand cells with the default unlimited depth', () => {
    const runtime = runtimeBy('_ text:SnakeString = Message;');
    const text = 'x'.repeat(127 * 10000);
    const wire = runtime.encodeCell({ kind: 'Message', text });
    expect(runtime.decodeCell(wire, { rootType: 'Message' }).text).toBe(text);
});

it.each(['SnakeString', '^SnakeString'])('rejects malformed UTF-8 in %s and preserves a valid BOM', (type) => {
    const r = runtimeBy('_ text:' + type + ' = Message;');
    const wire = (bytes: Buffer) => {
        const tail = beginCell().storeBuffer(bytes).endCell();
        return type.startsWith('^') ? beginCell().storeRef(tail).endCell() : tail;
    };
    expect(() => r.decodeCell(wire(Buffer.from([0xff, 0xfe, 65])), { rootType: 'Message' })).toThrow(TLBDataError);
    const original = wire(Buffer.from('\uFEFFa'));
    const data = r.decodeCell(original);
    expect(data.text).toBe('\uFEFFa');
    expect(r.encodeCell(data).equals(original)).toBe(true);
});

it('reports a data error when a SnakeString continuation needs a fifth reference', () => {
    const r = runtimeBy('_ a:^Cell b:^Cell c:^Cell d:^Cell text:SnakeString = Message;');
    const ref = beginCell().endCell();
    const encode = (text: string) => r.encodeCell({ kind: 'Message', a: ref, b: ref, c: ref, d: ref, text });
    expect(encode('x'.repeat(127)).refs).toHaveLength(4);
    expect(() => encode('x'.repeat(128))).toThrow(TLBDataError);
});

it.each(['r:^Cell', 'x:uint8'])('rejects inline SnakeString before %s at compilation', (suffix) => {
    expect(() => runtimeBy('_ s:SnakeString ' + suffix + ' = T;')).toThrow(/SnakeString.*last/);
    const r = runtimeBy('_ s:^SnakeString ' + suffix + ' = T;');
    for (const s of ['hi', 'x'.repeat(200)]) {
        const data = suffix === 'r:^Cell' ? { kind: 'T', s, r: beginCell().endCell() } : { kind: 'T', s, x: 1 };
        const wire = r.encodeCell(data);
        expect(r.encodeCell(r.decodeCell(wire)).equals(wire)).toBe(true);
    }
});
it('checks inline wrappers and reference groups at their own cell boundary', () => {
    expect(() => runtimeBy('_ s:SnakeString = S; _ v:S r:^Cell = R;')).toThrow(/SnakeString.*last/);
    expect(() => runtimeBy('_ ^[ s:SnakeString x:uint8 ] = R;')).toThrow(/SnakeString.*last/);
    expect(() => runtimeBy('_ ^[ s:SnakeString ] x:uint8 = R;')).not.toThrow();
});

it('validates SnakeString after binding an inline type parameter', () => {
    const box = '_ {X:Type} v:X = Box X; ';
    expect(() => runtimeBy(box + '_ b:(Box SnakeString) n:uint8 = Root;')).toThrow(/SnakeString.*last/);
    expect(() => runtimeBy(box + '_ b:(Box ^SnakeString) n:uint8 = Root;')).not.toThrow();
});

it('rejects repeated inline SnakeString without a cell boundary', () => {
    expect(() => runtimeBy('_ text:(2 * SnakeString) = Message;')).toThrow(
        /repeated inline SnakeString.*\^SnakeString/,
    );
    expect(() => runtimeBy('_ text:(2 * ^SnakeString) = Message;')).not.toThrow();
    expect(() => runtimeBy('_ text:SnakeString = Message;')).not.toThrow();
});

it('checks the inline tail inside a repeated wrapper', () => {
    expect(() => runtimeBy('_ s:SnakeString = S; _ values:(2 * S) = Rows;')).toThrow(/repeated inline SnakeString/);
    const runtime = runtimeBy('_ values:(2 * ^SnakeString) = Rows;');
    const data = { kind: 'Rows', values: ['a', 'b'] };
    expect(runtime.decodeCell(runtime.encodeCell(data))).toEqual(data);
});
