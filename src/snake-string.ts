import { beginCell, Builder, Cell, Slice } from '@ton/core';

import { TLBDataError, TLBSchemaError } from './errors';
import type { TLBField, TLBFieldType, TLBType } from './types';

// A named inline wrapper inherits the cell-tail requirement of its constructors.
export function validateSnakeTails(types: ReadonlyMap<string, TLBType>): void {
    type Layout = { type: TLBType; tailArgs: number[]; consumesTail: boolean };
    const layouts = new Map<string, Layout>();
    function layout(type: TLBType, tailArgs: number[]): Layout {
        const key = type.name + ':' + tailArgs.join(',');
        let known = layouts.get(key);
        if (!known) {
            known = { type, tailArgs, consumesTail: false };
            layouts.set(key, known);
        }
        return known;
    }

    function consumesTail(t: TLBFieldType, params: ReadonlySet<string>, owner: string): boolean {
        if (t.kind === 'TLBNamedType') {
            if (t.name === 'SnakeString' || params.has(t.name)) return true;
            const target = types.get(t.name);
            if (!target) return false;
            const tailArgs = t.arguments.flatMap((arg, i) => (consumesTail(arg, params, owner) ? [i] : []));
            return layout(target, tailArgs).consumesTail;
        }
        if ('value' in t && typeof t.value === 'object') {
            if (t.kind === 'TLBMultipleType' && t.times.kind === 'TLBNumberExpr' && t.times.n === 0) return false;
            const inner = consumesTail(t.value, params, owner);
            if (inner && t.kind === 'TLBMultipleType' && !(t.times.kind === 'TLBNumberExpr' && t.times.n === 1))
                throw new TLBSchemaError(
                    owner + ': repeated inline SnakeString has no cell boundary; use ^SnakeString',
                );
            return (
                inner && (t.kind === 'TLBCondType' || t.kind === 'TLBConditionalType' || t.kind === 'TLBMultipleType')
            );
        }
        return false;
    }

    function check(fields: TLBField[], owner: string, params: ReadonlySet<string>): boolean {
        let tail = false;
        for (const f of fields) {
            if (f.implicit) continue;
            const t = f.fieldType;
            if (
                (t.kind === 'TLBNumberType' || t.kind === 'TLBBitsType') &&
                t.bits.kind === 'TLBNumberExpr' &&
                t.bits.n === 0
            )
                continue;
            if (tail)
                throw new TLBSchemaError(owner + ': inline SnakeString must be last in its cell; use ^SnakeString');
            if (f.subFields.length) check(f.subFields, owner, params);
            else tail = consumesTail(t, params, owner);
        }
        return tail;
    }
    for (const type of types.values()) layout(type, []);
    let changed: boolean;
    do {
        changed = false;
        for (const entry of layouts.values()) {
            for (const c of entry.type.constructors) {
                const params = new Set(
                    entry.tailArgs.flatMap((i) =>
                        c.parameters[i]?.variable.type === 'Type' ? [c.parameters[i].variable.name] : [],
                    ),
                );
                if (check(c.fields, entry.type.name, params) && !entry.consumesTail) {
                    entry.consumesTail = true;
                    changed = true;
                }
            }
        }
    } while (changed);
}

function checkDepth(depth: number, limit: number) {
    if (depth > limit) throw new TLBDataError(`SnakeString exceeds ${limit} cells`);
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function readSnakeString(slice: Slice, limit: number): string {
    const chunks: Buffer[] = [];
    for (;;) {
        checkDepth(chunks.length + 1, limit);
        if (slice.remainingBits % 8 || slice.remainingRefs > 1) throw new TLBDataError('Invalid SnakeString cell');
        chunks.push(slice.loadBuffer(slice.remainingBits / 8));
        if (!slice.remainingRefs) {
            try {
                return utf8.decode(Buffer.concat(chunks));
            } catch (error) {
                throw new TLBDataError('Invalid UTF-8 in SnakeString', error);
            }
        }
        slice = slice.loadRef().beginParse();
    }
}

export function writeSnakeString(value: string, builder: Builder, limit: number): void {
    const firstBytes = Math.floor(builder.availableBits / 8);
    const length = Buffer.byteLength(value, 'utf8');
    checkDepth(1 + Math.ceil(Math.max(0, length - firstBytes) / 127), limit);
    if (length > firstBytes && builder.availableRefs === 0)
        throw new TLBDataError('SnakeString needs a reference slot');
    const bytes = Buffer.from(value, 'utf8');
    let next: Cell | undefined;
    for (let end = length; end > firstBytes; ) {
        const start = firstBytes + 127 * Math.floor((end - firstBytes - 1) / 127);
        const tail = beginCell().storeBuffer(bytes.subarray(start, end));
        if (next) tail.storeRef(next);
        next = tail.endCell();
        end = start;
    }
    builder.storeBuffer(bytes.subarray(0, firstBytes));
    if (next) builder.storeRef(next);
}
