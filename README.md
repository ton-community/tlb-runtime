# TL-B Runtime

TL‑B Runtime is a library for parsing and (de)serializing data according to [TL‑B schemas](https://docs.ton.org/v3/documentation/data-formats/tlb/tl-b-language), enabling programmatic work with binary structures and [Cell & Bag of Cells (BoC)](https://docs.ton.org/v3/documentation/data-formats/tlb/cell-boc)

## Quick Start

```bash
npm install @ton-community/tlb-runtime
```

## Usage

For new code, use `runtimeBy(schema)` and `decodeCell(schema, cell)` or `runtime.decodeCell(cell)`. The deprecated schema factory `parseTLB` uses the previous schema compiler to preserve its built-in types and normalized field names. A runtime created this way keeps that compiler when switching between TL-B schemas. The previous names `parseTLB`, `parseCell` and `runtime.parseCell` remain available with deprecation annotations. Use `TypedCell` for decoded records and `DecodedCell` for field values in place of the deprecated `ParsedCell` type.

Pair the deprecated free `encodeCell(schema, data)` with `parseCell(schema, cell)` for alpha.4 records. Pair `runtime.encodeCell(data)` with `runtime.decodeCell(cell)` or the free `decodeCell(schema, cell)` for current schemas. A declared `VarInteger 5` uses a five-bit length prefix in the legacy format and a three-bit prefix in the current format. Choose the compiler that wrote the cell when reading stored data.

For a factory that returns a `Result`, use `TLBRuntime.compile(schema, config)` with the current compiler. `TLBRuntime.from(tlbText, config)` retains the alpha.4 compiler, including normalized field names such as `const0` and the original length prefix for declared `VarInteger` fields.

Root inference tries earlier declarations after an incomplete tag, or when a tagless candidate lacks a reference or fails its constraints or result arguments. If a tagged constructor consumes its tag and then fails to read its payload or leaves data at its exact boundary, the decoder reports the error even inside an explicitly selected root. A successfully decoded tagged field identifies only that field. If its enclosing tagless constructor reads further fields and leaves trailing data, exact decoding can still select a fully consuming sibling or another root. Pass `{ rootType }` to `runtime.decodeCell` to read a different declaration explicitly, including an earlier tagless root.

Pass a single-root BoC as an `ArrayBuffer` or a byte view such as `Uint8Array`, `DataView` or Node.js `Buffer` directly to `decodeCell`. For views, only the selected byte range is read. To require the decoder to consume every bit and reference in the root, use `runtime.decodeCell(bytes, { exact: true })`. You can also supply `rootType` to check a specific declaration. By default, decoding allows trailing root data. Exact mode tries alternative constructors for a named inline field at the end of the root bits, including through a bound type parameter, an active conditional field or the last element of a repetition. Direct trailing reference fields and reference groups reserve their own slots. The suffix scan does not expand repetitions, named wrappers or type parameters into reference slots. A conditional reference reserves a slot when its already decoded flag is set. During root inference, an integer read that runs out of bits raises a read error even in exact mode; pass `rootType` to select an earlier, shorter declaration. Exact decoding allows up to 4096 retries per call across root selection and constructor choices that must satisfy the exact boundary. Ordinary constructor selection inside referenced cells and dictionary values does not spend this budget. Set `maxExactRetries: 0` to allow the first attempt at each exact choice with no retries. Exhaustion raises `DecodeLimitError`. Exact consumption does not guarantee a unique value: two tagless elements with overlapping widths can split the same bits differently. Earlier ambiguous fields use declaration order; give their constructors distinct tags when later fields depend on that choice.

With `autoText` enabled (the default), `bits` fields with a whole number of bytes decode as strings when their bytes form valid UTF-8 text. Tabs and line breaks are allowed. Invalid UTF-8 and other control characters keep the value as a `BitString`, preserving the original bytes for encoding.

An inline `SnakeString` must end its cell because it consumes the remaining bits and the continuation reference. Use `^SnakeString` for repeated values or when more fields follow. The decoder validates UTF-8 across the whole chain and reports malformed input as `TLBDataError`. Set `maxSnakeDepth` to limit the number of cells per string.

`runtime.toTLB()` returns the same string as `runtime.schema`, including the original comments and whitespace.

### Simple

```typescript
import { runtimeBy } from '@ton-community/tlb-runtime';

interface Data {
    kind: 'Foo';
    x: number;
}

// language=tlb
const runtime = runtimeBy<Data>('_ x:# = Foo;');

const pack = runtime.serialize({
    kind: 'Foo',
    x: 73,
});
if (pack.success) {
    console.log({ pack: pack.value.endCell().toBoc().toString('base64') });
} else {
    console.error(pack.error.message);
}
// { pack: 'te6cckEBAQEABgAACAAAAEmTxmY2' }

const unpack = runtime.deserialize('te6cckEBAQEABgAACAAAACoFpvBE');
if (unpack.success) {
    console.log({ unpack: unpack.value });
} else {
    console.error(unpack.error.message);
}
// { unpack: { kind: 'Foo', x: 42 } }
```

### Import a Tolk ABI cell layout

The optional converter accepts compiler ABI 1.0 and produces TL-B declarations for supported cell layouts

```typescript
import { runtimeBy } from '@ton-community/tlb-runtime';
import { abiToTLB } from '@ton-community/tlb-runtime/tolk-abi';

const schema = abiToTLB(abi);
const runtime = runtimeBy(schema);
const storage = runtime.decodeCell(cell, { rootType: 'Storage', exact: true });
```

For contract ABIs the converter exports storage (including deployment storage), message bodies, events and their dependencies. For an unnamed root, the generated declaration wraps its layout in a `value` field. A compiler ABI with empty storage and no messages or events raises `TLBSchemaError`. Getter-only types stay in the ABI. Standalone declaration lists that omit all storage and message/event metadata export every concrete declaration. The converter emits the standard TL-B definitions needed by the layout and throws `TLBSchemaError` when a layout cannot be represented. Unsupported inputs include custom serializers, enum tags wider than 63 bits, unions with a `nullLiteral` variant and structs with a physical field named `kind`

For an unnamed root, use `Storage`, `DeploymentStorage`, `IncomingMessageN`, `ExternalMessageN`, `OutgoingMessageN` or `EventN`. The suffix `N` is the one-based position in the corresponding ABI array. Inserting a message earlier in the array shifts the numbers of later unnamed roots. Named message bodies keep their declared type names. A shared type uses the name of its first root, and a name already in use gets a trailing `X` until it is unique.

Use the names in the generated TL-B for `rootType`. An underscore in a type name becomes `X` (for example, `Storage_v2` becomes `StorageXv2`), with additional trailing `X` characters if the name is already taken. This keeps standalone roots distinct from union constructors in decoded records.

An inline union such as `uint8 | uint16` with tags `0` and `1` generates `TolkUnionOfuint8Oruint16`. Its second variant decodes with `kind: "TolkUnionOfuint8Oruint16_variant1"`. When every variant is a struct with its own opcode, the type names alone identify the union, for example `TolkUnionOfIncreaseCounterOrResetCounter`. Other non-ordinal tag patterns appear in readable names as bit strings. If a variant name contains `Or` or `WithTags` (for example, `Order`), a short digest before `Of` distinguishes names that could otherwise coincide. Compound or long unions use a short digest of their layout. These names are also used in TypeScript and JSON Schema exports.

The converter targets compiler-generated ABIs. For hand-written recursive declarations it does not check whether every type has a finite value.

Tolk strings preserve their UTF-8 content. Re-encoding a string can use different snake cell boundaries and change the root hash.

Keep the original compiler ABI for getters, events and contract metadata. Applications that need dynamic serialization directly against the ABI can use the [official Tolk ABI client](https://github.com/ton-blockchain/tolk-abi-to-typescript)

To verify the standalone declarations for the fixture contracts, set `TLBC_BIN` to the tlbc binary from TON v2026.11 and run `npm run test:tlbc`

### Export types for an editor or application

```typescript
import '@ton-community/tlb-runtime/type-export.js';
import { runtimeBy } from '@ton-community/tlb-runtime';
const runtime = runtimeBy('_ x:# = Foo;');
```

#### JSON Schema

Decimal strings for bigint values may have leading zeros. Dictionary keys in the exported schema use canonical decimal spelling, such as `"1"` and `"0"`.

```typescript
const editorSchema = runtime.toJSONSchema({ rootType: 'Foo', title: 'Schema for Foo' });
console.log(JSON.stringify(editorSchema, null, 2));
```

```json
{
    "$schema": "http://json-schema.org/draft-07/schema#",
    "title": "Schema for Foo",
    "$ref": "#/definitions/Foo",
    "definitions": {
        "Foo": {
            "type": "object",
            "properties": {
                "kind": {
                    "const": "Foo"
                },
                "x": {
                    "type": "integer",
                    "minimum": 0,
                    "maximum": 4294967295,
                    "description": "#"
                }
            },
            "required": ["kind", "x"],
            "additionalProperties": false,
            "description": "Foo — _"
        }
    }
}
```

#### Type declarations

```typescript
const declarations = runtime.toTypeScript({ rootType: 'Foo' });
console.log(declarations);
```

```typescript
/** Foo */
export type Foo = {
    /** _ x:# = Foo; */
    kind: 'Foo';
    /** # */
    x: number;
};
```

The optional `type-export.js` entry installs the export methods. Import it in the build script or application module that generates types. Applications using the main entry alone bundle only the codec and its existing dependencies.

Give `editorSchema` to a Draft-07 validator or JSON editor. Save `declarations` as a TypeScript file and import its types in the application. Both exports follow the selected root and specialize parameterized fields such as `Either Boc Data`. Use `args: [8]` for a numeric root parameter. With no root option, the JSON schema selects the last declared type and keeps the other exported definitions available.

TypeScript describes decoded values, including native `Cell`, `Dictionary`, and `BitString` objects. The JSON schema describes editor values. A cell is a Base64 BoC string in JSON and needs conversion to a live `Cell` for encoding. A dictionary uses an object with decimal keys and entry values, which the encoder accepts. Convert decoded dictionary entries explicitly with `Object.fromEntries(dictionary)` before serializing. Use decimal strings to preserve large integers.

JSON Schema validates the object structure and static bounds. The runtime checks constraints that depend on field values during encoding or decoding. Unbound field types appear as `unknown` in TypeScript and accept any JSON value. Export throws `TLBSchemaError` if expansion exceeds 512 definitions, 32 nested instantiations, or 4096 characters in an expanded TL-B type name.

## TEP-74 Fungible tokens (Jettons)

```typescript
import { runtimeBy } from '@ton-community/tlb-runtime';

// language=tlb
const schema = `nothing$0 {X:Type} = Maybe X;
just$1 {X:Type} value:X = Maybe X;
var_uint$_ {n:#} len:(#< n) value:(uint (len * 8)) = VarUInteger n;
addr_none$00 = MsgAddressExt;
addr_extern$01 len:(## 9) external_address:(bits len) = MsgAddressExt;
anycast_info$_ depth:(#<= 30) { depth >= 1 } rewrite_pfx:(bits depth) = Anycast;
addr_std$10 anycast:(Maybe Anycast) workchain_id:int8 address:bits256  = MsgAddressInt;
addr_var$11 anycast:(Maybe Anycast) addr_len:(## 9) workchain_id:int32 address:(bits addr_len) = MsgAddressInt;
_ _:MsgAddressInt = MsgAddress;
_ _:MsgAddressExt = MsgAddress;
burn#595f07bc
 query_id:uint64
 amount:(VarUInteger 16)
 response_destination:MsgAddress
 custom_payload:(Maybe ^Cell)
 = InternalMsgBody;`;

const runtime = runtimeBy(schema);
const pack = runtime.serialize({
    kind: 'InternalMsgBody',
    query_id: 0,
    amount: 1n,
    response_destination: 'Ef8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAU',
    custom_payload: { kind: 'Maybe_nothing' },
});
if (pack.success) {
    console.log(pack.value.endCell().toBoc().toString('base64'));
} else {
    console.error(pack.error.message);
}
// te6cckEBAQEAMQAAXllfB7wAAAAAAAAAABAZ/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA8gPSJw==

const unpack = runtime.deserialize(
    'te6cckEBAQEAMQAAXllfB7wAAAAAAAAAABKp/gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA4/EP1Q==',
);
if (unpack.success) {
    console.log(unpack.value);
} else {
    console.error(unpack.error.message);
}
// { kind: 'InternalMsgBody', query_id: 0n, amount: 42n, response_destination: Ef8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAU, custom_payload: { kind: 'Maybe_nothing' } }
```

## Development

```bash
yarn install
yarn build
yarn test
yarn lint
yarn lint:fix
```

## Release

Merge the version change into `master`, then tag the merged commit with `v` followed by the version from `package.json`.

```bash
git fetch origin master
git tag v1.0.0-alpha.5 <merged-commit-sha>
git push origin refs/tags/v1.0.0-alpha.5
```

The [publish workflow](.github/workflows/deploy.yml) checks the tag against the package version, builds the package, publishes it to npm with the `latest` dist-tag, and creates a GitHub Release. It uses npm trusted publishing from the `deploy` environment.

## Parser source

The runtime uses the npm release of [@ton-community/tlb-parser](https://www.npmjs.com/package/@ton-community/tlb-parser). The dependency name `tlb-parser-v2` distinguishes the 0.2.x parser from the 0.1.x parser required by `tlb-codegen` for the deprecated API.

Unnamed reference groups such as `^[ a:uint8 ]` expose their fields on the
parent object. Each decoded key must be unique within a constructor, including
automatically assigned keys such as `anon1`. The schema compiler reports both
field paths when flattening groups would overwrite a value.
