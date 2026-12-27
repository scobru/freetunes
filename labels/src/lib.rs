//! Label names. One shared instance; parameters = admin ed25519 pubkey (32 bytes) || collection contract code hash (32 bytes).
//! A label name, compared case- and space-insensitively, belongs to the whoiam persona that claimed it first while active.
//! When the owner marks a label removed (`removed: true`), the name is released and can be reclaimed with a newer timestamp.
//! Each claim binds `collection` to `blake3(collection_code_hash || params)`, verifies a local-origin whoiam delegation cert,
//! carries a proof-of-work, and enforces timestamp bounds and `MAX_PER_OWNER`.
//! The admin or authorized moderators can pin names to owners, reserve names (`""`), or ban squatter personas.
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use whoiam_delegation::{check as check_cert, Cert};

pub const POW_BITS: u32 = 18;
pub const MAX_NAMES: usize = 5000;
pub const MAX_PER_OWNER: usize = 10;
pub const MAX_PINS: usize = 5000;
pub const MAX_SKEW_MS: u64 = 10 * 60 * 1000;
/// Deterministic clock-free ceiling: 2100-01-01T00:00:00Z in Unix milliseconds.
pub const MAX_TS: u64 = 4_102_444_800_000;
const MAX_NAME: usize = 80;

pub const DEFAULT_MODS: &[&str] = &[
    "3ac3e7f1f7535888597dbd8b25e362fa153eb10bfedd1e2df1b50299d7f2bf98", // Ivvor
];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Claim {
    pub name: String,       // as displayed
    pub collection: String, // the label collection's instance id (base58)
    pub params: String,     // its parameters, hex: owner persona (32 bytes) || salt (16) || app path
    #[serde(default)]
    pub avatar: String, // chunk address of the avatar image, empty if none
    #[serde(default)]
    pub removed: bool, // the label was deleted; the name is released for reclaim with a newer ts
    pub ts: u64,
    pub nonce: u64,
    pub sig: String, // hex, by the owner's app key over `ftn1|<name>|<collection>|<params>|<avatar>|<ts>|<removed 0/1>`
    pub cert: Cert,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Pins {
    pub ts: u64,
    #[serde(default)]
    pub map: BTreeMap<String, String>, // norm(name) -> lowercase 64-char hex owner, or "" to reserve/block
    #[serde(default)]
    pub banned: Vec<String>, // banned owner persona pubkeys (lowercase 64-char hex)
    pub sig: String,
    #[serde(default)]
    pub cert: Option<Cert>,
    #[serde(default)]
    pub signer: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Names {
    #[serde(default)]
    pub names: BTreeMap<String, Claim>, // normalized name -> claim
    #[serde(default)]
    pub pins: Pins,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Delta {
    #[serde(default)]
    pub names: BTreeMap<String, Claim>,
    #[serde(default)]
    pub pins: Option<Pins>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Summary {
    #[serde(default)]
    pub names: BTreeMap<String, u64>,
    #[serde(default)]
    pub pins_ts: u64,
}

type R<T> = Result<T, String>;

/// The form names are compared in: trimmed, inner spaces collapsed, lowercase. Must match `labelKey` in ui/src/lib.ts.
pub fn norm(name: &str) -> String {
    name.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

pub fn owner(c: &Claim) -> &str {
    c.params.get(..64).unwrap_or("")
}

pub fn pins_msg(p: &Pins) -> String {
    let mut out = format!("ftnp1\n{}\n{}\n", p.ts, p.map.len());
    for (k, v) in &p.map {
        out.push_str(k);
        out.push('\t');
        out.push_str(v);
        out.push('\n');
    }
    out.push_str(&p.banned.join(","));
    out
}

pub fn derive_instance_id(code_hash: &[u8; 32], params_raw: &[u8]) -> String {
    let mut h = blake3::Hasher::new();
    h.update(code_hash);
    h.update(params_raw);
    ContractInstanceId::new(*h.finalize().as_bytes()).encode()
}

fn is_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn is_hex_pubkey(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn key(hexstr: &str) -> R<VerifyingKey> {
    let b: [u8; 32] = hex::decode(hexstr)
        .map_err(|e| e.to_string())?
        .try_into()
        .map_err(|_| "pubkey must be 32 bytes")?;
    VerifyingKey::from_bytes(&b).map_err(|e| e.to_string())
}

fn verify(k: &VerifyingKey, msg: &[u8], sig_hex: &str) -> R<()> {
    let sig = Signature::from_slice(&hex::decode(sig_hex).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    k.verify(msg, &sig).map_err(|_| "bad signature".to_string())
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

fn is_authorized(admin: &str, signer: &str) -> bool {
    signer.eq_ignore_ascii_case(admin) || DEFAULT_MODS.iter().any(|m| m.eq_ignore_ascii_case(signer))
}

fn path_of(base: &str) -> Option<&str> {
    let rest = base.strip_prefix("http://").or_else(|| base.strip_prefix("https://"))?;
    Some(&rest[rest.find('/')?..])
}

fn is_local_node_origin(base: &str) -> bool {
    let Some(rest) = base.strip_prefix("http://").or_else(|| base.strip_prefix("https://")) else {
        return false;
    };
    if rest.contains(['?', '#']) {
        return false;
    }
    let Some(slash) = rest.find('/') else {
        return false;
    };
    let authority = &rest[..slash];
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let host = if let Some(after) = authority.strip_prefix('[') {
        let Some(end) = after.find(']') else {
            return false;
        };
        let trailing = &after[end + 1..];
        if !trailing.is_empty()
            && !trailing
                .strip_prefix(':')
                .is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
        {
            return false;
        }
        &after[..end]
    } else if let Some((h, port)) = authority.rsplit_once(':') {
        if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
        h
    } else {
        authority
    };
    let host_lc = host.to_ascii_lowercase();
    if host_lc == "localhost"
        || (host_lc.ends_with(".localhost") && host_lc.len() > ".localhost".len() && !host_lc.contains(".."))
        || (host_lc.ends_with(".local") && host_lc.len() > ".local".len() && !host_lc.contains(".."))
    {
        return true;
    }
    if let Ok(v4) = host_lc.parse::<std::net::Ipv4Addr>() {
        let o = v4.octets();
        return v4.is_loopback()
            || v4.is_private()
            || v4.is_link_local()
            || (o[0] == 100 && (64..=127).contains(&o[1]));
    }
    if let Ok(v6) = host_lc.parse::<std::net::Ipv6Addr>() {
        let seg0 = v6.segments()[0];
        return v6.is_loopback() || (seg0 & 0xfe00) == 0xfc00 || (seg0 & 0xffc0) == 0xfe80;
    }
    false
}

fn is_banned(pins: &Pins, o: &str) -> bool {
    pins.banned.iter().any(|b| b.eq_ignore_ascii_case(o))
}

fn check_pins(admin: &str, p: &Pins) -> R<()> {
    if p.ts == 0 && p.map.is_empty() && p.banned.is_empty() && p.sig.is_empty() {
        return Ok(());
    }
    if p.ts == 0 || p.ts > MAX_TS || p.map.len() > MAX_PINS || p.banned.len() > MAX_PINS {
        return Err("bad pins".into());
    }
    for (k, v) in &p.map {
        if k.is_empty()
            || k.chars().count() > MAX_NAME
            || k.chars().any(char::is_control)
            || norm(k) != *k
        {
            return Err("bad pin name".into());
        }
        if !v.is_empty() && !is_hex_pubkey(v) {
            return Err("bad pin owner".into());
        }
    }
    if !p.banned.iter().all(|b| is_hex_pubkey(b)) {
        return Err("bad banned persona".into());
    }
    let msg = pins_msg(p);
    match &p.cert {
        None => verify(&key(admin)?, msg.as_bytes(), &p.sig),
        Some(cert) => {
            let signer = p.signer.as_deref().unwrap_or(admin).to_ascii_lowercase();
            if !is_authorized(admin, &signer) {
                return Err("signer is not admin or moderator".into());
            }
            if !is_local_node_origin(&cert.base) {
                return Err("certificate origin is not a local node".into());
            }
            let app = path_of(&cert.base).ok_or("invalid cert base URL")?;
            let app_key = check_cert(&signer, app, cert)?;
            verify(&app_key, msg.as_bytes(), &p.sig)
        }
    }
}

fn check_claim(collection_code_hash: &[u8; 32], key: &str, c: &Claim) -> R<()> {
    if c.ts == 0 || c.ts > MAX_TS {
        return Err("bad timestamp".into());
    }
    let n = c.name.chars().count();
    if n == 0
        || n > MAX_NAME
        || c.name.chars().any(char::is_control)
        || c.name.trim() != c.name
        || norm(&c.name) != key
    {
        return Err("bad name".into());
    }
    if !is_id(&c.collection) || (!c.avatar.is_empty() && !is_id(&c.avatar)) {
        return Err("bad address".into());
    }
    let raw = hex::decode(&c.params).map_err(|e| e.to_string())?;
    if raw.len() < 48 || c.params != hex::encode(&raw) {
        return Err("bad params".into());
    }
    if c.collection != derive_instance_id(collection_code_hash, &raw) {
        return Err("collection id does not match params".into());
    }
    if !is_local_node_origin(&c.cert.base) {
        return Err("certificate origin is not a local node".into());
    }
    let app = std::str::from_utf8(&raw[48..]).map_err(|e| e.to_string())?;
    let app_key = check_cert(owner(c), app, &c.cert)?;
    let msg = format!(
        "ftn1|{}|{}|{}|{}|{}|{}",
        c.name,
        c.collection,
        c.params,
        c.avatar,
        c.ts,
        u8::from(c.removed)
    );
    let sig = Signature::from_slice(&hex::decode(&c.sig).map_err(|e| e.to_string())?)
        .map_err(|e| e.to_string())?;
    VerifyingKey::verify(&app_key, msg.as_bytes(), &sig).map_err(|_| "bad signature".to_string())?;
    if zero_bits(&Sha256::digest(format!("{msg}|{}", c.nonce).as_bytes())) < POW_BITS {
        return Err("insufficient proof of work".into());
    }
    Ok(())
}

fn is_pinned_to(pins: &Pins, key: &str, o: &str) -> bool {
    pins.map.get(key).is_some_and(|p| p == o)
}

fn is_disallowed_by_pin(pins: &Pins, key: &str, o: &str) -> bool {
    pins.map.get(key).is_some_and(|p| p != o)
}

pub fn validate(admin: &str, collection_code_hash: &[u8; 32], s: &Names) -> R<()> {
    check_pins(admin, &s.pins)?;
    if s.names.len() > MAX_NAMES {
        return Err("too many names".into());
    }
    let mut per_owner: BTreeMap<&str, usize> = BTreeMap::new();
    for (k, c) in &s.names {
        let o = owner(c);
        if is_banned(&s.pins, o) || is_disallowed_by_pin(&s.pins, k, o) {
            return Err("claim violates pins or banlist".into());
        }
        check_claim(collection_code_hash, k, c)?;
        if !is_pinned_to(&s.pins, k, o) {
            let count = per_owner.entry(o).or_default();
            *count += 1;
            if *count > MAX_PER_OWNER {
                return Err("too many labels for owner".into());
            }
        }
    }
    Ok(())
}

/// Merge claims and pins using `now` (Unix ms) to reject/prune future-dated entries. Passing `now == 0` disables clock checks.
pub fn apply_at(
    admin: &str,
    collection_code_hash: &[u8; 32],
    s: &mut Names,
    d: Delta,
    now: u64,
) -> R<()> {
    if let Some(p) = d.pins {
        if p.ts > s.pins.ts {
            check_pins(admin, &p)?;
            s.pins = p;
        }
    }
    let max_ts = (now > 0).then(|| now.saturating_add(MAX_SKEW_MS));
    if let Some(limit) = max_ts {
        s.names.retain(|_, c| c.ts <= limit);
    }
    let pins = s.pins.clone();
    s.names
        .retain(|k, c| !is_banned(&pins, owner(c)) && !is_disallowed_by_pin(&pins, k, owner(c)));

    for (key, c) in d.names {
        let new_owner = owner(&c).to_string();
        if is_banned(&s.pins, &new_owner) || is_disallowed_by_pin(&s.pins, &key, &new_owner) {
            continue;
        }
        let replacing_owner = match s.names.get(&key) {
            Some(old) if c.ts <= old.ts => continue,
            Some(old) if !old.removed && owner(old) != new_owner => continue,
            Some(old) => owner(old) != new_owner,
            None => true,
        };
        if max_ts.is_some_and(|limit| c.ts > limit) {
            return Err("timestamp too far in the future".into());
        }
        check_claim(collection_code_hash, &key, &c)?;
        if replacing_owner {
            if !is_pinned_to(&s.pins, &key, &new_owner) {
                let mut count = s
                    .names
                    .iter()
                    .filter(|(k, x)| owner(x) == new_owner && !is_pinned_to(&s.pins, k, &new_owner))
                    .count();
                if count >= MAX_PER_OWNER {
                    if let Some((_, oldest_removed_key)) = s
                        .names
                        .iter()
                        .filter(|(k, x)| {
                            x.removed
                                && owner(x) == new_owner
                                && !is_pinned_to(&s.pins, k, &new_owner)
                        })
                        .map(|(k, x)| (x.ts, k.clone()))
                        .min()
                    {
                        s.names.remove(&oldest_removed_key);
                        count -= 1;
                    }
                    if count >= MAX_PER_OWNER {
                        continue;
                    }
                }
            }
            if !s.names.contains_key(&key) && s.names.len() >= MAX_NAMES {
                if let Some((_, oldest_removed_key)) = s
                    .names
                    .iter()
                    .filter(|(_, x)| x.removed)
                    .map(|(k, x)| (x.ts, k.clone()))
                    .min()
                {
                    s.names.remove(&oldest_removed_key);
                } else {
                    continue;
                }
            }
        }
        s.names.insert(key, c);
    }
    Ok(())
}

pub fn summarize(s: &Names) -> Summary {
    Summary {
        names: s.names.iter().map(|(k, c)| (k.clone(), c.ts)).collect(),
        pins_ts: s.pins.ts,
    }
}

pub fn delta(s: &Names, sum: &Summary) -> Delta {
    Delta {
        names: s
            .names
            .iter()
            .filter(|(k, c)| sum.names.get(*k).is_none_or(|&t| t < c.ts))
            .map(|(k, c)| (k.clone(), c.clone()))
            .collect(),
        pins: (s.pins.ts > sum.pins_ts).then(|| s.pins.clone()),
    }
}

// ---- Freenet glue ----

fn parse_params(p: &Parameters) -> R<(String, [u8; 32])> {
    let raw = p.as_ref();
    if raw.len() != 64 {
        return Err("parameters must be 64 bytes: admin pubkey || collection code hash".into());
    }
    let code_hash: [u8; 32] = raw[32..64].try_into().map_err(|_| "bad code hash")?;
    Ok((hex::encode(&raw[..32]), code_hash))
}

fn now_ms() -> u64 {
    freenet_stdlib::time::now().timestamp_millis().max(0) as u64
}

fn de<T: for<'a> Deserialize<'a> + Default>(b: &[u8]) -> Result<T, ContractError> {
    if b.is_empty() {
        return Ok(T::default());
    }
    serde_json::from_slice(b).map_err(|e| ContractError::Deser(e.to_string()))
}

fn ser<T: Serialize>(v: &T) -> Result<Vec<u8>, ContractError> {
    serde_json::to_vec(v).map_err(|e| ContractError::Deser(e.to_string()))
}

struct Contract;

#[contract]
impl ContractInterface for Contract {
    fn validate_state(
        p: Parameters<'static>,
        state: State<'static>,
        _r: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        let Ok((admin, collection_code_hash)) = parse_params(&p) else {
            return Ok(ValidateResult::Invalid);
        };
        let s: Names = de(state.as_ref())?;
        Ok(if validate(&admin, &collection_code_hash, &s).is_ok() {
            ValidateResult::Valid
        } else {
            ValidateResult::Invalid
        })
    }

    fn update_state(
        p: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let (admin, collection_code_hash) =
            parse_params(&p).map_err(|_| ContractError::InvalidUpdate)?;
        let now = now_ms();
        let mut s: Names = de(state.as_ref())?;
        for u in data {
            let deltas: Vec<Delta> = match u {
                UpdateData::State(st) => {
                    if st.as_ref().is_empty() {
                        vec![]
                    } else {
                        let o: Names = de(st.as_ref())?;
                        vec![Delta { names: o.names, pins: Some(o.pins) }]
                    }
                }
                UpdateData::Delta(d) => {
                    if d.as_ref().is_empty() {
                        vec![]
                    } else {
                        vec![de(d.as_ref())?]
                    }
                }
                UpdateData::StateAndDelta { state, delta } => {
                    let mut v = Vec::new();
                    if !state.as_ref().is_empty() {
                        let o: Names = de(state.as_ref())?;
                        v.push(Delta { names: o.names, pins: Some(o.pins) });
                    }
                    if !delta.as_ref().is_empty() {
                        v.push(de(delta.as_ref())?);
                    }
                    v
                }
                _ => return Err(ContractError::InvalidUpdate),
            };
            for d in deltas {
                apply_at(&admin, &collection_code_hash, &mut s, d, now)
                    .map_err(|_| ContractError::InvalidUpdate)?;
            }
        }
        Ok(UpdateModification::valid(State::from(ser(&s)?)))
    }

    fn summarize_state(
        _p: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        Ok(StateSummary::from(ser(&summarize(&de(state.as_ref())?))?))
    }

    fn get_state_delta(
        _p: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        Ok(StateDelta::from(ser(&delta(&de(state.as_ref())?, &de(summary.as_ref())?))?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    const COLLECTION_CODE_HASH: [u8; 32] = [0xcd; 32];
    const NOW: u64 = 1_700_000_000_000;

    fn sk(n: u8) -> SigningKey {
        SigningKey::from_bytes(&[n; 32])
    }
    fn pk(k: &SigningKey) -> String {
        hex::encode(k.verifying_key().to_bytes())
    }

    fn raw_params(owner: &SigningKey, salt: u8) -> Vec<u8> {
        let app = "/v1/contract/web/Tunes1/";
        let mut raw = owner.verifying_key().to_bytes().to_vec();
        raw.extend_from_slice(&[salt; 16]);
        raw.extend_from_slice(app.as_bytes());
        raw
    }

    fn build_claim(
        owner: &SigningKey,
        salt: u8,
        name: &str,
        avatar: &str,
        ts: u64,
        removed: bool,
        base_override: Option<&str>,
    ) -> Claim {
        let app = "/v1/contract/web/Tunes1/";
        let raw = raw_params(owner, salt);
        let params = hex::encode(&raw);
        let collection = derive_instance_id(&COLLECTION_CODE_HASH, &raw);
        let app_key = sk(100);
        let base = base_override
            .map(str::to_string)
            .unwrap_or_else(|| format!("http://127.0.0.1:7509{app}"));
        let challenge = format!("wd1.{}.n1", pk(&app_key));
        let csig = owner.sign(&whoiam_delegation::connect_message(
            owner.verifying_key().as_bytes(),
            &base,
            &challenge,
            1,
        ));
        let cert = Cert { base, challenge, ts: 1, sig: hex::encode(csig.to_bytes()) };
        let msg = format!("ftn1|{name}|{collection}|{params}|{avatar}|{ts}|{}", u8::from(removed));
        let sig = hex::encode(app_key.sign(msg.as_bytes()).to_bytes());
        let nonce = (0u64..)
            .find(|n| zero_bits(&Sha256::digest(format!("{msg}|{n}").as_bytes())) >= POW_BITS)
            .unwrap();
        Claim {
            name: name.into(),
            collection,
            params,
            avatar: avatar.into(),
            removed,
            ts,
            nonce,
            sig,
            cert,
        }
    }

    fn claim(owner: &SigningKey, name: &str, avatar: &str, ts: u64, removed: bool) -> Claim {
        build_claim(owner, 0xcd, name, avatar, ts, removed, None)
    }

    fn fake_claim(owner: &SigningKey, salt: u8, name: &str, ts: u64, removed: bool) -> Claim {
        let raw = raw_params(owner, salt);
        Claim {
            name: name.into(),
            collection: derive_instance_id(&COLLECTION_CODE_HASH, &raw),
            params: hex::encode(&raw),
            avatar: String::new(),
            removed,
            ts,
            nonce: 0,
            sig: String::new(),
            cert: Cert {
                base: String::new(),
                challenge: String::new(),
                ts: 0,
                sig: String::new(),
            },
        }
    }

    fn one(c: Claim) -> Delta {
        Delta { names: [(norm(&c.name), c)].into(), pins: None }
    }

    fn sign_pins(admin: &SigningKey, ts: u64, map: BTreeMap<String, String>, banned: Vec<String>) -> Pins {
        let mut p = Pins { ts, map, banned, sig: String::new(), cert: None, signer: None };
        let msg = pins_msg(&p);
        p.sig = hex::encode(admin.sign(msg.as_bytes()).to_bytes());
        p
    }

    #[test]
    fn first_claim_owns_active_name_and_removed_releases_it() {
        let admin_sk = sk(1);
        let admin = pk(&admin_sk);
        let (a, b) = (sk(2), sk(3));
        let mut s = Names::default();
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&a, "Blue  Records", "", 10, false)), NOW).unwrap();
        assert!(s.names.contains_key("blue records"));

        // while active, someone else (older or newer) is ignored
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&b, "BLUE RECORDS", "", 1, false)), NOW).unwrap();
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&b, "blue records", "", 99, false)), NOW).unwrap();
        assert_eq!(owner(&s.names["blue records"]), pk(&a));

        // owner updates avatar, then marks removed
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&a, "Blue Records", "Avatar1", 20, false)), NOW).unwrap();
        assert_eq!(s.names["blue records"].avatar, "Avatar1");
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&a, "Blue Records", "Avatar1", 30, true)), NOW).unwrap();
        assert!(s.names["blue records"].removed);

        // older replay by previous owner is ignored
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&a, "Blue Records", "", 25, false)), NOW).unwrap();
        assert!(s.names["blue records"].removed);

        // once removed, another persona CAN reclaim the name with a newer timestamp
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&b, "Blue Records", "", 40, false)), NOW).unwrap();
        assert_eq!(owner(&s.names["blue records"]), pk(&b));
        assert!(!s.names["blue records"].removed);

        // older replay by former owner is still ignored
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&a, "Blue Records", "", 35, false)), NOW).unwrap();
        assert_eq!(owner(&s.names["blue records"]), pk(&b));

        validate(&admin, &COLLECTION_CODE_HASH, &s).unwrap();
        assert_eq!(delta(&s, &Summary::default()).names.len(), 1);
        assert!(delta(&s, &summarize(&s)).names.is_empty());
    }

    #[test]
    fn forged_claims_bad_collection_and_foreign_origin_are_refused() {
        let admin_sk = sk(1);
        let admin = pk(&admin_sk);
        let a = sk(2);
        let mut s = Names::default();

        let mut forged = claim(&a, "Label", "", 10, false);
        forged.avatar = "Other".into();
        assert!(apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(forged), NOW).is_err());

        // filed under a mismatched key
        assert!(apply_at(
            &admin,
            &COLLECTION_CODE_HASH,
            &mut s,
            Delta { names: [("other".to_string(), claim(&a, "Label", "", 10, false))].into(), pins: None },
            NOW,
        )
        .is_err());

        // stolen persona
        let mut stolen = claim(&a, "Label", "", 10, false);
        stolen.params = stolen.params.replacen(&pk(&a), &pk(&sk(4)), 1);
        assert!(apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(stolen), NOW).is_err());

        // arbitrary collection ID not derived from code hash || params
        let mut bad_col = claim(&a, "Label", "", 10, false);
        bad_col.collection = ContractInstanceId::new([0x55; 32]).encode();
        assert!(apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(bad_col), NOW).is_err());

        // foreign origin cert rejected
        let bad_origin = build_claim(
            &a,
            0xcd,
            "Label",
            "",
            10,
            false,
            Some("https://attacker.example/v1/contract/web/Tunes1/"),
        );
        assert!(apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(bad_origin), NOW).is_err());

        // insufficient PoW
        let mut lazy = claim(&a, "Label", "", 10, false);
        lazy.nonce += 1;
        assert!(apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(lazy), NOW).is_err());

        // ts = u64::MAX and future ts rejected
        let max_ts = claim(&a, "Label", "", u64::MAX, false);
        assert!(apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(max_ts), NOW).is_err());
        let future = claim(&a, "Future", "", NOW + MAX_SKEW_MS + 1, false);
        assert!(apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(future.clone()), NOW).is_err());

        assert!(s.names.is_empty());

        // tainted first-PUT future claim heals on apply_at
        s.names.insert("future".into(), future);
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, Delta::default(), NOW).unwrap();
        assert!(s.names.is_empty());
    }

    #[test]
    fn pins_reclaim_reserve_ban_and_cap_per_owner() {
        let admin_sk = sk(1);
        let admin = pk(&admin_sk);
        let (squatter, rightful) = (sk(2), sk(3));
        let mut s = Names::default();

        // unauthorized pins update is rejected
        let bad_pins = sign_pins(&squatter, 1, [("cool".into(), pk(&squatter))].into(), vec![]);
        assert!(apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, Delta { names: Default::default(), pins: Some(bad_pins) }, NOW).is_err());

        // squatter grabs "cool"
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&squatter, "Cool", "", 10, false)), NOW).unwrap();
        assert_eq!(owner(&s.names["cool"]), pk(&squatter));

        // admin pins "cool" to rightful, reserves "official" (""), and bans squatter
        let pins = sign_pins(
            &admin_sk,
            100,
            [("cool".into(), pk(&rightful)), ("official".into(), String::new())].into(),
            vec![pk(&squatter)],
        );
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, Delta { names: Default::default(), pins: Some(pins) }, NOW).unwrap();
        assert!(s.names.is_empty());

        // reserved name cannot be claimed; pinned name goes to rightful owner; banned squatter ignored
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&rightful, "Official", "", 20, false)), NOW).unwrap();
        assert!(!s.names.contains_key("official"));
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&rightful, "Cool", "", 20, false)), NOW).unwrap();
        assert_eq!(owner(&s.names["cool"]), pk(&rightful));
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&squatter, "Other", "", 20, false)), NOW).unwrap();
        assert!(!s.names.contains_key("other"));

        // per-owner cap blocks an 11th active unpinned claim, but removed tombstone frees a slot
        let spammer = sk(5);
        for i in 0..MAX_PER_OWNER {
            let nm = format!("lbl{i}");
            s.names.insert(nm.clone(), fake_claim(&spammer, i as u8, &nm, 10 + i as u64, false));
        }
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&spammer, "overflow", "", 50, false)), NOW).unwrap();
        assert!(!s.names.contains_key("overflow"));

        // mark one removed -> overflow claim now evicts the removed tombstone and succeeds
        s.names.get_mut("lbl0").unwrap().removed = true;
        apply_at(&admin, &COLLECTION_CODE_HASH, &mut s, one(claim(&spammer, "overflow", "", 60, false)), NOW).unwrap();
        assert!(s.names.contains_key("overflow"));
        assert!(!s.names.contains_key("lbl0"));
    }
}
