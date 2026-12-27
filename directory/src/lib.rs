//! Public release directory. One shared instance; parameters = admin ed25519 pubkey (32 bytes) || release contract code hash (32 bytes).
//! The release owner (a whoiam persona) lists a release by signing the entry with an app key it delegated for the
//! release's app path (see `whoiam-delegation`), attaching the delegation and a proof-of-work nonce.
//! Entries are cryptographically bound to `blake3(release_code_hash || params)`, timestamps are bounded, and
//! each owner is capped at `MAX_PER_OWNER` entries with fair round-robin pruning at `MAX_ENTRIES`.
//! The admin or authorized moderators can block release instances and owner personas with a signed blocklist.
//! State is JSON.
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use whoiam_delegation::{check as check_cert, Cert};

pub const POW_BITS: u32 = 18;
pub const MAX_ENTRIES: usize = 500;
pub const MAX_PER_OWNER: usize = 25;
pub const MAX_SKEW_MS: u64 = 10 * 60 * 1000;
/// Deterministic clock-free ceiling: 2100-01-01T00:00:00Z in Unix milliseconds.
pub const MAX_TS: u64 = 4_102_444_800_000;
const MAX_TITLE: usize = 120;
const MAX_ARTIST: usize = 80;

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Entry {
    pub params: String, // release parameters, hex: owner persona (32 bytes) || salt (16) || app path
    pub title: String,
    pub artist: String,
    /// Address of the cover chunk, empty if the release has none.
    #[serde(default)]
    pub cover: String,
    /// The owner took the release down. The entry stays as a tombstone so an older one cannot come back.
    #[serde(default)]
    pub removed: bool,
    pub ts: u64,
    pub nonce: u64,
    pub sig: String, // hex, by the owner's delegated app key over `ftl1|<instance>|<params>|<title>|<artist>|<cover>|<ts>|<removed 0/1>`
    pub cert: Cert,  // the owner's delegation to that key, for the app path in `params`
}

pub const DEFAULT_MODS: &[&str] = &[
    "3ac3e7f1f7535888597dbd8b25e362fa153eb10bfedd1e2df1b50299d7f2bf98", // Ivvor
];

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Blocklist {
    pub ts: u64,
    pub list: Vec<String>,
    /// Banned release owner persona public keys (lowercase 64-char hex).
    #[serde(default)]
    pub owners: Vec<String>,
    pub sig: String, // hex, by admin or moderator over `ftb2|<ts>|<list joined by ,>|<owners joined by ,>`
    #[serde(default)]
    pub cert: Option<Cert>, // Viso delegation from admin or moderator
    #[serde(default)]
    pub signer: Option<String>, // Persona hex of the moderator/admin who signed
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct RegState {
    pub entries: BTreeMap<String, Entry>, // release instance id (base58) -> entry
    pub blocked: Blocklist,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Summary {
    pub entries: BTreeMap<String, u64>,
    pub blocked_ts: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Delta {
    #[serde(default)]
    pub entries: BTreeMap<String, Entry>,
    #[serde(default)]
    pub blocked: Option<Blocklist>,
}

type R<T> = Result<T, String>;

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

fn is_id(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn is_hex_pubkey(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn owner_of(e: &Entry) -> &str {
    e.params.get(..64).unwrap_or("")
}

pub fn derive_instance_id(code_hash: &[u8; 32], params_raw: &[u8]) -> String {
    let mut h = blake3::Hasher::new();
    h.update(code_hash);
    h.update(params_raw);
    ContractInstanceId::new(*h.finalize().as_bytes()).encode()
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

fn check_entry(release_code_hash: &[u8; 32], instance: &str, e: &Entry) -> R<()> {
    if !is_id(instance) {
        return Err("bad instance id".into());
    }
    if e.ts == 0 || e.ts > MAX_TS {
        return Err("bad timestamp".into());
    }
    let t = e.title.chars().count();
    if t == 0 || t > MAX_TITLE || e.title.chars().any(char::is_control) {
        return Err("bad title".into());
    }
    if !e.cover.is_empty() && !is_id(&e.cover) {
        return Err("bad cover".into());
    }
    let a = e.artist.chars().count();
    if a == 0 || a > MAX_ARTIST || e.artist.chars().any(char::is_control) {
        return Err("bad artist".into());
    }
    let raw = hex::decode(&e.params).map_err(|e| e.to_string())?;
    if raw.len() < 48 || e.params != hex::encode(&raw) {
        return Err("bad params".into());
    }
    if instance != derive_instance_id(release_code_hash, &raw) {
        return Err("instance id does not match params".into());
    }
    if !is_local_node_origin(&e.cert.base) {
        return Err("certificate origin is not a local node".into());
    }
    let app = std::str::from_utf8(&raw[48..]).map_err(|e| e.to_string())?;
    let app_key = check_cert(&e.params[..64], app, &e.cert)?;
    let msg = format!(
        "ftl1|{instance}|{}|{}|{}|{}|{}|{}",
        e.params,
        e.title,
        e.artist,
        e.cover,
        e.ts,
        u8::from(e.removed)
    );
    verify(&app_key, msg.as_bytes(), &e.sig)?;
    let h = Sha256::digest(format!("{msg}|{}", e.nonce).as_bytes());
    if zero_bits(&h) < POW_BITS {
        return Err("insufficient proof of work".into());
    }
    Ok(())
}

fn is_authorized(admin: &str, signer: &str) -> bool {
    signer.eq_ignore_ascii_case(admin) || DEFAULT_MODS.iter().any(|m| m.eq_ignore_ascii_case(signer))
}

fn path_of(base: &str) -> Option<&str> {
    let rest = base.strip_prefix("http://").or_else(|| base.strip_prefix("https://"))?;
    Some(&rest[rest.find('/')?..])
}

fn is_owner_blocked(b: &Blocklist, owner: &str) -> bool {
    b.owners.iter().any(|o| o.eq_ignore_ascii_case(owner))
}

fn check_blocklist(admin: &str, b: &Blocklist) -> R<()> {
    if b.ts == 0 && b.list.is_empty() && b.owners.is_empty() && b.sig.is_empty() {
        return Ok(()); // initial empty state
    }
    if b.ts == 0
        || b.ts > MAX_TS
        || b.list.len() > 10_000
        || b.owners.len() > 10_000
        || !b.list.iter().all(|i| is_id(i))
        || !b.owners.iter().all(|o| is_hex_pubkey(o))
    {
        return Err("bad blocklist".into());
    }
    let msg = format!("ftb2|{}|{}|{}", b.ts, b.list.join(","), b.owners.join(","));
    match &b.cert {
        None => verify(&key(admin)?, msg.as_bytes(), &b.sig),
        Some(cert) => {
            let signer = b.signer.as_deref().unwrap_or(admin).to_ascii_lowercase();
            if !is_authorized(admin, &signer) {
                return Err("signer is not admin or moderator".into());
            }
            if !is_local_node_origin(&cert.base) {
                return Err("certificate origin is not a local node".into());
            }
            let app = path_of(&cert.base).ok_or("invalid cert base URL")?;
            let app_key = check_cert(&signer, app, cert)?;
            verify(&app_key, msg.as_bytes(), &b.sig)
        }
    }
}

/// Cap entries per owner, then keep up to `max` entries round-robin by per-owner rank (newest first).
/// Fully deterministic so merge order does not matter.
pub fn prune(entries: &mut BTreeMap<String, Entry>, max: usize, max_per_owner: usize) {
    let mut by_owner: BTreeMap<String, Vec<(std::cmp::Reverse<u64>, String)>> = BTreeMap::new();
    for (k, e) in entries.iter() {
        by_owner
            .entry(owner_of(e).to_string())
            .or_default()
            .push((std::cmp::Reverse(e.ts), k.clone()));
    }
    let mut ranked: Vec<(usize, std::cmp::Reverse<u64>, String)> = Vec::new();
    for (_, mut list) in by_owner {
        list.sort();
        for (idx, (rev_ts, k)) in list.into_iter().enumerate() {
            if idx < max_per_owner {
                ranked.push((idx, rev_ts, k));
            } else {
                entries.remove(&k);
            }
        }
    }
    if ranked.len() <= max {
        return;
    }
    ranked.sort();
    for (_, _, k) in ranked.into_iter().skip(max) {
        entries.remove(&k);
    }
}

pub fn validate(admin: &str, release_code_hash: &[u8; 32], s: &RegState) -> R<()> {
    check_blocklist(admin, &s.blocked)?;
    if s.entries.len() > MAX_ENTRIES {
        return Err("state out of bounds".into());
    }
    let mut per_owner: BTreeMap<&str, usize> = BTreeMap::new();
    for (k, e) in &s.entries {
        if s.blocked.list.contains(k) || is_owner_blocked(&s.blocked, owner_of(e)) {
            return Err("state out of bounds".into());
        }
        check_entry(release_code_hash, k, e)?;
        let count = per_owner.entry(owner_of(e)).or_default();
        *count += 1;
        if *count > MAX_PER_OWNER {
            return Err("too many entries for owner".into());
        }
    }
    Ok(())
}

/// Merge `d` into `s` using `now` (Unix ms) to reject/prune future-dated entries. Passing `now == 0` disables clock checks.
pub fn apply_at(
    admin: &str,
    release_code_hash: &[u8; 32],
    s: &mut RegState,
    d: Delta,
    now: u64,
) -> R<()> {
    if let Some(b) = d.blocked {
        if b.ts > s.blocked.ts {
            check_blocklist(admin, &b)?;
            s.blocked = b;
        }
    }
    let max_ts = (now > 0).then(|| now.saturating_add(MAX_SKEW_MS));
    if let Some(limit) = max_ts {
        s.entries.retain(|_, e| e.ts <= limit);
    }
    for (inst, e) in d.entries {
        if s.blocked.list.contains(&inst) || is_owner_blocked(&s.blocked, owner_of(&e)) {
            continue;
        }
        if s.entries
            .get(&inst)
            .is_some_and(|old| old.ts >= e.ts || owner_of(old) != owner_of(&e))
        {
            continue;
        }
        if max_ts.is_some_and(|limit| e.ts > limit) {
            return Err("timestamp too far in the future".into());
        }
        check_entry(release_code_hash, &inst, &e)?;
        s.entries.insert(inst, e);
    }
    let blocked = s.blocked.clone();
    s.entries
        .retain(|k, e| !blocked.list.contains(k) && !is_owner_blocked(&blocked, owner_of(e)));
    prune(&mut s.entries, MAX_ENTRIES, MAX_PER_OWNER);
    Ok(())
}

pub fn summarize(s: &RegState) -> Summary {
    Summary {
        entries: s.entries.iter().map(|(k, e)| (k.clone(), e.ts)).collect(),
        blocked_ts: s.blocked.ts,
    }
}

pub fn delta(s: &RegState, sum: &Summary) -> Delta {
    Delta {
        entries: s
            .entries
            .iter()
            .filter(|(k, e)| sum.entries.get(*k).is_none_or(|&t| t < e.ts))
            .map(|(k, e)| (k.clone(), e.clone()))
            .collect(),
        blocked: (s.blocked.ts > sum.blocked_ts).then(|| s.blocked.clone()),
    }
}

// ---- Freenet glue ----

fn parse_params(p: &Parameters) -> R<(String, [u8; 32])> {
    let raw = p.as_ref();
    if raw.len() != 64 {
        return Err("parameters must be 64 bytes: admin pubkey || release code hash".into());
    }
    let code_hash: [u8; 32] = raw[32..64].try_into().map_err(|_| "bad code hash")?;
    Ok((hex::encode(&raw[..32]), code_hash))
}

fn now_ms() -> u64 {
    freenet_stdlib::time::now().timestamp_millis().max(0) as u64
}

fn de<T: for<'a> Deserialize<'a>>(b: &[u8]) -> Result<T, ContractError> {
    serde_json::from_slice(b).map_err(|e| ContractError::Deser(e.to_string()))
}

/// Empty bytes (e.g. subscribe with no summary) mean "nothing known yet".
fn de_or_default<T: for<'a> Deserialize<'a> + Default>(b: &[u8]) -> Result<T, ContractError> {
    if b.is_empty() {
        Ok(T::default())
    } else {
        de(b)
    }
}

fn ser<T: Serialize>(v: &T) -> Result<Vec<u8>, ContractError> {
    serde_json::to_vec(v).map_err(|e| ContractError::Deser(e.to_string()))
}

struct Contract;

#[contract]
impl ContractInterface for Contract {
    fn validate_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        let Ok((admin, release_code_hash)) = parse_params(&parameters) else {
            return Ok(ValidateResult::Invalid);
        };
        let s: RegState = de_or_default(state.as_ref())?;
        Ok(match validate(&admin, &release_code_hash, &s) {
            Ok(()) => ValidateResult::Valid,
            Err(_) => ValidateResult::Invalid,
        })
    }

    fn update_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let (admin, release_code_hash) =
            parse_params(&parameters).map_err(|_| ContractError::InvalidUpdate)?;
        let now = now_ms();
        let mut s: RegState = de_or_default(state.as_ref())?;
        for u in data {
            let deltas: Vec<Delta> = match u {
                UpdateData::State(st) => {
                    if st.as_ref().is_empty() {
                        vec![]
                    } else {
                        let o: RegState = de(st.as_ref())?;
                        vec![Delta { entries: o.entries, blocked: Some(o.blocked) }]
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
                        let o: RegState = de(state.as_ref())?;
                        v.push(Delta { entries: o.entries, blocked: Some(o.blocked) });
                    }
                    if !delta.as_ref().is_empty() {
                        v.push(de(delta.as_ref())?);
                    }
                    v
                }
                _ => return Err(ContractError::InvalidUpdate),
            };
            for d in deltas {
                apply_at(&admin, &release_code_hash, &mut s, d, now)
                    .map_err(|_| ContractError::InvalidUpdate)?;
            }
        }
        Ok(UpdateModification::valid(State::from(ser(&s)?)))
    }

    fn summarize_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        Ok(StateSummary::from(ser(&summarize(&de_or_default(state.as_ref())?))?))
    }

    fn get_state_delta(
        _parameters: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        Ok(StateDelta::from(ser(&delta(
            &de_or_default(state.as_ref())?,
            &de_or_default(summary.as_ref())?,
        ))?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    const RELEASE_CODE_HASH: [u8; 32] = [0xab; 32];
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

    fn build_entry(
        owner: &SigningKey,
        salt: u8,
        title: &str,
        ts: u64,
        removed: bool,
        base_override: Option<&str>,
    ) -> (String, Entry) {
        let app = "/v1/contract/web/Tunes1/";
        let raw = raw_params(owner, salt);
        let o = hex::encode(&raw);
        let instance = derive_instance_id(&RELEASE_CODE_HASH, &raw);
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
        let msg = format!("ftl1|{instance}|{o}|{title}|Band||{ts}|{}", u8::from(removed));
        let sig = hex::encode(app_key.sign(msg.as_bytes()).to_bytes());
        let nonce = (0u64..)
            .find(|n| zero_bits(&Sha256::digest(format!("{msg}|{n}").as_bytes())) >= POW_BITS)
            .unwrap();
        (
            instance,
            Entry {
                params: o,
                title: title.into(),
                artist: "Band".into(),
                cover: String::new(),
                removed,
                ts,
                nonce,
                sig,
                cert,
            },
        )
    }

    fn entry(owner: &SigningKey, salt: u8, title: &str, ts: u64) -> (String, Entry) {
        build_entry(owner, salt, title, ts, false, None)
    }

    fn fake_entry(owner: &SigningKey, salt: u8, ts: u64) -> (String, Entry) {
        let raw = raw_params(owner, salt);
        let inst = derive_instance_id(&RELEASE_CODE_HASH, &raw);
        let cert = Cert {
            base: String::new(),
            challenge: String::new(),
            ts: 0,
            sig: String::new(),
        };
        (
            inst,
            Entry {
                params: hex::encode(&raw),
                title: "T".into(),
                artist: "A".into(),
                cover: String::new(),
                removed: false,
                ts,
                nonce: 0,
                sig: String::new(),
                cert,
            },
        )
    }

    fn block(admin: &SigningKey, ts: u64, list: &[&str], owners: &[&str]) -> Blocklist {
        let list: Vec<String> = list.iter().map(|s| s.to_string()).collect();
        let owners: Vec<String> = owners.iter().map(|s| s.to_string()).collect();
        let msg = format!("ftb2|{ts}|{}|{}", list.join(","), owners.join(","));
        let sig = hex::encode(admin.sign(msg.as_bytes()).to_bytes());
        Blocklist { ts, list, owners, sig, cert: None, signer: None }
    }

    fn block_delegated(
        signer_persona: &SigningKey,
        ts: u64,
        list: &[&str],
        owners: &[&str],
        base_override: Option<&str>,
    ) -> Blocklist {
        let list: Vec<String> = list.iter().map(|s| s.to_string()).collect();
        let owners: Vec<String> = owners.iter().map(|s| s.to_string()).collect();
        let app = "/v1/contract/web/Tunes1/";
        let app_key = sk(200);
        let base = base_override
            .map(str::to_string)
            .unwrap_or_else(|| format!("http://127.0.0.1:7509{app}"));
        let challenge = format!("wd1.{}.n1", pk(&app_key));
        let csig = signer_persona.sign(&whoiam_delegation::connect_message(
            signer_persona.verifying_key().as_bytes(),
            &base,
            &challenge,
            1,
        ));
        let cert = Cert { base, challenge, ts: 1, sig: hex::encode(csig.to_bytes()) };
        let msg = format!("ftb2|{ts}|{}|{}", list.join(","), owners.join(","));
        let sig = hex::encode(app_key.sign(msg.as_bytes()).to_bytes());
        Blocklist { ts, list, owners, sig, cert: Some(cert), signer: Some(pk(signer_persona)) }
    }

    #[test]
    fn list_block_and_reject() {
        let admin_sk = sk(1);
        let a = pk(&admin_sk);
        let mut s = RegState::default();
        validate(&a, &RELEASE_CODE_HASH, &s).unwrap();

        let (inst_a, e) = entry(&sk(2), 0x01, "First EP", 10);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(inst_a.clone(), e.clone())].into(), blocked: None },
            NOW,
        )
        .unwrap();
        validate(&a, &RELEASE_CODE_HASH, &s).unwrap();

        // newer replaces, older ignored
        let (_, newer) = entry(&sk(2), 0x01, "Lunch? v2", 20);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(inst_a.clone(), newer)].into(), blocked: None },
            NOW,
        )
        .unwrap();
        assert_eq!(s.entries[&inst_a].ts, 20);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(inst_a.clone(), e.clone())].into(), blocked: None },
            NOW,
        )
        .unwrap();
        assert_eq!(s.entries[&inst_a].ts, 20);

        // forged title, stolen persona, and missing proof-of-work are rejected
        let (inst_b, mut forged) = entry(&sk(3), 0x02, "Hi", 5);
        forged.title = "Not signed".into();
        assert!(apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(inst_b.clone(), forged)].into(), blocked: None },
            NOW
        )
        .is_err());

        let (inst_b2, mut stolen) = entry(&sk(3), 0x03, "Hi", 5);
        stolen.params = stolen.params.replacen(&pk(&sk(3)), &pk(&sk(4)), 1);
        assert!(check_entry(&RELEASE_CODE_HASH, &inst_b2, &stolen).is_err());

        let (inst_b3, mut lazy) = entry(&sk(3), 0x04, "Hi", 5);
        lazy.nonce += 1;
        assert!(check_entry(&RELEASE_CODE_HASH, &inst_b3, &lazy).is_err());

        // blocklist must be signed by the admin or an authorized moderator
        let fake = block(&sk(9), 1, &[&inst_a], &[]);
        assert!(apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: Default::default(), blocked: Some(fake) },
            NOW
        )
        .is_err());
        let good = block(&admin_sk, 1, &[&inst_a], &[]);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: Default::default(), blocked: Some(good) },
            NOW,
        )
        .unwrap();
        assert!(s.entries.is_empty());
        validate(&a, &RELEASE_CODE_HASH, &s).unwrap();

        // delegated blocklist by admin persona succeeds; foreign origin rejected
        let del_bad_origin =
            block_delegated(&admin_sk, 2, &[&inst_a], &[], Some("https://attacker.example/v1/contract/web/Tunes1/"));
        assert!(apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: Default::default(), blocked: Some(del_bad_origin) },
            NOW
        )
        .is_err());

        let del_admin = block_delegated(&admin_sk, 2, &[&inst_a], &[], None);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: Default::default(), blocked: Some(del_admin) },
            NOW,
        )
        .unwrap();

        let unauthorized = sk(201);
        let del_unauth = block_delegated(&unauthorized, 3, &[&inst_a], &[], None);
        assert!(apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: Default::default(), blocked: Some(del_unauth) },
            NOW
        )
        .is_err());

        // blocked instance cannot come back
        let (_, again) = entry(&sk(2), 0x01, "Again", 99);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(inst_a, again)].into(), blocked: None },
            NOW,
        )
        .unwrap();
        assert!(s.entries.is_empty());

        // owner banlist purges all entries from banned owner and blocks future ones
        let (inst_c, c) = entry(&sk(4), 0x05, "C", 7);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(inst_c.clone(), c)].into(), blocked: None },
            NOW,
        )
        .unwrap();
        assert_eq!(s.entries.len(), 1);
        let d = delta(&s, &Summary::default());
        assert!(d.entries.contains_key(&inst_c) && d.blocked.is_some());
        let d2 = delta(&s, &summarize(&s));
        assert!(d2.entries.is_empty() && d2.blocked.is_none());

        let ban_owner = block(&admin_sk, 4, &[], &[&pk(&sk(4))]);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: Default::default(), blocked: Some(ban_owner) },
            NOW,
        )
        .unwrap();
        assert!(s.entries.is_empty());
        let (_, c2) = entry(&sk(4), 0x05, "C2", 50);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(inst_c, c2)].into(), blocked: None },
            NOW,
        )
        .unwrap();
        assert!(s.entries.is_empty());
    }

    #[test]
    fn binds_instance_id_blocks_foreign_origin_and_enforces_timestamps() {
        let admin_sk = sk(1);
        let a = pk(&admin_sk);
        let honest = sk(2);
        let attacker = sk(3);
        let mut s = RegState::default();

        // Honest entry is stored
        let (honest_id, honest_entry) = entry(&honest, 0x10, "Honest Release", NOW);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(honest_id.clone(), honest_entry.clone())].into(), blocked: None },
            NOW,
        )
        .unwrap();

        // Foreign overwrite on honest release ID (even with higher ts) is ignored in apply_at and rejected by check_entry
        let (_, att_entry) = entry(&attacker, 0x10, "Hijacked", NOW + 1000);
        assert!(check_entry(&RELEASE_CODE_HASH, &honest_id, &att_entry).is_err());
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(honest_id.clone(), att_entry.clone())].into(), blocked: None },
            NOW,
        )
        .unwrap();
        assert_eq!(s.entries[&honest_id].title, "Honest Release");

        // Arbitrary / mismatched instance ID is rejected
        let arbitrary_id = ContractInstanceId::new([0x44; 32]).encode();
        assert!(check_entry(&RELEASE_CODE_HASH, &arbitrary_id, &att_entry).is_err());
        assert!(apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(arbitrary_id, att_entry)].into(), blocked: None },
            NOW,
        )
        .is_err());

        // Hostile-origin whoiam cert is rejected
        let (bad_orig_id, bad_orig_entry) = build_entry(
            &attacker,
            0x11,
            "Bad Origin",
            NOW,
            false,
            Some("https://attacker.example/v1/contract/web/Tunes1/"),
        );
        assert!(check_entry(&RELEASE_CODE_HASH, &bad_orig_id, &bad_orig_entry).is_err());

        // ts = u64::MAX is rejected by both validate and apply_at
        let (max_id, max_entry) = entry(&attacker, 0x12, "MaxTs", u64::MAX);
        assert!(check_entry(&RELEASE_CODE_HASH, &max_id, &max_entry).is_err());
        assert!(apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(max_id, max_entry)].into(), blocked: None },
            NOW,
        )
        .is_err());

        // ts > now + MAX_SKEW_MS is rejected by apply_at
        let (fut_id, fut_entry) = entry(&attacker, 0x13, "Future", NOW + MAX_SKEW_MS + 1);
        assert!(apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(fut_id.clone(), fut_entry.clone())].into(), blocked: None },
            NOW,
        )
        .is_err());

        // Tainted pre-existing state with future ts heals on next apply_at
        s.entries.insert(fut_id.clone(), fut_entry);
        apply_at(&a, &RELEASE_CODE_HASH, &mut s, Delta::default(), NOW).unwrap();
        assert!(!s.entries.contains_key(&fut_id));
        assert!(s.entries.contains_key(&honest_id));
    }

    #[test]
    fn owner_removal_is_a_tombstone() {
        let a = pk(&sk(1));
        let owner = sk(2);
        let mut s = RegState::default();
        let (rel_id, live) = entry(&owner, 0x20, "First EP", 10);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(rel_id.clone(), live.clone())].into(), blocked: None },
            NOW,
        )
        .unwrap();
        let (_, gone) = build_entry(&owner, 0x20, "First EP", 20, true, None);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(rel_id.clone(), gone)].into(), blocked: None },
            NOW,
        )
        .unwrap();
        assert!(s.entries[&rel_id].removed);
        apply_at(
            &a,
            &RELEASE_CODE_HASH,
            &mut s,
            Delta { entries: [(rel_id.clone(), live)].into(), blocked: None },
            NOW,
        )
        .unwrap();
        assert!(s.entries[&rel_id].removed && s.entries[&rel_id].ts == 20);
        let (rel_b, mut forged) = entry(&owner, 0x21, "Other", 5);
        forged.removed = true;
        assert!(check_entry(&RELEASE_CODE_HASH, &rel_b, &forged).is_err());
        let (rel_c, mut swapped) = entry(&owner, 0x22, "Third", 5);
        swapped.cover = "SomeOtherCover".into();
        assert!(check_entry(&RELEASE_CODE_HASH, &rel_c, &swapped).is_err());
        let (rel_d, mut junk) = entry(&owner, 0x23, "Fourth", 5);
        junk.cover = "not an address!".into();
        assert!(check_entry(&RELEASE_CODE_HASH, &rel_d, &junk).is_err());
        validate(&a, &RELEASE_CODE_HASH, &s).unwrap();
    }

    #[test]
    fn prune_caps_per_owner_and_evicts_round_robin() {
        let mut m = BTreeMap::new();
        let attacker = sk(9);
        let honest = sk(2);
        // Attacker submits 6 entries with newer timestamps; honest submits 1 older entry
        for i in 0..6u8 {
            let (k, e) = fake_entry(&attacker, i, 1000 + i as u64);
            m.insert(k, e);
        }
        let (honest_id, honest_e) = fake_entry(&honest, 99, 50);
        m.insert(honest_id.clone(), honest_e);
        // With max_per_owner=3 and max=3, honest's newest entry (rank 0) survives round-robin
        prune(&mut m, 3, 3);
        assert_eq!(m.len(), 3);
        assert!(m.contains_key(&honest_id));
        let att_count = m.values().filter(|e| owner_of(e) == pk(&attacker)).count();
        assert_eq!(att_count, 2);

        // Per-owner cap alone drops older entries of the same owner
        let mut single = BTreeMap::new();
        for i in 0..5u8 {
            let (k, e) = fake_entry(&attacker, i, 100 + i as u64);
            single.insert(k, e);
        }
        prune(&mut single, MAX_ENTRIES, 3);
        assert_eq!(single.len(), 3);
        let min_ts = single.values().map(|e| e.ts).min().unwrap();
        assert_eq!(min_ts, 102);
    }

    #[test]
    fn local_node_origin_accepts_private_and_rejects_public_hosts() {
        for ok in [
            "http://127.0.0.1:7509/v1/contract/web/Tunes1/",
            "http://localhost:7509/v1/contract/web/Tunes1/",
            "http://node.localhost/v1/contract/web/Tunes1/",
            "http://freenet.local:7509/v1/contract/web/Tunes1/",
            "http://10.0.0.5:7509/v1/contract/web/Tunes1/",
            "http://192.168.1.20:7509/v1/contract/web/Tunes1/",
            "http://100.64.0.1:7509/v1/contract/web/Tunes1/",
            "http://[::1]:7509/v1/contract/web/Tunes1/",
            "http://[fd00::1]:7509/v1/contract/web/Tunes1/",
            "http://[fe80::1]:7509/v1/contract/web/Tunes1/",
        ] {
            assert!(is_local_node_origin(ok), "expected ok: {ok}");
        }
        for bad in [
            "https://attacker.example/v1/contract/web/Tunes1/",
            "http://8.8.8.8:7509/v1/contract/web/Tunes1/",
            "http://user@127.0.0.1:7509/v1/contract/web/Tunes1/",
            "http://127.0.0.1:7509/v1/contract/web/Tunes1/?a=1",
            "ftp://127.0.0.1:7509/v1/contract/web/Tunes1/",
        ] {
            assert!(!is_local_node_origin(bad), "expected err: {bad}");
        }
    }
}
