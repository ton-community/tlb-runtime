export const standard = {
    Bool: `bool_false$0 = Bool;
bool_true$1 = Bool;`,
    Maybe: `nothing$0 {X:Type} = Maybe X;
just$1 {X:Type} value:X = Maybe X;`,
    Bit: `bit$_ (## 1) = Bit;`,
    Hashmap: `hm_edge#_ {n:#} {X:Type} {l:#} {m:#} label:(HmLabel ~l n)\x20
          {n = (~m) + l} node:(HashmapNode m X) = Hashmap n X;`,
    HashmapNode: `hmn_leaf#_ {X:Type} value:X = HashmapNode 0 X;
hmn_fork#_ {n:#} {X:Type} left:^(Hashmap n X)\x20
           right:^(Hashmap n X) = HashmapNode (n + 1) X;`,
    HmLabel: `hml_short$0 {m:#} {n:#} len:(Unary ~n) {n <= m} s:(n * Bit) = HmLabel ~n m;
hml_long$10 {m:#} n:(#<= m) s:(n * Bit) = HmLabel ~n m;
hml_same$11 {m:#} v:Bit n:(#<= m) = HmLabel ~n m;`,
    Unary: `unary_zero$0 = Unary ~0;
unary_succ$1 {n:#} x:(Unary ~n) = Unary ~(n + 1);`,
    HashmapE: `hme_empty$0 {n:#} {X:Type} = HashmapE n X;
hme_root$1 {n:#} {X:Type} root:^(Hashmap n X) = HashmapE n X;`,
    MsgAddressExt: `addr_none$00 = MsgAddressExt;
addr_extern$01 len:(## 9) external_address:(bits len)\x20
             = MsgAddressExt;`,
    Anycast: `anycast_info$_ depth:(#<= 30) { depth >= 1 }
   rewrite_pfx:(bits depth) = Anycast;`,
    MsgAddressInt: `addr_std$10 anycast:(Maybe Anycast)\x20
   workchain_id:int8 address:bits256  = MsgAddressInt;
addr_var$11 anycast:(Maybe Anycast) addr_len:(## 9)\x20
   workchain_id:int32 address:(bits addr_len) = MsgAddressInt;`,
    MsgAddress: `_ _:MsgAddressInt = MsgAddress;
_ _:MsgAddressExt = MsgAddress;`,
    VarUInteger: `var_uint$_ {n:#} len:(#< n) value:(uint (len * 8))
         = VarUInteger n;`,
    Grams: `nanograms$_ amount:(VarUInteger 16) = Grams;`,
    Coins: `_ grams:Grams = Coins;`,
    SnakeString: `string#_ tail:Any = SnakeString;`,
};

type StandardName = keyof typeof standard;

const dependencies: Partial<Record<StandardName, StandardName[]>> = {
    MsgAddress: ['MsgAddressInt', 'MsgAddressExt'],
    MsgAddressInt: ['Maybe', 'Anycast'],
    Coins: ['Grams'],
    Grams: ['VarUInteger'],
    HashmapE: ['Hashmap', 'HashmapNode', 'HmLabel', 'Unary', 'Bit'],
};

const header = '// TON standard declarations\n';
const typeToken = /\b[A-Za-z]\w*\b(?![:#$])/g;
const nativeTypes: StandardName[] = [
    'Bool',
    'Coins',
    'MsgAddress',
    'MsgAddressInt',
    'SnakeString',
    'HashmapE',
    'VarUInteger',
];

export function standaloneTLB(body: string): string {
    const names = new Set(Array.from(body.matchAll(/= (\w+);/g), (m) => m[1]));
    const used = new Set(body.match(typeToken));
    const aliases = new Map<string, string>();
    const required: StandardName[] = [];
    function include(name: StandardName) {
        if (aliases.has(name)) return;
        let alias: string = name;
        while (names.has(alias)) alias += 'Std';
        aliases.set(name, alias);
        names.add(alias);
        for (const dep of dependencies[name] ?? []) include(dep);
        required.push(name);
    }
    for (const name of nativeTypes) {
        if (used.has(name) && !names.has(name)) include(name);
    }
    if (!required.length) return body;
    const declarations = required.map((name) =>
        standard[name].replace(/\b\w+\b/g, (word) => aliases.get(word) ?? word),
    );
    return header + declarations.join('\n') + '\n\n' + body;
}

// Keep native Address, Dictionary, bigint and string values when reopening our own export.
// A modified library is compiled as ordinary user-supplied TL-B.
export function nativeTLBBody(schema: string): string {
    if (!schema.startsWith('// TON standard declarations')) return schema;
    const normalized = schema.replace(/\r\n/g, '\n');
    if (!normalized.startsWith(header)) return schema;
    const separator = normalized.indexOf('\n\n');
    if (separator < 0) return schema;
    const body = normalized.slice(separator + 2);
    // A caller can edit the exported body to use a library helper as a field type.
    // Such a reference must still resolve to its declaration during compilation.
    const used = new Set(body.match(typeToken));
    const library = normalized.slice(header.length, separator);
    for (const match of library.matchAll(/= ([A-Z]\w*)[^;{}]*;/g)) {
        if (used.has(match[1]) && !nativeTypes.some((name) => name === match[1])) return schema;
    }
    return standaloneTLB(body) === normalized ? body : schema;
}
