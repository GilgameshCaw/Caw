"""Offline independent oracle for synthetic CAW EIP-712 vectors.
Uses only Python stdlib. No installed packages, keys or network.
Based on Keccak-f[1600] and published CawActions ABI; not deployed Solidity.
"""
import json
import sys
from pathlib import Path

MASK = (1 << 64) - 1
RC = (
    0x1, 0x8082, 0x800000000000808A, 0x8000000080008000, 0x808B,
    0x80000001, 0x8000000080008081, 0x8000000000008009, 0x8A, 0x88,
    0x80008009, 0x8000000A, 0x8000808B, 0x800000000000008B,
    0x8000000000008089, 0x8000000000008003, 0x8000000000008002,
    0x8000000000000080, 0x800A, 0x800000008000000A, 0x8000000080008081,
    0x8000000000008080, 0x80000001, 0x8000000080008008,
)
ROT = (
    (0, 36, 3, 41, 18), (1, 44, 10, 45, 2), (62, 6, 43, 15, 61),
    (28, 55, 25, 21, 56), (27, 20, 39, 8, 14),
)

def rol(lane, offset):
    return ((lane << offset) | (lane >> (64-offset))) & MASK

def transform(state):
    for rc in RC:
        c = [state[x] ^ state[x+5] ^ state[x+10] ^ state[x+15] ^ state[x+20] for x in range(5)]
        b = [0] * 25
        for x in range(5):
            theta = c[(x-1)%5] ^ rol(c[(x+1)%5], 1)
            for y in range(5):
                b[y+5*((2*x+3*y)%5)] = rol(state[x+5*y] ^ theta, ROT[x][y])
        for x in range(5):
            for y in range(5):
                j = 5*y
                state[x+j] = b[x+j] ^ ((~b[(x+1)%5+j]) & b[(x+2)%5+j])
        state[0] ^= rc

def keccak(data):
    rate = 136
    padded = bytearray(data)
    pad_len = rate - len(padded) % rate
    padded.extend(b'\x01' + b'\x00' * (pad_len-1))
    padded[-1] ^= 0x80
    s = [0]*25
    for i in range(0, len(padded), rate):
        for j in range(17):
            s[j] ^= int.from_bytes(padded[i+8*j:i+8*j+8], 'little')
        transform(s)
    return b''.join(x.to_bytes(8, 'little') for x in s[:4])

def word(n):
    return int(n).to_bytes(32, 'big')

ACTION = b'ActionData(uint8 actionType,uint32 senderId,uint32 receiverId,uint32 receiverCawonce,uint32 networkId,uint32 cawonce,uint32[] recipients,uint64[] amounts,bytes text)'
DOMAIN = b'EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'
FIELDS = ('actionType','senderId','receiverId','receiverCawonce','networkId','cawonce')

def projector(case):
    c, a = case['context'], case['action']
    dh = keccak(keccak(DOMAIN) + keccak(b'Caw Protocol') + keccak(b'1') +
                word(c['chainId']) + word(int(c['contract'],16)))
    sh = keccak(keccak(ACTION) + b''.join(word(a[x]) for x in FIELDS) +
                keccak(b''.join(map(word, a['recipients']))) +
                keccak(b''.join(map(word, a['amounts']))) + keccak(bytes.fromhex(a['textHex'])))
    return {'domainHash':dh.hex(), 'actionHash':sh.hex(), 'digest':keccak(b'\x19\x01' + dh + sh).hex()}

def known_answers():
    cases = {b'':'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470',
             b'abc':'4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45'}
    for data, want in cases.items():
        if keccak(data).hex() != want:
            raise RuntimeError('Keccak known-answer test failed')

def main():
    known_answers()
    path = Path(sys.argv[1]) if len(sys.argv)>1 else Path(__file__).resolve().parents[1]/'fixtures'/'caw-wire-vectors.json'
    data = json.loads(path.read_text(encoding='utf-8'))
    output = {v['name']:projector(v) for v in data}
    if len(output) != len(data):
        raise RuntimeError('duplicate fixture name')
    for case in data:
        if 'expected' in case and case['expected'] != output[case['name']]:
            raise RuntimeError(f"oracle mismatch: {case['name']}")
    print(json.dumps(output, indent=2))

if __name__ == '__main__':
    main()
