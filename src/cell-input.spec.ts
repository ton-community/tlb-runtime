import { runInNewContext } from 'node:vm';

import { beginCell } from '@ton/core';

import { decodeCell, parseCell, runtimeBy, TLBRuntime, unwrap, TLBDataError, TypedCell } from './index';

const schema = '_ x:uint8 = Full;';
const bytes = beginCell().storeUint(42, 8).endCell().toBoc();

it('reads one root from the exact byte view across the public decoders', () => {
    const padded = new Uint8Array(bytes.length + 2);
    padded.set(bytes, 1);
    for (const input of [
        bytes,
        Uint8Array.from(bytes).buffer,
        runInNewContext('new Uint8Array(bytes).buffer', { bytes }) as ArrayBuffer,
        padded.subarray(1, -1),
        new DataView(padded.buffer, 1, bytes.length),
    ]) {
        const runtime = runtimeBy<{ kind: 'Full'; x: number }>(schema);
        const typed: { kind: 'Full'; x: number } = runtime.decodeCell(input);
        const fallback: TypedCell = unwrap(TLBRuntime.from(schema)).decodeCell(input);
        expect(typed).toEqual({ kind: 'Full', x: 42 });
        expect(fallback).toEqual(typed);
        expect(decodeCell(schema, input)).toEqual(typed);
        expect(parseCell(schema, input)).toEqual(typed);
        expect(unwrap(runtime.deserialize(input))).toEqual(typed);
    }
    for (const input of [padded, Buffer.from('b5ee9c7201010202000600010002aa0002bb', 'hex')]) {
        expect(() => decodeCell(schema, input)).toThrow(TLBDataError);
        expect(runtimeBy(schema).deserialize(input).success).toBe(false);
    }
});

it('reports unsupported JavaScript inputs and malformed raw buffers as data errors', () => {
    const runtime = runtimeBy(schema);
    for (const input of [null, {}, 42, new ArrayBuffer(1)]) {
        const decode = () => runtime.decodeCell(input as ArrayBuffer);
        expect(decode).toThrow(TLBDataError);
        expect(runtime.deserialize(input as ArrayBuffer)).toMatchObject({
            success: false,
            error: expect.any(TLBDataError),
        });
    }
});

it('returns the original TL-B source for each runtime', () => {
    const source = '// original formatting\n_ x:uint8 = First;\n';
    const runtime = runtimeBy(source);
    expect(unwrap(runtime.changeSchema(schema)).toTLB()).toBe(schema);
    expect(runtime.toTLB()).toBe(source);
});
