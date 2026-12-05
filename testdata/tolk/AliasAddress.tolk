contract AliasAddress { storage: Store }
struct (0x11) A { x: uint8 }
struct (0x22) B { y: uint8 }
type Wrapped = A
type Again = Wrapped
type Choice = Again | B
struct Store { choice: Choice; owner: address? }
get fun example(): cell {
    val a: Again = { x: 7 };
    return Store { choice: a, owner: null }.toCell();
}
fun onInternalMessage() {}
