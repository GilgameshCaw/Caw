//! Real SP1 zkVM execution parity & negative boundary tests.
//!
//! Runs the compiled `sig-recovery-program` guest ELF inside SP1's executor
//! (`ProverClient::from_env().execute(SIG_RECOVERY_ELF, stdin).run()`) to verify
//! both happy paths and negative/boundary rejections end-to-end.

use alloy_sol_types::SolType;
use k256::ecdsa::{signature::hazmat::PrehashSigner, RecoveryId, Signature, SigningKey};
use sig_recovery_lib::{
    action_batch_struct_hash, action_data_struct_hash, eip712_digest, CircuitInputs,
    PublicValuesStruct, TinyKeccak, UnpackedAction,
};
use sp1_sdk::{
    blocking::{Prover, ProverClient},
    include_elf, Elf, SP1Stdin,
};
use tiny_keccak::{Hasher, Keccak};

const SIG_RECOVERY_ELF: Elf = include_elf!("sig-recovery-program");

const DOMAIN_SEPARATOR: [u8; 32] = [0xAB; 32];

const DEV_SK_BYTES: [u8; 32] = [
    0xac, 0x09, 0x74, 0xbe, 0xc3, 0x9a, 0x17, 0xe3, 0x6b, 0xa4, 0xa6, 0xb4, 0xd2, 0x38, 0xff,
    0x94, 0x4b, 0xac, 0xb4, 0x78, 0xcb, 0xed, 0x5e, 0xfc, 0xae, 0x78, 0x4d, 0x7b, 0xf4, 0xf2,
    0xff, 0x80,
];

/// secp256k1 curve order N.
const SECP256K1_N: [u8; 32] = [
    0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF,
    0xFE, 0xBA, 0xAE, 0xDC, 0xE6, 0xAF, 0x48, 0xA0, 0x3B, 0xBF, 0xD2, 0x5E, 0x8C, 0xD0, 0x36,
    0x41, 0x41,
];

fn keccak256(data: &[u8]) -> [u8; 32] {
    let mut h = Keccak::v256();
    h.update(data);
    let mut out = [0u8; 32];
    h.finalize(&mut out);
    out
}

fn dev_sk() -> SigningKey {
    SigningKey::from_slice(&DEV_SK_BYTES).unwrap()
}

fn signer_address(sk: &SigningKey) -> [u8; 20] {
    let vk = sk.verifying_key();
    let pubkey = vk.to_encoded_point(false);
    let h = keccak256(&pubkey.as_bytes()[1..]);
    let mut addr = [0u8; 20];
    addr.copy_from_slice(&h[12..]);
    addr
}

fn pack_action_minimal(sender_id: u32, cawonce: u32) -> Vec<u8> {
    let mut buf = Vec::with_capacity(25);
    buf.push(0); // actionType
    buf.extend_from_slice(&sender_id.to_be_bytes());
    buf.extend_from_slice(&0u32.to_be_bytes()); // receiverId
    buf.extend_from_slice(&0u32.to_be_bytes()); // receiverCawonce
    buf.extend_from_slice(&1u32.to_be_bytes()); // networkId
    buf.extend_from_slice(&cawonce.to_be_bytes());
    buf.push(0); // rc
    buf.push(0); // ac
    buf.extend_from_slice(&[0, 0]); // textLen
    buf
}

fn pack_actions(slices: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(slices.len() as u16).to_be_bytes());
    for s in slices {
        out.extend_from_slice(s);
    }
    out
}

fn pack_sig_group(group_size: u16, v: u8, r: &[u8; 32], s: &[u8; 32]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(67);
    buf.extend_from_slice(&group_size.to_be_bytes());
    buf.push(v);
    buf.extend_from_slice(r);
    buf.extend_from_slice(s);
    buf
}

fn pack_sigs(groups: &[Vec<u8>]) -> Vec<u8> {
    let mut out = Vec::new();
    out.extend_from_slice(&(groups.len() as u16).to_be_bytes());
    for g in groups {
        out.extend_from_slice(g);
    }
    out
}

fn sign_single(sk: &SigningKey, sender_id: u32, cawonce: u32) -> (Vec<u8>, u8, [u8; 32], [u8; 32]) {
    let slice = pack_action_minimal(sender_id, cawonce);
    let action = UnpackedAction {
        action_type: 0,
        sender_id,
        receiver_id: 0,
        receiver_cawonce: 0,
        network_id: 1,
        cawonce,
        recipients: vec![],
        amounts: vec![],
        text: &[],
        slice_start: 2,
        slice_end: 2 + slice.len(),
    };
    let struct_hash = action_data_struct_hash(&TinyKeccak, &action);
    let digest = eip712_digest(&TinyKeccak, &DOMAIN_SEPARATOR, &struct_hash);
    let (sig, rec_id): (Signature, RecoveryId) = sk.sign_prehash(&digest).expect("sign failed");
    let r: [u8; 32] = sig.r().to_bytes().into();
    let s: [u8; 32] = sig.s().to_bytes().into();
    let v = rec_id.to_byte() + 27;
    (slice, v, r, s)
}

fn sign_batch(
    sk: &SigningKey,
    sender_id: u32,
    cawonces: &[u32],
) -> (Vec<Vec<u8>>, u8, [u8; 32], [u8; 32]) {
    let slices: Vec<Vec<u8>> = cawonces
        .iter()
        .map(|&c| pack_action_minimal(sender_id, c))
        .collect();
    let mut per_action_hashes = Vec::with_capacity(slices.len() * 32);
    for s in &slices {
        per_action_hashes.extend_from_slice(&keccak256(s));
    }
    let actions_hash = keccak256(&per_action_hashes);
    let struct_hash = action_batch_struct_hash(
        &TinyKeccak,
        sender_id,
        cawonces[0],
        slices.len() as u32,
        &actions_hash,
    );
    let digest = eip712_digest(&TinyKeccak, &DOMAIN_SEPARATOR, &struct_hash);
    let (sig, rec_id): (Signature, RecoveryId) = sk.sign_prehash(&digest).expect("sign failed");
    let r: [u8; 32] = sig.r().to_bytes().into();
    let s: [u8; 32] = sig.s().to_bytes().into();
    let v = rec_id.to_byte() + 27;
    (slices, v, r, s)
}

/// Big-endian subtraction `N - s` to produce the malleable high-s counterpart.
fn negate_s_mod_n(s: &[u8; 32]) -> [u8; 32] {
    let mut out = [0u8; 32];
    let mut borrow: i16 = 0;
    for i in (0..32).rev() {
        let diff = (SECP256K1_N[i] as i16) - (s[i] as i16) - borrow;
        if diff < 0 {
            out[i] = (diff + 256) as u8;
            borrow = 1;
        } else {
            out[i] = diff as u8;
            borrow = 0;
        }
    }
    assert_eq!(borrow, 0, "s must be < N");
    out
}

fn run_zkvm(
    packed_actions: Vec<u8>,
    packed_sigs: Vec<u8>,
) -> Result<(PublicValuesStruct, u64), String> {
    let client = ProverClient::from_env();
    let mut stdin = SP1Stdin::new();
    stdin.write(&CircuitInputs {
        packed_actions,
        packed_sigs,
        domain_separator: DOMAIN_SEPARATOR,
    });
    match client.execute(SIG_RECOVERY_ELF, stdin).run() {
        Ok((output, report)) => {
            let pv = PublicValuesStruct::abi_decode(output.as_slice())
                .map_err(|e| format!("abi_decode failed: {e}"))?;
            Ok((pv, report.total_instruction_count()))
        }
        Err(e) => Err(format!("{e:?}")),
    }
}

// 1. Happy 1-action (valid v=27 or 28) -> Ok and all 4 public values match host
#[test]
fn test_zkvm_happy_single_action() {
    let sk = dev_sk();
    let addr = signer_address(&sk);
    let (slice, v, r, s) = sign_single(&sk, 42, 7);
    assert!(v == 27 || v == 28);
    let packed_actions = pack_actions(&[slice]);
    let packed_sigs = pack_sigs(&[pack_sig_group(1, v, &r, &s)]);

    let (pv, cycles) = run_zkvm(packed_actions.clone(), packed_sigs.clone())
        .expect("single action should succeed");
    println!("test_zkvm_happy_single_action cycles={cycles}");

    assert_eq!(pv.packedActionsHash.0, keccak256(&packed_actions));
    assert_eq!(pv.packedSigsHash.0, keccak256(&packed_sigs));
    assert_eq!(pv.signersHash.0, keccak256(&addr));
    assert_eq!(pv.domainSeparator.0, DOMAIN_SEPARATOR);
}

// 2. Happy 2-action contiguous batch (cawonce 5, 6) -> Ok and signersHash matches
#[test]
fn test_zkvm_happy_two_action_batch() {
    let sk = dev_sk();
    let addr = signer_address(&sk);
    let (slices, v, r, s) = sign_batch(&sk, 42, &[5, 6]);
    let packed_actions = pack_actions(&slices);
    let packed_sigs = pack_sigs(&[pack_sig_group(2, v, &r, &s)]);

    let (pv, cycles) = run_zkvm(packed_actions.clone(), packed_sigs.clone())
        .expect("2-action batch should succeed");
    println!("test_zkvm_happy_two_action_batch cycles={cycles}");

    let mut expected_signers = Vec::with_capacity(40);
    expected_signers.extend_from_slice(&addr);
    expected_signers.extend_from_slice(&addr);
    assert_eq!(pv.signersHash.0, keccak256(&expected_signers));
}

// 3. Happy 2-action batch ending at u32::MAX (u32::MAX - 1, u32::MAX) -> Ok
#[test]
fn test_zkvm_happy_cawonce_ending_at_u32_max() {
    let sk = dev_sk();
    let (slices, v, r, s) = sign_batch(&sk, 42, &[u32::MAX - 1, u32::MAX]);
    let packed_actions = pack_actions(&slices);
    let packed_sigs = pack_sigs(&[pack_sig_group(2, v, &r, &s)]);

    let (_pv, cycles) =
        run_zkvm(packed_actions, packed_sigs).expect("u32::MAX-1..=u32::MAX should succeed");
    println!("test_zkvm_happy_cawonce_ending_at_u32_max cycles={cycles}");
}

// 4. Reject cawonce wraparound (u32::MAX, 0 with valid batch sig) -> Err
#[test]
fn test_zkvm_reject_cawonce_wraparound() {
    let sk = dev_sk();
    let (slices, v, r, s) = sign_batch(&sk, 42, &[u32::MAX, 0]);
    let packed_actions = pack_actions(&slices);
    let packed_sigs = pack_sigs(&[pack_sig_group(2, v, &r, &s)]);

    let res = run_zkvm(packed_actions, packed_sigs);
    assert!(res.is_err(), "cawonce wraparound must be rejected");
}

// 5. Reject action_count = 0 -> Err
#[test]
fn test_zkvm_reject_action_count_zero() {
    let packed_actions = 0u16.to_be_bytes().to_vec();
    let packed_sigs = 0u16.to_be_bytes().to_vec();
    let res = run_zkvm(packed_actions, packed_sigs);
    assert!(res.is_err(), "action_count=0 must be rejected");
}

// 6. Happy action_count = 256 (1 batch group of 256 actions) -> Ok
#[test]
fn test_zkvm_happy_action_count_256() {
    let sk = dev_sk();
    let addr = signer_address(&sk);
    let cawonces: Vec<u32> = (1..=256).collect();
    let (slices, v, r, s) = sign_batch(&sk, 42, &cawonces);
    let packed_actions = pack_actions(&slices);
    let packed_sigs = pack_sigs(&[pack_sig_group(256, v, &r, &s)]);

    let (pv, cycles) =
        run_zkvm(packed_actions, packed_sigs).expect("256-action batch should succeed");
    println!("test_zkvm_happy_action_count_256 cycles={cycles}");

    let mut expected_signers = Vec::with_capacity(256 * 20);
    for _ in 0..256 {
        expected_signers.extend_from_slice(&addr);
    }
    assert_eq!(pv.signersHash.0, keccak256(&expected_signers));
}

// 7. Reject action_count = 257 -> Err
#[test]
fn test_zkvm_reject_action_count_257() {
    let sk = dev_sk();
    let cawonces: Vec<u32> = (1..=257).collect();
    let (slices, v, r, s) = sign_batch(&sk, 42, &cawonces);
    let packed_actions = pack_actions(&slices);
    let packed_sigs = pack_sigs(&[pack_sig_group(257, v, &r, &s)]);

    let res = run_zkvm(packed_actions, packed_sigs);
    assert!(res.is_err(), "action_count=257 must be rejected");
}

// 8. Reject packed_sigs truncated (2 + 66 bytes) -> Err
#[test]
fn test_zkvm_reject_packed_sigs_truncated() {
    let sk = dev_sk();
    let (slice, v, r, s) = sign_single(&sk, 42, 7);
    let packed_actions = pack_actions(&[slice]);
    let mut packed_sigs = pack_sigs(&[pack_sig_group(1, v, &r, &s)]);
    packed_sigs.pop(); // 2 + 66 bytes

    let res = run_zkvm(packed_actions, packed_sigs);
    assert!(res.is_err(), "truncated packed_sigs must be rejected");
}

// 9. Reject packed_sigs trailing 1 byte (2 + 67 + 1 bytes) -> Err
#[test]
fn test_zkvm_reject_packed_sigs_trailing_byte() {
    let sk = dev_sk();
    let (slice, v, r, s) = sign_single(&sk, 42, 7);
    let packed_actions = pack_actions(&[slice]);
    let mut packed_sigs = pack_sigs(&[pack_sig_group(1, v, &r, &s)]);
    packed_sigs.push(0xAA); // 2 + 67 + 1 bytes

    let res = run_zkvm(packed_actions, packed_sigs);
    assert!(res.is_err(), "packed_sigs with trailing byte must be rejected");
}

// 10. Reject packed_actions trailing 1 byte -> Err
#[test]
fn test_zkvm_reject_packed_actions_trailing_byte() {
    let sk = dev_sk();
    let (slice, v, r, s) = sign_single(&sk, 42, 7);
    let mut packed_actions = pack_actions(&[slice]);
    packed_actions.push(0xBB);
    let packed_sigs = pack_sigs(&[pack_sig_group(1, v, &r, &s)]);

    let res = run_zkvm(packed_actions, packed_sigs);
    assert!(res.is_err(), "packed_actions with trailing byte must be rejected");
}

// 11. Reject v = 29 and v = 30 -> both Err
#[test]
fn test_zkvm_reject_non_canonical_v_29_and_30() {
    let sk = dev_sk();
    let (slice, _v, r, s) = sign_single(&sk, 42, 7);
    let packed_actions = pack_actions(&[slice]);

    for bad_v in [29u8, 30u8] {
        let packed_sigs = pack_sigs(&[pack_sig_group(1, bad_v, &r, &s)]);
        let res = run_zkvm(packed_actions.clone(), packed_sigs);
        assert!(res.is_err(), "v={bad_v} must be rejected");
    }
}

// 12. Reject high-s malleable signature (s' = N - s, v' = (rec_id ^ 1) + 27) -> Err
#[test]
fn test_zkvm_reject_high_s_signature() {
    let sk = dev_sk();
    let (slice, v, r, s) = sign_single(&sk, 42, 7);
    let high_s = negate_s_mod_n(&s);
    let rec_id = v - 27;
    let flipped_v = (rec_id ^ 1) + 27;

    let packed_actions = pack_actions(&[slice]);
    let packed_sigs = pack_sigs(&[pack_sig_group(1, flipped_v, &r, &high_s)]);

    let res = run_zkvm(packed_actions, packed_sigs);
    assert!(res.is_err(), "high-s signature must be rejected");
}
