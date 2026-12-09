//! Label names. One shared instance (no parameters): a label name, compared case- and space-insensitively, belongs
//! to the whoiam persona that claimed it first, for good. The claim points to that persona's label collection and
//! carries the label's avatar (a chunk address). Only the owner can change it (repoint, new avatar, mark removed);
//! a claim on a taken name by anyone else is ignored. Each claim is signed by an app key the owner delegated for
//! the collection's app path and carries a proof-of-work, like a directory entry.
//!
//! shortcut: "first" means first seen by each node. Two claims on one name made at the same moment on different
//! nodes can leave nodes disagreeing until one owner gives up; timestamps cannot settle it (they can be backdated).
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use whoiam_delegation::{check as check_cert, Cert};

pub const POW_BITS: u32 = 18;
/// Names are never freed, so the registry refuses new ones when full instead of pruning.
pub const MAX_NAMES: usize = 5000;
const MAX_NAME: usize = 80;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Claim {
    pub name: String,       // as displayed
    pub collection: String, // the label collection's instance id (base58)
    pub params: String,     // its parameters, hex: owner persona (32 bytes) || salt (16) || app path
    #[serde(default)]
    pub avatar: String, // chunk address of the avatar image, empty if none
    #[serde(default)]
    pub removed: bool, // the label was deleted; the name stays its owner's
    pub ts: u64,
    pub nonce: u64,
    pub sig: String, // hex, by the owner's app key over `ftn1|<name>|<collection>|<params>|<avatar>|<ts>|<removed 0/1>`
    pub cert: Cert,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Names {
    pub names: BTreeMap<String, Claim>, // normalized name -> claim
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Summary {
    pub names: BTreeMap<String, u64>,
}

type R<T> = Result<T, String>;

/// The form names are compared in: trimmed, inner spaces collapsed, lowercase. Must match `labelKey` in ui/src/lib.ts.
pub fn norm(name: &str) -> String {
    name.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

pub fn owner(c: &Claim) -> &str {
    c.params.get(..64).unwrap_or("")
}

fn is_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn zero_bits(h: &[u8]) -> u32 {
    let mut n = 0;
    for b in h {
        n += b.leading_zeros();
        if *b != 0 {
            break;
        }
    }
    n
}

fn check_claim(key: &str, c: &Claim) -> R<()> {
    let n = c.name.chars().count();
    if n == 0 || n > MAX_NAME || c.name.chars().any(char::is_control) || c.name.trim() != c.name || norm(&c.name) != key {
        return Err("bad name".into());
    }
    if !is_id(&c.collection) || (!c.avatar.is_empty() && !is_id(&c.avatar)) {
        return Err("bad address".into());
    }
    let raw = hex::decode(&c.params).map_err(|e| e.to_string())?;
    let app = std::str::from_utf8(raw.get(48..).ok_or("params too short")?).map_err(|e| e.to_string())?;
    let app_key = check_cert(owner(c), app, &c.cert)?;
    let msg = format!("ftn1|{}|{}|{}|{}|{}|{}", c.name, c.collection, c.params, c.avatar, c.ts, u8::from(c.removed));
    let sig = Signature::from_slice(&hex::decode(&c.sig).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    VerifyingKey::verify(&app_key, msg.as_bytes(), &sig).map_err(|_| "bad signature".to_string())?;
    if zero_bits(&Sha256::digest(format!("{msg}|{}", c.nonce).as_bytes())) < POW_BITS {
        return Err("insufficient proof of work".into());
    }
    Ok(())
}

pub fn validate(s: &Names) -> R<()> {
    if s.names.len() > MAX_NAMES {
        return Err("too many names".into());
    }
    s.names.iter().try_for_each(|(k, c)| check_claim(k, c))
}

/// Merge claims. A taken name only takes a newer claim from its owner; anything else is ignored, not an error,
/// so merging another node's full state never fails.
pub fn apply(s: &mut Names, names: BTreeMap<String, Claim>) -> R<()> {
    for (key, c) in names {
        match s.names.get(&key) {
            Some(old) if owner(old) != owner(&c) || old.ts >= c.ts => continue,
            None if s.names.len() >= MAX_NAMES => continue,
            _ => {}
        }
        check_claim(&key, &c)?;
        s.names.insert(key, c);
    }
    Ok(())
}

pub fn summarize(s: &Names) -> Summary {
    Summary { names: s.names.iter().map(|(k, c)| (k.clone(), c.ts)).collect() }
}

pub fn delta(s: &Names, sum: &Summary) -> BTreeMap<String, Claim> {
    s.names.iter().filter(|(k, c)| sum.names.get(*k).is_none_or(|&t| t < c.ts)).map(|(k, c)| (k.clone(), c.clone())).collect()
}

// ---- Freenet glue ----

fn de<T: for<'a> Deserialize<'a> + Default>(b: &[u8]) -> Result<T, ContractError> {
    if b.is_empty() {
        return Ok(T::default()); // e.g. subscribe with no summary: nothing known yet
    }
    serde_json::from_slice(b).map_err(|e| ContractError::Deser(e.to_string()))
}

fn ser<T: Serialize>(v: &T) -> Result<Vec<u8>, ContractError> {
    serde_json::to_vec(v).map_err(|e| ContractError::Deser(e.to_string()))
}

struct Contract;

#[contract]
impl ContractInterface for Contract {
    fn validate_state(_p: Parameters<'static>, state: State<'static>, _r: RelatedContracts<'static>) -> Result<ValidateResult, ContractError> {
        let s: Names = de(state.as_ref())?;
        Ok(if validate(&s).is_ok() { ValidateResult::Valid } else { ValidateResult::Invalid })
    }

    fn update_state(_p: Parameters<'static>, state: State<'static>, data: Vec<UpdateData<'static>>) -> Result<UpdateModification<'static>, ContractError> {
        let mut s: Names = de(state.as_ref())?;
        for u in data {
            let names: BTreeMap<String, Claim> = match u {
                UpdateData::State(st) => de::<Names>(st.as_ref())?.names,
                UpdateData::Delta(d) => de(d.as_ref())?,
                UpdateData::StateAndDelta { delta, .. } => de(delta.as_ref())?,
                _ => return Err(ContractError::InvalidUpdate),
            };
            apply(&mut s, names).map_err(|_| ContractError::InvalidUpdate)?;
        }
        Ok(UpdateModification::valid(State::from(ser(&s)?)))
    }

    fn summarize_state(_p: Parameters<'static>, state: State<'static>) -> Result<StateSummary<'static>, ContractError> {
        Ok(StateSummary::from(ser(&summarize(&de(state.as_ref())?))?))
    }

    fn get_state_delta(_p: Parameters<'static>, state: State<'static>, summary: StateSummary<'static>) -> Result<StateDelta<'static>, ContractError> {
        Ok(StateDelta::from(ser(&delta(&de(state.as_ref())?, &de(summary.as_ref())?))?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn sk(n: u8) -> SigningKey {
        SigningKey::from_bytes(&[n; 32])
    }
    fn pk(k: &SigningKey) -> String {
        hex::encode(k.verifying_key().to_bytes())
    }

    /// A valid claim by `owner`, mining a real nonce (about 2^18 hashes).
    fn claim(owner: &SigningKey, name: &str, avatar: &str, ts: u64, removed: bool) -> Claim {
        let app = "/v1/contract/web/Tunes1/";
        let params = format!("{}{}{}", pk(owner), "cd".repeat(16), hex::encode(app));
        let app_key = sk(100);
        let (base, challenge) = (format!("http://127.0.0.1:7509{app}"), format!("wd1.{}.n1", pk(&app_key)));
        let csig = owner.sign(&whoiam_delegation::connect_message(owner.verifying_key().as_bytes(), &base, &challenge, 1));
        let cert = Cert { base, challenge, ts: 1, sig: hex::encode(csig.to_bytes()) };
        let msg = format!("ftn1|{name}|Col1|{params}|{avatar}|{ts}|{}", u8::from(removed));
        let sig = hex::encode(app_key.sign(msg.as_bytes()).to_bytes());
        let nonce = (0u64..).find(|n| zero_bits(&Sha256::digest(format!("{msg}|{n}").as_bytes())) >= POW_BITS).unwrap();
        Claim { name: name.into(), collection: "Col1".into(), params, avatar: avatar.into(), removed, ts, nonce, sig, cert }
    }

    fn one(c: Claim) -> BTreeMap<String, Claim> {
        [(norm(&c.name), c)].into()
    }

    #[test]
    fn first_claim_owns_the_name() {
        let (a, b) = (sk(2), sk(3));
        let mut s = Names::default();
        apply(&mut s, one(claim(&a, "Blue  Records", "", 10, false))).unwrap();
        assert!(s.names.contains_key("blue records"));
        // someone else, even with an older (backdated) or newer claim, any spelling: ignored
        apply(&mut s, one(claim(&b, "BLUE RECORDS", "", 1, false))).unwrap();
        apply(&mut s, one(claim(&b, "blue records", "", 99, false))).unwrap();
        assert_eq!(owner(&s.names["blue records"]), pk(&a));
        // the owner sets an avatar, then deletes the label: the name stays theirs
        apply(&mut s, one(claim(&a, "Blue Records", "Avatar1", 20, false))).unwrap();
        assert_eq!(s.names["blue records"].avatar, "Avatar1");
        apply(&mut s, one(claim(&a, "Blue Records", "Avatar1", 30, true))).unwrap();
        apply(&mut s, one(claim(&b, "Blue Records", "", 40, false))).unwrap();
        let c = &s.names["blue records"];
        assert!(c.removed && owner(c) == pk(&a));
        // an older claim by the owner does not come back
        apply(&mut s, one(claim(&a, "Blue Records", "", 25, false))).unwrap();
        assert!(s.names["blue records"].removed);
        validate(&s).unwrap();
        // summary and delta
        assert_eq!(delta(&s, &Summary::default()).len(), 1);
        assert!(delta(&s, &summarize(&s)).is_empty());
    }

    #[test]
    fn forged_claims_are_refused() {
        let a = sk(2);
        let mut s = Names::default();
        let mut forged = claim(&a, "Label", "", 10, false);
        forged.avatar = "Other".into(); // not what was signed
        assert!(apply(&mut s, one(forged)).is_err());
        // filed under a key that is not its name
        assert!(apply(&mut s, [("other".to_string(), claim(&a, "Label", "", 10, false))].into()).is_err());
        // claimed for another persona than the one that delegated the key
        let mut stolen = claim(&a, "Label", "", 10, false);
        stolen.params = stolen.params.replacen(&pk(&a), &pk(&sk(4)), 1);
        assert!(apply(&mut s, one(stolen)).is_err());
        let mut lazy = claim(&a, "Label", "", 10, false);
        lazy.nonce += 1; // almost surely below the difficulty (fails with probability 2^-18)
        assert!(apply(&mut s, one(lazy)).is_err());
        assert!(s.names.is_empty());
    }
}
