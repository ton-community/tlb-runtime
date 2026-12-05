import type { ResolvedField, ResolvedFieldType, ResolvedTypeGraph, TypeExportOptions } from './type-graph';

export interface JSONSchemaOptions extends TypeExportOptions {
    title?: string;
    additionalProperties?: boolean;
}

export interface JSONSchemaObject {
    $schema?: string;
    $ref?: string;
    title?: string;
    type?: string;
    description?: string;
    const?: string | boolean;
    pattern?: string;
    minimum?: number;
    maximum?: number;
    minItems?: number;
    maxItems?: number;
    items?: JSONSchemaObject;
    propertyNames?: JSONSchemaObject;
    additionalProperties?: boolean | JSONSchemaObject;
    properties?: Record<string, JSONSchemaObject>;
    required?: string[];
    definitions?: Record<string, JSONSchemaObject>;
    not?: JSONSchemaObject;
    anyOf?: JSONSchemaObject[];
    oneOf?: JSONSchemaObject[];
    allOf?: JSONSchemaObject[];
    'x-tlb-type'?: string;
}

function decimalIntegerPattern(max: bigint): string {
    if (max === 0n) return '0';
    const digits = max.toString();
    // Factor the common prefix: an equal digit continues the comparison,
    // a smaller one allows any remaining digits of the same width.
    let equalWidth = '';
    for (let i = digits.length - 1; i >= 0; i--) {
        equalWidth = digits[i] + equalWidth;
        const lo = i === 0 ? 1 : 0;
        const hi = Number(digits[i]) - 1;
        if (hi < lo) continue;
        const smaller = hi === lo ? String(lo) : `[${lo}-${hi}]`;
        const remaining = digits.length - i - 1;
        const suffix = remaining > 0 ? `[0-9]{${remaining}}` : '';
        equalWidth = `(?:${smaller}${suffix}|${equalWidth})`;
    }
    const shorter = digits.length > 1 ? `[1-9][0-9]{0,${digits.length - 2}}|` : '';
    return `(?:0|${shorter}${equalWidth})`;
}

export function jsonSchema(graph: ResolvedTypeGraph, options: JSONSchemaOptions): JSONSchemaObject {
    const ref = (target: string) => ({ $ref: '#/definitions/' + target });
    function object(fields: ResolvedField[], kind?: string): JSONSchemaObject {
        const entries = fields.map(({ name, tlbType, type, optional }): [string, JSONSchemaObject] => {
            const schema = field(type);
            if (name === 'kind' && optional && kind !== undefined)
                return [name, { anyOf: [schema, { const: kind }], description: tlbType }];
            // Draft-07 ignores siblings of $ref, including description.
            return [name, { ...(schema.$ref ? { allOf: [schema] } : schema), description: tlbType }];
        });
        const required = fields
            .filter((f) => !f.optional || (f.name === 'kind' && kind !== undefined))
            .map((f) => f.name);
        if (kind !== undefined && !fields.some((f) => f.name === 'kind')) {
            entries.unshift(['kind', { const: kind }]);
            required.unshift('kind');
        }
        return {
            type: 'object',
            properties: Object.fromEntries(entries),
            required,
            additionalProperties: options.additionalProperties ?? false,
        };
    }
    function field(t: ResolvedFieldType): JSONSchemaObject {
        switch (t.kind) {
            case 'ref':
                return ref(t.target);
            case 'unknown':
                return {};
            case 'object':
                return object(t.fields);
            case 'number':
                return {
                    type: 'integer',
                    ...(Number.isSafeInteger(t.min) && { minimum: t.min }),
                    ...(Number.isSafeInteger(t.max) && { maximum: t.max }),
                };
            case 'bigint': {
                const width = t.bitWidth;
                // Decimal strings carry full precision; JSON numbers must also fit a safe JS integer.
                const bounded = width !== undefined && width > 0 && width <= 1023;
                const magnitude = bounded ? 1n << BigInt(width - Number(t.signed)) : undefined;
                const min =
                    t.min !== undefined ? BigInt(t.min) : t.signed && magnitude !== undefined ? -magnitude : undefined;
                const max = t.max !== undefined ? BigInt(t.max) : magnitude === undefined ? undefined : magnitude - 1n;
                if (max !== undefined && max < 0n && !t.signed) return { not: {} };
                const positive = max === undefined ? '[0-9]+' : '0*' + decimalIntegerPattern(max);
                const negative = min === undefined ? '[0-9]+' : '0*' + decimalIntegerPattern(-min);
                const pattern = t.signed ? `^(?:${positive}|-${negative})$` : `^${positive}$`;
                return {
                    oneOf: [
                        { type: 'string', pattern },
                        {
                            type: 'integer',
                            minimum: Math.max(
                                Number(min ?? (t.signed ? Number.MIN_SAFE_INTEGER : 0)),
                                Number.MIN_SAFE_INTEGER,
                            ),
                            maximum: Math.min(Number(max ?? Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER),
                        },
                    ],
                    'x-tlb-type': 'bigint',
                };
            }
            case 'boolean':
                return t.value === undefined ? { type: 'boolean' } : { const: t.value };
            case 'string':
                return { type: 'string' };
            case 'bits':
                return {
                    ...(t.bitLength === 1
                        ? { type: 'boolean' }
                        : t.bitLength === undefined
                          ? { oneOf: [{ type: 'boolean' }, { type: 'string' }] }
                          : { type: 'string' }),
                    'x-tlb-type': 'bits' + (t.bitLength ?? ''),
                };
            // The public replacer writes a Cell as base64. encodeCell itself needs a live Cell.
            case 'cell':
                return { type: 'string', 'x-tlb-type': 'Cell', pattern: '^[A-Za-z0-9+/]+={0,2}$' };
            case 'address':
                if (t.variant === 'int') return { type: 'string', 'x-tlb-type': 'MsgAddressInt' };
                return {
                    oneOf: [{ type: 'string' }, { type: 'null' }],
                    'x-tlb-type': t.variant === 'ext' ? 'MsgAddressExt' : 'MsgAddress',
                };
            case 'nullable':
                return { oneOf: [field(t.inner), { type: 'null' }] };
            case 'dictionary': {
                const maxKey =
                    t.keyBits !== undefined && t.keyBits <= 1023 && t.keyBits >= 0
                        ? (1n << BigInt(t.keyBits)) - 1n
                        : undefined;
                return {
                    type: 'object',
                    propertyNames: {
                        pattern: maxKey === undefined ? '^(0|[1-9][0-9]*)$' : `^${decimalIntegerPattern(maxKey)}$`,
                    },
                    additionalProperties: field(t.value),
                    'x-tlb-type': 'Dictionary',
                };
            }
            case 'tuple':
                return { type: 'array', 'x-tlb-type': 'VmStack' };
            case 'array':
                return {
                    type: 'array',
                    items: field(t.item),
                    ...(t.length !== undefined && { minItems: t.length, maxItems: t.length }),
                };
        }
    }
    const definitions = Object.fromEntries(
        [...graph.types].map(([name, t]) => {
            if (t.alias) return [name, { ...field(t.alias), description: t.tlbName }];
            if (!t.variants.length) return [name, { description: t.tlbName, not: {} }];
            const variants = t.variants.map((v) => ({
                ...object(v.fields, v.kind),
                description: [t.tlbName, v.constructorName + (v.tag ?? '')].join(' — '),
            }));
            if (variants.length === 1) return [name, variants[0]];
            const exclusive = t.variants.every((v) => v.kind !== undefined && !v.fields.some((f) => f.name === 'kind'));
            return [name, { description: t.tlbName, [exclusive ? 'oneOf' : 'anyOf']: variants }];
        }),
    );
    return {
        $schema: 'http://json-schema.org/draft-07/schema#',
        ...(options.title !== undefined && { title: options.title }),
        ...(graph.root && ref(graph.root)),
        definitions,
    };
}
