import { TLBSchemaError } from './errors';
import { MathExprEvaluator } from './MathExprEvaluator';
import { standard } from './standard-tlb';
import { unwrap } from './Result';
import { Schema } from './schema/Schema';
import type { TLBConstructor, TLBFieldType, TLBMathExpr, TLBType } from './types';

// Match the compiled layout so comments and tag spelling do not affect recognition.
let standardVarUint: string | undefined;
function isStandardVarUint(c: TLBConstructor): boolean {
    if (c.tag.bitLen || c.constraints.length) return false;
    const layout = (ctor: TLBConstructor) => JSON.stringify([ctor.parameters, ctor.fields]);
    if (!standardVarUint) {
        const schema = unwrap(Schema.from('var_uint$_ {n:#} len:(#< n) value:(uint (len * 8)) = VarUInteger n;'));
        standardVarUint = layout(schema.getTLBTypes().get('VarUInteger')!.constructors[0]);
    }
    return layout(c) === standardVarUint;
}

const hashmapTypes = ['HashmapE', 'Hashmap', 'HashmapNode', 'HmLabel', 'Unary', 'Bit'] as const;
let dictionaryLayouts: string[] | undefined;

function isStandardDictionary(all: ReadonlyMap<string, TLBType>): boolean {
    const layout = (type?: TLBType) =>
        JSON.stringify(
            type?.constructors.map((c) => JSON.stringify([c.tag, c.parameters, c.fields, c.constraints])).sort(),
        );
    if (!dictionaryLayouts) {
        const reference = unwrap(Schema.from(hashmapTypes.map((n) => standard[n]).join(' '))).getTLBTypes();
        dictionaryLayouts = hashmapTypes.map((name) => layout(reference.get(name)));
    }
    return hashmapTypes.every((name, i) => layout(all.get(name)) === dictionaryLayouts![i]);
}

export function abiRootTypes(all: ReadonlyMap<string, TLBType>, root: string): ReadonlyMap<string, TLBType> {
    const result = new Map<string, TLBType>();
    const instances = new Map<string, string>();
    function visit(name: string, args: TLBFieldType[]) {
        const type = all.get(name);
        if (!type) throw new TLBSchemaError('Unknown ABI root or field type: ' + name);
        const key = JSON.stringify(args);
        if (instances.has(name)) {
            if (instances.get(name) !== key)
                throw new TLBSchemaError(name + ': multiple specializations require different data kinds');
            return;
        }
        instances.set(name, key);
        const constructors = type.constructors.map((c) => {
            const bindings = new Map<string, TLBFieldType>();
            if (args.length !== c.parameters.length)
                throw new TLBSchemaError(name + ': expected concrete type arguments');
            for (const [i, p] of c.parameters.entries()) {
                const arg = args[i];
                if (
                    p.variable.type === '#' &&
                    (p.paramExpr?.kind !== 'TLBVarExpr' ||
                        p.paramExpr.x !== p.variable.name ||
                        p.variable.isField ||
                        p.variable.negated ||
                        arg.kind !== 'TLBNumberType' ||
                        arg.bits.kind !== 'TLBNumberExpr')
                )
                    throw new TLBSchemaError(name + ': expected concrete numeric argument for ' + p.variable.name);
                bindings.set(p.variable.name, arg);
            }
            function fold(expr: TLBMathExpr): TLBMathExpr {
                if (expr.kind === 'TLBVarExpr') {
                    const arg = bindings.get(expr.x);
                    return arg?.kind === 'TLBNumberType' && arg.bits.kind === 'TLBNumberExpr' ? arg.bits : expr;
                }
                if (expr.kind === 'TLBNumberExpr') return expr;
                const bound =
                    expr.kind === 'TLBBinaryOp'
                        ? { ...expr, left: fold(expr.left), right: fold(expr.right) }
                        : { ...expr, value: fold(expr.value) };
                if (
                    bound.kind === 'TLBBinaryOp'
                        ? bound.left.kind === 'TLBNumberExpr' && bound.right.kind === 'TLBNumberExpr'
                        : bound.value.kind === 'TLBNumberExpr'
                ) {
                    try {
                        return { kind: 'TLBNumberExpr', n: new MathExprEvaluator().evaluate(bound) };
                    } catch (error) {
                        throw new TLBSchemaError(
                            name + ': ' + (error instanceof Error ? error.message : String(error)),
                        );
                    }
                }
                return bound;
            }
            function substitute(t: TLBFieldType): TLBFieldType {
                if (t.kind === 'TLBRefType' || t.kind === 'TLBCellInsideType')
                    return { ...t, value: substitute(t.value) };
                if (t.kind === 'TLBHashmapType') return { ...t, key: fold(t.key), value: substitute(t.value) };
                if (t.kind === 'TLBNumberType' || t.kind === 'TLBBitsType') return { ...t, bits: fold(t.bits) };
                if (t.kind === 'TLBVarIntegerType')
                    return { ...t, n: fold(t.n), upperBound: t.upperBound && fold(t.upperBound) };
                if (t.kind === 'TLBExprMathType') {
                    const expr = fold(t.initialExpr);
                    return expr.kind === 'TLBNumberExpr'
                        ? { kind: 'TLBNumberType', signed: false, bits: expr }
                        : { ...t, initialExpr: expr };
                }
                if (t.kind !== 'TLBNamedType') return t;
                return (
                    (!t.arguments.length && bindings.get(t.name)) || { ...t, arguments: t.arguments.map(substitute) }
                );
            }
            const fields = c.fields
                .filter((f) => !(f.implicit && f.name && bindings.has(f.name)))
                .map((f) => ({ ...f, fieldType: lower(substitute(f.fieldType)) }));
            const abiConstants = c.parameters.flatMap((p, i) => {
                const arg = args[i];
                return p.variable.type === '#' && arg.kind === 'TLBNumberType' && arg.bits.kind === 'TLBNumberExpr'
                    ? [{ name: p.variable.name, value: arg.bits.n }]
                    : [];
            });
            return { ...c, fields, parameters: [], abiConstants };
        });
        result.set(name, { ...type, constructors });
    }
    function lower(t: TLBFieldType): TLBFieldType {
        if (t.kind === 'TLBRefType' || t.kind === 'TLBCellInsideType' || t.kind === 'TLBHashmapType')
            return { ...t, value: lower(t.value) };
        if (t.kind !== 'TLBNamedType' || !all.has(t.name)) return t;
        const cs = all.get(t.name)!.constructors;
        const [arg] = t.arguments;
        if (
            t.name === 'VarUInteger' &&
            cs.length === 1 &&
            isStandardVarUint(cs[0]) &&
            t.arguments.length === 1 &&
            arg.kind === 'TLBNumberType' &&
            arg.bits.kind === 'TLBNumberExpr' &&
            [16, 32].includes(arg.bits.n)
        )
            return {
                kind: 'TLBVarIntegerType',
                signed: false,
                upperBound: arg.bits,
                n: { kind: 'TLBNumberExpr', n: Math.log2(arg.bits.n) },
            };
        if (
            t.name === 'HashmapE' &&
            t.arguments.length === 2 &&
            arg.kind === 'TLBNumberType' &&
            arg.bits.kind === 'TLBNumberExpr' &&
            isStandardDictionary(all)
        ) {
            return { kind: 'TLBHashmapType', key: arg.bits, value: lower(t.arguments[1]) };
        }
        visit(t.name, t.arguments);
        return { ...t, arguments: [] };
    }
    visit(root, []);
    return result;
}
