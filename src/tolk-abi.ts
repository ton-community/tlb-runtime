import { sha256_sync } from '@ton/crypto';

import { standaloneTLB } from './standard-tlb';
import { TLBSchemaError } from './errors';
/** Tolk compiler ABI v1. Indices in fields and declarations address unique_types. */
type Node = Record<string, unknown>;

export interface TolkABI {
    abi_schema_version: string;
    contract_name: string;
    unique_types: Node[];
    declarations: Node[];
    [metadata: string]: unknown;
}

function fail(message: string): never {
    throw new TLBSchemaError('Tolk ABI: ' + message);
}

function list(value: unknown, path: string): Node[] {
    if (!Array.isArray(value) || value.some((x) => !x || typeof x !== 'object' || Array.isArray(x)))
        fail(path + ': expected an array of objects');
    return value;
}

function integer(value: unknown, min: number, max: number, path: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max)
        fail(path + ': invalid integer');
    return value;
}

function identifier(value: unknown, path: string): string {
    if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_]*$/.test(value)) fail(path + ': unsupported identifier');
    return value;
}

function declarationName(name: string) {
    if (
        !/^[A-Z][A-Za-z0-9_]*$/.test(name) ||
        /^(?:Any|VarInteger|Cell|Coins|MsgAddress(?:Int|Ext)?|SnakeString|HashmapE|VarUInteger|Type)$/.test(name)
    )
        fail(name + ': unsupported TL-B type name');
}

// The codec gives these names built-in semantics when used as field types.
function checkBuiltinLayout(d: Node, types: Node[], defs: Node[]) {
    if (d.name === 'Grams') {
        const fields = list(d.fields, 'Grams.fields');
        const amount = types[fields[0]?.ty_idx as number];
        if (
            d.kind !== 'struct' ||
            d.prefix ||
            fields.length !== 1 ||
            fields[0].name !== 'amount' ||
            amount?.kind !== 'varuintN' ||
            amount.n !== 16
        )
            fail('Grams: expected amount encoded as VarUInteger 16');
    }
    if (d.name === 'Bool') {
        const target = types[d.target_ty_idx as number];
        const variants = list(target?.variants, 'Bool.variants');
        if (
            d.kind !== 'alias' ||
            target?.kind !== 'union' ||
            variants.length !== 2 ||
            ![0, 1].every((bit) =>
                variants.some((v) => {
                    const variant = defs.find((item) => item.ty_idx === v.variant_ty_idx);
                    return (
                        v.prefix_num === bit &&
                        v.prefix_len === 1 &&
                        variant?.kind === 'struct' &&
                        variant.name === (bit ? 'Bool_bool_true' : 'Bool_bool_false') &&
                        list(variant.fields, 'Bool.fields').length === 0
                    );
                }),
            )
        )
            fail('Bool: expected false and true constructors with one-bit tags');
    }
}

function prefix(value: unknown, path: string): string {
    if (value === undefined) return '';
    if (!value || typeof value !== 'object') fail(path + ': invalid prefix');
    const { prefix_num, prefix_len } = value as Node;
    const len = integer(prefix_len, 1, 48, path);
    return integer(prefix_num, 0, 2 ** len - 1, path)
        .toString(2)
        .padStart(len, '0');
}

function checkTags(tags: string[], path: string) {
    if (tags.some((tag, i) => tags.some((other, j) => i !== j && other.startsWith(tag))))
        fail(path + ': ambiguous constructor prefixes');
}

function shortDigest(shape: string): string {
    return sha256_sync(shape).toString('hex').slice(0, 12);
}

function unionHelperName(
    variants: readonly (readonly [string, string])[],
    shape: string,
    taggedStructs: boolean,
): string {
    const types = variants.map(([, type]) => type);
    if (types.every((type) => /^[A-Za-z][A-Za-z0-9]*$/.test(type))) {
        const width = Math.ceil(Math.log2(variants.length));
        const tags = variants.map(([tag]) => tag);
        const ordinal = tags.every((tag, i) => tag === i.toString(2).padStart(width, '0'));
        // A declared name can itself contain a separator, e.g. AOrB | C and A | BOrC.
        const discriminator = types.some((type) => /Or|WithTags/.test(type)) ? shortDigest(shape) : '';
        const name =
            'TolkUnion' +
            discriminator +
            'Of' +
            types.join('Or') +
            (taggedStructs || ordinal ? '' : 'WithTags' + tags.join('And'));
        if (name.length <= 64) return name;
    }
    return 'TolkUnion' + shortDigest(shape);
}

const builtin = new Map([
    ['bool', 'Bool'],
    ['coins', 'Coins'],
    ['address', 'MsgAddressInt'],
    ['addressAny', 'MsgAddress'],
    ['string', '^SnakeString'],
    ['cell', '^Cell'],
    ['remaining', 'Cell'],
]);

// A declaration-only ABI has no contract roots and exports every concrete declaration.
function serializedRoots(abi: TolkABI): Map<unknown, string> | undefined {
    const bodies = {
        incoming_messages: 'IncomingMessage',
        incoming_external: 'ExternalMessage',
        outgoing_messages: 'OutgoingMessage',
        emitted_events: 'Event',
    };
    if (abi.storage === undefined && Object.keys(bodies).every((key) => abi[key] === undefined)) return undefined;
    const roots = new Map<unknown, string>();
    if (abi.storage !== undefined) {
        const storage = list([abi.storage], 'storage')[0];
        if (storage.storage_ty_idx !== undefined) roots.set(storage.storage_ty_idx, 'Storage');
        if (storage.storage_at_deployment_ty_idx !== undefined && !roots.has(storage.storage_at_deployment_ty_idx))
            roots.set(storage.storage_at_deployment_ty_idx, 'DeploymentStorage');
    }
    for (const [key, name] of Object.entries(bodies)) {
        for (const [i, message] of list(abi[key] ?? [], key).entries()) {
            if (!roots.has(message.body_ty_idx)) roots.set(message.body_ty_idx, name + (i + 1));
        }
    }
    if (!roots.size) fail('no serialized roots (storage, messages or events)');
    return roots;
}

function serializedTypes(
    roots: Map<unknown, string>,
    types: Node[],
    definitions: Node[],
    instances: Node[],
): Set<number> {
    const pending = [...roots.keys()];
    const byIndex = new Map([...definitions, ...instances].map((d) => [d.ty_idx, d]));
    const reachable = new Set<number>();
    while (pending.length) {
        const index = integer(pending.pop(), 0, types.length - 1, 'type index');
        if (reachable.has(index)) continue;
        reachable.add(index);
        const t = types[index];
        const d = byIndex.get(index);
        switch (t.kind) {
            case 'StructRef':
                if (!d) fail('unresolved struct ' + t.struct_name);
                if (Array.isArray(d.monomorphic_fields_ty_idx)) {
                    for (const field of d.monomorphic_fields_ty_idx) pending.push(field);
                } else {
                    for (const field of list(d.fields, String(t.struct_name))) pending.push(field.ty_idx);
                }
                break;
            case 'AliasRef':
                if (!d) fail('unresolved alias ' + t.alias_name);
                pending.push(d.monomorphic_target_ty_idx ?? d.target_ty_idx);
                break;
            case 'EnumRef':
                if (!d) fail('unresolved enum ' + t.enum_name);
                pending.push(d.encoded_as_ty_idx);
                break;
            case 'nullable':
            case 'cellOf':
                pending.push(t.inner_ty_idx);
                break;
            case 'mapKV':
                pending.push(t.key_ty_idx, t.value_ty_idx);
                break;
            case 'union':
                for (const variant of list(t.variants, 'variants')) pending.push(variant.variant_ty_idx);
                break;
        }
    }
    return reachable;
}

export function abiToTLB(abi: TolkABI): string {
    if (abi?.abi_schema_version !== '1.0') fail('expected abi_schema_version 1.0');
    const types = list(abi.unique_types, 'unique_types');
    const definitions = list(abi.declarations, 'declarations');
    const declarations: Node[] = [];
    const templates = new Map(definitions.filter((d) => d.type_params).map((d) => [d.name, d]));
    const reserved = new Set(definitions.map((d) => d.name));
    function allocateName(base: string): string {
        let name = base;
        while (reserved.has(name)) name += 'X';
        reserved.add(name);
        return name;
    }
    const instantiatedFrom = new Map<Node, unknown>();
    const instanceTables = [
        ['struct_instantiations', 'struct'],
        ['alias_instantiations', 'alias'],
    ] as const;
    const tables = instanceTables.map(([table, kind]) => ({ table, kind, entries: list(abi[table] ?? [], table) }));
    const roots = serializedRoots(abi);
    const reachable =
        roots &&
        serializedTypes(
            roots,
            types,
            definitions,
            tables.flatMap((t) => t.entries),
        );
    const included = (d: Node) => !reachable || reachable.has(d.ty_idx as number);
    for (const { table, kind, entries } of tables) {
        for (const instance of entries.filter(included)) {
            const ref = type(instance.ty_idx);
            const base = ref[kind + '_name'];
            const template = templates.get(base);
            if (!template || template.kind !== kind || !Array.isArray(ref.type_args_ty_idx))
                fail(table + ': missing template');
            if (template.custom_pack_unpack || instance.custom_pack_unpack)
                fail(String(base) + ': custom serialization');
            const name = allocateName(identifier(base, table) + 'Instance');
            const d: Node = { ...template, name, ty_idx: instance.ty_idx, type_params: undefined };
            if (kind === 'alias') d.target_ty_idx = instance.monomorphic_target_ty_idx;
            else {
                const fields = list(template.fields, String(base));
                const indices = instance.monomorphic_fields_ty_idx;
                if (!Array.isArray(indices) || indices.length !== fields.length) fail(name + ': invalid field indices');
                d.fields = fields.map((f, i) => ({ ...f, ty_idx: indices[i] }));
            }
            instantiatedFrom.set(d, base);
            declarations.push(d);
        }
    }
    declarations.push(...definitions.filter((d) => !d.type_params && included(d)));
    const byIndex = new Map<number, Node>();
    const names = new Set<string>();
    const renamed = new Map<unknown, string>();
    function type(i: unknown): Node {
        return types[integer(i, 0, types.length - 1, 'type index')];
    }
    for (const d of declarations) {
        const name = identifier(d.name, 'declaration');
        declarationName(name);
        checkBuiltinLayout(d, types, declarations);
        if (names.has(name)) fail(name + ': duplicate declaration');
        names.add(name);
        // The runtime uses the first underscore in a kind to separate its type and constructor.
        if (name.includes('_')) renamed.set(name, allocateName(name.replaceAll('_', 'X')));
        if (d.custom_pack_unpack) fail(name + ': custom serialization');
        const ref = type(d.ty_idx);
        const declaredName = instantiatedFrom.get(d) ?? name;
        const valid =
            (d.kind === 'struct' && ref.kind === 'StructRef' && ref.struct_name === declaredName) ||
            (d.kind === 'alias' && ref.kind === 'AliasRef' && ref.alias_name === declaredName) ||
            (d.kind === 'enum' && ref.kind === 'EnumRef' && ref.enum_name === declaredName);
        if (!valid || byIndex.has(d.ty_idx as number))
            fail(name + ': unsupported declaration or inconsistent type index');
        byIndex.set(d.ty_idx as number, d);
    }
    const helpers = new Map<number, string>();
    const helperLines: string[] = [];
    const helperNames = new Map<string, string>();
    function helper(index: number, shape: string, base: string, emit: (name: string) => string[]): string {
        const existing = helperNames.get(shape);
        const name = existing ?? allocateName(base);
        helpers.set(index, name);
        if (!existing) {
            helperNames.set(shape, name);
            helperLines.push(...emit(name));
        }
        return name;
    }
    function optionalLines(name: string, value: string, address: boolean): string[] {
        return [
            line('nothing', address ? '00' : '0', '', name),
            line('just', address ? '' : '1', 'value:' + value, name),
        ];
    }
    function fieldType(i: unknown, path: string, seen = new Set<Node>()): string {
        const t = type(i);
        if (seen.has(t)) fail(path + ': cyclic inline type expression');
        if (t.kind === 'nullable' || t.kind === 'addressOpt' || t.kind === 'union') {
            const idx = i as number;
            const known = helpers.get(idx);
            if (known) return known;
            const child = (index: unknown) => fieldType(index, path, new Set(seen).add(t));
            if (t.kind === 'union') {
                const members = list(t.variants, path);
                const variants = members.map((v) => [prefix(v, path), child(v.variant_ty_idx)] as const);
                const taggedStructs = members.every((v) => {
                    const d = byIndex.get(v.variant_ty_idx as number);
                    return d?.kind === 'struct' && d.prefix !== undefined;
                });
                const shape = JSON.stringify(variants);
                return helper(idx, shape, unionHelperName(variants, shape, taggedStructs), (name) =>
                    unionLines(t, name),
                );
            }
            let inner = t.kind === 'nullable' ? type(t.inner_ty_idx) : undefined;
            const aliases = new Set<Node>();
            while (inner?.kind === 'AliasRef') {
                if (aliases.has(inner)) fail(path + ': cyclic nullable alias');
                aliases.add(inner);
                const alias = declarations.find((d) => type(d.ty_idx) === inner);
                if (!alias) fail(path + ': unresolved nullable alias');
                inner = type(alias.target_ty_idx);
            }
            const optionalAddress = t.kind === 'addressOpt' || inner?.kind === 'address';
            const value = t.kind === 'addressOpt' ? 'MsgAddressInt' : child(t.inner_ty_idx);
            const shape = (optionalAddress ? 'address?' : 'maybe') + ':' + value;
            const base = /^\^?[A-Za-z][A-Za-z0-9]*$/.test(value)
                ? value.startsWith('^')
                    ? 'TolkMaybeRef' + value.slice(1)
                    : 'TolkMaybeOf' + value
                : 'TolkMaybeExpr' + shortDigest(shape);
            return helper(idx, shape, base, (name) => optionalLines(name, value, optionalAddress));
        }
        if (t.kind === 'cellOf') return '^' + fieldType(t.inner_ty_idx, path, new Set(seen).add(t));
        if (t.kind === 'varuintN' && (t.n === 16 || t.n === 32)) return '(VarUInteger ' + t.n + ')';
        if (t.kind === 'mapKV') {
            const key = type(t.key_ty_idx);
            if (key.kind !== 'uintN') fail(path + ': expected an unsigned dictionary key');
            return (
                '(HashmapE ' +
                integer(key.n, 1, 256, path) +
                ' ' +
                fieldType(t.value_ty_idx, path, new Set(seen).add(t)) +
                ')'
            );
        }
        if (t.kind === 'StructRef' || t.kind === 'AliasRef' || t.kind === 'EnumRef') {
            const d = byIndex.get(i as number);
            if (!d) fail(path + ': unresolved type reference');
            return renamed.get(d.name) ?? String(d.name);
        }
        if (t.kind === 'uintN' || t.kind === 'intN' || t.kind === 'bitsN') {
            const name = t.kind.slice(0, -1);
            return name + integer(t.n, 1, name === 'bits' ? 1023 : name === 'int' ? 257 : 256, path);
        }
        return builtin.get(String(t.kind)) ?? fail(path + ': unsupported field type ' + String(t.kind));
    }
    function fields(d: Node): string {
        const names = new Set<string>();
        if (list(d.tlb_implicit_constants ?? [], String(d.name)).length)
            fail(d.name + ': tlb_implicit_constants is not part of Tolk ABI 1.0');
        return list(d.fields, String(d.name) + '.fields')
            .map((f) => {
                const name = identifier(f.name, String(d.name));
                if (names.has(name)) fail(d.name + ': duplicate field ' + name);
                names.add(name);
                if (name === 'kind') fail(d.name + '.kind: physical field conflicts with runtime discriminator');
                return name + ':' + fieldType(f.ty_idx, d.name + '.' + name);
            })
            .join(' ');
    }
    function line(ctor: string, bits: string, body: string, result: unknown): string {
        let tag = '#_';
        if (bits.length % 4) tag = '$' + bits;
        else if (bits.length)
            tag =
                '#' +
                BigInt('0b' + bits)
                    .toString(16)
                    .padStart(bits.length / 4, '0');
        return ctor + tag + ' ' + (body ? body + ' ' : '') + '= ' + (renamed.get(result) ?? result) + ';';
    }
    function unionLines(target: Node, name: string): string[] {
        const variants = list(target.variants, String(name));
        const tags = variants.map((v) => prefix(v, String(name)));
        if (variants.length < 2) fail(name + ': expected union variants');
        checkTags(tags, String(name));
        const stems = variants.map((v) => {
            const d = byIndex.get(v.variant_ty_idx as number);
            if (d?.kind !== 'struct') return undefined;
            const full = String(d.name);
            const short = full.startsWith(name + '_') ? full.slice(name.length + 1) : full;
            const stem = /^[A-Za-z][A-Za-z0-9_]*$/.test(short) ? short : full;
            return stem[0].toLowerCase() + stem.slice(1);
        });
        const constructors = new Set<string>();
        return variants.map((v, i) => {
            const variant = byIndex.get(v.variant_ty_idx as number);
            if (!variant && type(v.variant_ty_idx).kind === 'nullLiteral')
                fail(name + ': nullLiteral union variants are unsupported');
            const base = stems[i] ?? 'variant' + i;
            let ctor = base;
            for (let suffix = 1; constructors.has(ctor) || (ctor !== stems[i] && stems.includes(ctor)); suffix++)
                ctor = base + '_' + suffix;
            constructors.add(ctor);
            let resolved = variant;
            const aliases = new Set<Node>();
            while (resolved?.kind === 'alias') {
                if (aliases.has(resolved)) fail(name + ': cyclic variant alias');
                aliases.add(resolved);
                resolved = byIndex.get(resolved.target_ty_idx as number);
            }
            if (resolved?.kind !== 'struct')
                return line(ctor, tags[i], 'value:' + fieldType(v.variant_ty_idx, name), name);
            const own = prefix(resolved.prefix, String(resolved.name));
            if (own && own !== tags[i]) fail(name + ': variant prefix mismatch');
            return line(ctor, tags[i], fields(resolved), name);
        });
    }
    const lines = declarations.flatMap((d) => {
        if (d.kind === 'enum') {
            const encoding = type(d.encoded_as_ty_idx);
            if (encoding.kind !== 'uintN' && encoding.kind !== 'intN') fail(d.name + ': invalid enum encoding');
            const width = integer(encoding.n, 1, encoding.kind === 'uintN' ? 256 : 257, String(d.name));
            if (width > 63) fail(d.name + ': enum tag width exceeds TL-B limit of 63 bits');
            const members = list(d.members, String(d.name));
            if (!members.length) fail(d.name + ': empty enum');
            if (new Set(members.map((m) => m.name)).size !== members.length) fail(d.name + ': duplicate enum member');
            const tags = members.map((m) => {
                if (typeof m.value === 'string' ? !/^-?\d+$/.test(m.value) : !Number.isSafeInteger(m.value))
                    fail(d.name + ': invalid enum value');
                const n = BigInt(String(m.value));
                if ((encoding.kind === 'uintN' ? BigInt.asUintN(width, n) : BigInt.asIntN(width, n)) !== n)
                    fail(d.name + ': enum value exceeds width');
                return BigInt.asUintN(width, n).toString(2).padStart(width, '0');
            });
            checkTags(tags, String(d.name));
            return members.map((m, i) => line('enum_' + identifier(m.name, String(d.name)), tags[i], '', d.name));
        }
        if (d.kind === 'struct') return line('_', prefix(d.prefix, String(d.name)), fields(d), d.name);
        const target = type(d.target_ty_idx);
        if (
            target.kind === 'addressOpt' ||
            (target.kind === 'nullable' && type(target.inner_ty_idx).kind === 'address')
        )
            return optionalLines(String(d.name), 'MsgAddressInt', true);
        if (target.kind !== 'union')
            return line('_', '', 'value:' + fieldType(d.target_ty_idx, String(d.name)), d.name);
        return unionLines(target, String(d.name));
    });
    for (const [index, suggestedName] of roots ?? []) {
        if (byIndex.has(index as number)) continue;
        const name = allocateName(suggestedName);
        lines.push(line('_', '', 'value:' + fieldType(index, name), name));
    }
    return standaloneTLB([...helperLines, ...lines].join('\n'));
}
