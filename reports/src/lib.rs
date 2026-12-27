//! Reports about releases and tracks (for example a track that may infringe copyright).
//! One shared instance; parameters = admin ed25519 pubkey (32 bytes).
//!
//! Spam protection is ante (github.com/soudasuwa/ante): every report carries an `AnteProof`, a proof-of-work
//! commitment signed by the reporter's ante identity, whose purpose binds the work to this exact report
//! (`freetunes:report:v1:<blake3 of the report>`).
//!
//! - Targets must be canonical 32-byte base58 contract instance IDs.
//! - Timestamps are bounded (`1..=MAX_TS`, and `<= now + MAX_SKEW_MS` on `update_state`).
//! - Caps prevent floods: `MAX_PER_TARGET`, `MAX_PER_IDENTITY`, and round-robin pruning at `MAX_REPORTS`.
//! - Admin or authorized moderators can sign `Moderation` updates to dismiss keys/targets or ban ante identities.
use ante_core::AnteProof;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use whoiam_delegation::{check as check_cert, Cert};

pub const MIN_BITS: u32 = 18;
pub const MAX_REPORTS: usize = 2000;
pub const MAX_PER_IDENTITY: usize = 50;
pub const MAX_PER_TARGET: usize = 50;
pub const MAX_MOD_LIST: usize = 10_000;
pub const MAX_SKEW_MS: u64 = 10 * 60 * 1000;
/// Deterministic clock-free ceiling: 2100-01-01T00:00:00Z in Unix milliseconds.
pub const MAX_TS: u64 = 4_102_444_800_000;
pub const WHOLE_RELEASE: u8 = 255;
const MAX_TRACK: u8 = 50;
const MAX_NOTE: usize = 300;
const MAX_CONTACT: usize = 100;
pub const KINDS: [&str; 3] = ["copyright", "illegal", "other"];

pub const DEFAULT_MODS: &[&str] = &[
    "3ac3e7f1f7535888597dbd8b25e362fa153eb10bfedd1e2df1b50299d7f2bf98", // Ivvor
];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Report {
    pub target: String, // release instance id (canonical 32-byte base58)
    pub track: u8,      // track index, or WHOLE_RELEASE
    pub kind: String,   // one of KINDS
    pub note: String,   // what is wrong, who owns the rights
    pub contact: String, // optional: how the moderator can reach the reporter
    pub ts: u64,
    pub a: String,     // reporter's ante identity (verifying key), hex
    pub proof: String, // hex of the CBOR `AnteProof`
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Moderation {
    pub ts: u64,
    #[serde(default)]
    pub dismissed_keys: Vec<String>,
    #[serde(default)]
    pub dismissed_targets: Vec<String>,
    #[serde(default)]
    pub banned_identities: Vec<String>,
    pub sig: String, // hex over `ftrm1|<ts>|<dismissed_keys,...>|<dismissed_targets,...>|<banned_identities,...>`
    #[serde(default)]
    pub cert: Option<Cert>,
    #[serde(default)]
    pub signer: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct State {
    #[serde(default)]
    pub reports: BTreeMap<String, Report>, // "<target>:<track>:<ante identity>" -> report
    #[serde(default)]
    pub moderation: Moderation,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Delta {
    #[serde(default)]
    pub reports: BTreeMap<String, Report>,
    #[serde(default)]
    pub moderation: Option<Moderation>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Summary {
    #[serde(default)]
    pub reports: BTreeSet<String>,
    #[serde(default)]
    pub moderation_ts: u64,
}

type R<T> = Result<T, String>;

pub fn report_key(r: &Report) -> String {
    format!("{}:{}:{}", r.target, r.track, r.a)
}

/// The text the ante purpose commits to. Free text never contains a line break (checked), so the fields cannot blur.
pub fn digest(r: &Report) -> String {
    let s = format!(
        "ftr1\n{}\n{}\n{}\n{}\n{}\n{}",
        r.target, r.track, r.kind, r.note, r.contact, r.ts
    );
    hex::encode(blake3::hash(s.as_bytes()).as_bytes())
}

pub fn purpose(r: &Report) -> String {
    format!("freetunes:report:v1:{}", digest(r))
}

pub fn moderation_msg(m: &Moderation) -> String {
    format!(
        "ftrm1|{}|{}|{}|{}",
        m.ts,
        m.dismissed_keys.join(","),
        m.dismissed_targets.join(","),
        m.banned_identities.join(",")
    )
}

pub fn is_instance_id(s: &str) -> bool {
    bs58::decode(s)
        .with_alphabet(bs58::Alphabet::BITCOIN)
        .into_vec()
        .ok()
        .is_some_and(|b| {
            b.len() == 32 && bs58::encode(&b).with_alphabet(bs58::Alphabet::BITCOIN).into_string() == s
        })
}

fn is_hex_pubkey(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

fn is_report_key(s: &str) -> bool {
    let mut parts = s.split(':');
    let (Some(target), Some(track_s), Some(identity), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    let Ok(track) = track_s.parse::<u8>() else {
        return false;
    };
    track_s == track.to_string()
        && (track < MAX_TRACK || track == WHOLE_RELEASE)
        && is_instance_id(target)
        && is_hex_pubkey(identity)
}

fn plain(s: &str, max: usize) -> bool {
    s.chars().count() <= max && !s.chars().any(char::is_control)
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

fn check_moderation(admin: &str, m: &Moderation) -> R<()> {
    if m.ts == 0
        && m.dismissed_keys.is_empty()
        && m.dismissed_targets.is_empty()
        && m.banned_identities.is_empty()
        && m.sig.is_empty()
    {
        return Ok(());
    }
    if m.ts == 0
        || m.ts > MAX_TS
        || m.dismissed_keys.len() > MAX_MOD_LIST
        || m.dismissed_targets.len() > MAX_MOD_LIST
        || m.banned_identities.len() > MAX_MOD_LIST
        || !m.dismissed_keys.iter().all(|k| is_report_key(k))
        || !m.dismissed_targets.iter().all(|t| is_instance_id(t))
        || !m.banned_identities.iter().all(|id| is_hex_pubkey(id))
    {
        return Err("bad moderation".into());
    }
    let msg = moderation_msg(m);
    match &m.cert {
        None => verify(&key(admin)?, msg.as_bytes(), &m.sig),
        Some(cert) => {
            let signer = m.signer.as_deref().unwrap_or(admin).to_ascii_lowercase();
            if !is_authorized(admin, &signer) {
                return Err("signer is not admin or moderator".into());
            }
            if !is_local_node_origin(&cert.base) {
                return Err("certificate origin is not a local node".into());
            }
            let app = path_of(&cert.base).ok_or("invalid cert base URL")?;
            let app_key = check_cert(&signer, app, cert)?;
            verify(&app_key, msg.as_bytes(), &m.sig)
        }
    }
}

fn is_moderated(m: &Moderation, k: &str, r: &Report) -> bool {
    m.dismissed_keys.iter().any(|x| x == k)
        || m.dismissed_targets.iter().any(|t| t == &r.target)
        || m.banned_identities.iter().any(|id| id.eq_ignore_ascii_case(&r.a))
}

pub fn check_report(key: &str, r: &Report) -> R<()> {
    if r.ts == 0 || r.ts > MAX_TS {
        return Err("bad timestamp".into());
    }
    let target_ok = is_instance_id(&r.target);
    let track_ok = r.track < MAX_TRACK || r.track == WHOLE_RELEASE;
    if !target_ok
        || !track_ok
        || !KINDS.contains(&r.kind.as_str())
        || !plain(&r.note, MAX_NOTE)
        || !plain(&r.contact, MAX_CONTACT)
        || !is_hex_pubkey(&r.a)
    {
        return Err("bad report".into());
    }
    if r.kind == "other" && r.note.trim().is_empty() {
        return Err("say what is wrong".into());
    }
    if key != report_key(r) {
        return Err("key does not match the content".into());
    }
    let proof: AnteProof = ante_core::from_cbor(&hex::decode(&r.proof).map_err(|e| e.to_string())?)?;
    if proof.ts > MAX_TS {
        return Err("bad proof timestamp".into());
    }
    if hex::encode(proof.identity_vk) != r.a {
        return Err("proof belongs to another identity".into());
    }
    if proof.purpose != purpose(r) {
        return Err("proof is for another report".into());
    }
    proof.verify(MIN_BITS).map(|_| ()).map_err(|e| e.to_string())
}

/// Cap reports per target, then per identity, then keep up to `MAX_REPORTS` round-robin by per-identity rank.
pub fn prune(m: &mut BTreeMap<String, Report>) {
    prune_with_limits(m, MAX_REPORTS, MAX_PER_IDENTITY, MAX_PER_TARGET);
}

pub fn prune_with_limits(
    m: &mut BTreeMap<String, Report>,
    max_total: usize,
    max_per_identity: usize,
    max_per_target: usize,
) {
    // Step 1: cap per target (newest first)
    let mut by_target: BTreeMap<String, Vec<(std::cmp::Reverse<u64>, String)>> = BTreeMap::new();
    for (k, r) in m.iter() {
        by_target
            .entry(r.target.clone())
            .or_default()
            .push((std::cmp::Reverse(r.ts), k.clone()));
    }
    for (_, mut list) in by_target {
        if list.len() > max_per_target {
            list.sort();
            for (_, k) in list.into_iter().skip(max_per_target) {
                m.remove(&k);
            }
        }
    }

    // Step 2: cap per identity (newest first) and assign round-robin ranks
    let mut by_id: BTreeMap<String, Vec<(std::cmp::Reverse<u64>, String)>> = BTreeMap::new();
    for (k, r) in m.iter() {
        by_id
            .entry(r.a.clone())
            .or_default()
            .push((std::cmp::Reverse(r.ts), k.clone()));
    }
    let mut ranked: Vec<(usize, std::cmp::Reverse<u64>, String)> = Vec::new();
    for (_, mut list) in by_id {
        list.sort();
        for (idx, (rev_ts, k)) in list.into_iter().enumerate() {
            if idx < max_per_identity {
                ranked.push((idx, rev_ts, k));
            } else {
                m.remove(&k);
            }
        }
    }

    // Step 3: global round-robin cap
    if ranked.len() > max_total {
        ranked.sort();
        for (_, _, k) in ranked.into_iter().skip(max_total) {
            m.remove(&k);
        }
    }
}

pub fn validate(admin: &str, s: &State) -> R<()> {
    check_moderation(admin, &s.moderation)?;
    if s.reports.len() > MAX_REPORTS {
        return Err("state out of bounds".into());
    }
    let mut per_target: BTreeMap<&str, usize> = BTreeMap::new();
    let mut per_id: BTreeMap<&str, usize> = BTreeMap::new();
    for (k, r) in &s.reports {
        if is_moderated(&s.moderation, k, r) {
            return Err("state contains moderated report".into());
        }
        check_report(k, r)?;
        let tc = per_target.entry(r.target.as_str()).or_default();
        *tc += 1;
        if *tc > MAX_PER_TARGET {
            return Err("too many reports for target".into());
        }
        let ic = per_id.entry(r.a.as_str()).or_default();
        *ic += 1;
        if *ic > MAX_PER_IDENTITY {
            return Err("too many reports for identity".into());
        }
    }
    Ok(())
}

/// Merge a delta using `now` (Unix ms) to reject/prune future-dated reports. Passing `now == 0` disables clock checks.
pub fn apply_at(admin: &str, s: &mut State, d: Delta, now: u64) -> R<()> {
    if let Some(m) = d.moderation {
        if m.ts > s.moderation.ts {
            check_moderation(admin, &m)?;
            s.moderation = m;
        }
    }
    let max_ts = (now > 0).then(|| now.saturating_add(MAX_SKEW_MS));
    if let Some(limit) = max_ts {
        s.reports.retain(|_, r| r.ts <= limit);
    }
    for (k, r) in d.reports {
        if s.reports.contains_key(&k) || is_moderated(&s.moderation, &k, &r) {
            continue;
        }
        if max_ts.is_some_and(|limit| r.ts > limit) {
            return Err("timestamp too far in the future".into());
        }
        check_report(&k, &r)?;
        s.reports.insert(k, r);
    }
    let moderation = s.moderation.clone();
    s.reports.retain(|k, r| !is_moderated(&moderation, k, r));
    prune(&mut s.reports);
    Ok(())
}

pub fn summarize(s: &State) -> Summary {
    Summary {
        reports: s.reports.keys().cloned().collect(),
        moderation_ts: s.moderation.ts,
    }
}

pub fn delta(s: &State, sum: &Summary) -> Delta {
    Delta {
        reports: s
            .reports
            .iter()
            .filter(|(k, _)| !sum.reports.contains(*k))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect(),
        moderation: (s.moderation.ts > sum.moderation_ts).then(|| s.moderation.clone()),
    }
}

// ---- Freenet glue ----

fn parse_admin(p: &Parameters) -> R<String> {
    let raw = p.as_ref();
    if raw.len() != 32 {
        return Err("parameters must be 32 bytes: admin pubkey".into());
    }
    Ok(hex::encode(raw))
}

fn now_ms() -> u64 {
    freenet_stdlib::time::now().timestamp_millis().max(0) as u64
}

fn de<T: for<'a> Deserialize<'a>>(b: &[u8]) -> Result<T, ContractError> {
    serde_json::from_slice(b).map_err(|e| ContractError::Deser(e.to_string()))
}

/// Empty bytes (a subscriber that knows nothing yet) mean the default value.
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
        state: freenet_stdlib::prelude::State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        let Ok(admin) = parse_admin(&parameters) else {
            return Ok(ValidateResult::Invalid);
        };
        let s: State = de_or_default(state.as_ref())?;
        Ok(match validate(&admin, &s) {
            Ok(()) => ValidateResult::Valid,
            Err(_) => ValidateResult::Invalid,
        })
    }

    fn update_state(
        parameters: Parameters<'static>,
        state: freenet_stdlib::prelude::State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let admin = parse_admin(&parameters).map_err(|_| ContractError::InvalidUpdate)?;
        let now = now_ms();
        let mut s: State = de_or_default(state.as_ref())?;
        for u in data {
            let deltas: Vec<Delta> = match u {
                UpdateData::State(st) => {
                    if st.as_ref().is_empty() {
                        vec![]
                    } else {
                        let o: State = de(st.as_ref())?;
                        vec![Delta { reports: o.reports, moderation: Some(o.moderation) }]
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
                        let o: State = de(state.as_ref())?;
                        v.push(Delta { reports: o.reports, moderation: Some(o.moderation) });
                    }
                    if !delta.as_ref().is_empty() {
                        v.push(de(delta.as_ref())?);
                    }
                    v
                }
                _ => return Err(ContractError::InvalidUpdate),
            };
            for d in deltas {
                apply_at(&admin, &mut s, d, now).map_err(|_| ContractError::InvalidUpdate)?;
            }
        }
        Ok(UpdateModification::valid(freenet_stdlib::prelude::State::from(ser(&s)?)))
    }

    fn summarize_state(
        _parameters: Parameters<'static>,
        state: freenet_stdlib::prelude::State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        Ok(StateSummary::from(ser(&summarize(&de_or_default(state.as_ref())?))?))
    }

    fn get_state_delta(
        _parameters: Parameters<'static>,
        state: freenet_stdlib::prelude::State<'static>,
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
    use ante_core::pow;
    use ed25519_dalek::{Signer, SigningKey};

    const TARGET_A: &str = "GL5Rs6zFJYwe1x2PVPpJ4JWQ7bzEoPjFHB89hh3QxfZD";
    const NOW: u64 = 1_700_000_000_000;

    fn target_id(b: u8) -> String {
        ContractInstanceId::new([b; 32]).encode()
    }
    fn ante_key(n: u8) -> SigningKey {
        SigningKey::from_bytes(&[n; 32])
    }
    fn pk(k: &SigningKey) -> String {
        hex::encode(k.verifying_key().to_bytes())
    }

    /// A report with a real ante proof (18 bits of work, about 2^18 blake3 hashes).
    fn report(who: &SigningKey, target: &str, track: u8, kind: &str, note: &str, ts: u64) -> (String, Report) {
        let vk = who.verifying_key().to_bytes();
        let mut r = Report {
            target: target.into(),
            track,
            kind: kind.into(),
            note: note.into(),
            contact: String::new(),
            ts,
            a: hex::encode(vk),
            proof: String::new(),
        };
        let p = purpose(&r);
        let nonce = pow::grind(&p, &vk, MIN_BITS).unwrap();
        r.proof = hex::encode(ante_core::to_cbor(&AnteProof::create(who, p, nonce, ts.min(MAX_TS))));
        (report_key(&r), r)
    }

    fn delta_of(items: Vec<(String, Report)>) -> Delta {
        Delta { reports: items.into_iter().collect(), moderation: None }
    }

    fn fake_report(who: &SigningKey, target: &str, track: u8, ts: u64) -> (String, Report) {
        let r = Report {
            target: target.into(),
            track,
            kind: "copyright".into(),
            note: "n".into(),
            contact: String::new(),
            ts,
            a: pk(who),
            proof: String::new(),
        };
        (report_key(&r), r)
    }

    fn mod_signed(
        admin: &SigningKey,
        ts: u64,
        dismissed_keys: Vec<String>,
        dismissed_targets: Vec<String>,
        banned_identities: Vec<String>,
    ) -> Moderation {
        let mut m = Moderation {
            ts,
            dismissed_keys,
            dismissed_targets,
            banned_identities,
            sig: String::new(),
            cert: None,
            signer: None,
        };
        m.sig = hex::encode(admin.sign(moderation_msg(&m).as_bytes()).to_bytes());
        m
    }

    fn mod_delegated(
        signer: &SigningKey,
        ts: u64,
        dismissed_targets: Vec<String>,
        base_override: Option<&str>,
    ) -> Moderation {
        let app = "/v1/contract/web/Tunes1/";
        let app_key = ante_key(200);
        let base = base_override
            .map(str::to_string)
            .unwrap_or_else(|| format!("http://127.0.0.1:7509{app}"));
        let challenge = format!("wd1.{}.n1", pk(&app_key));
        let csig = signer.sign(&whoiam_delegation::connect_message(
            signer.verifying_key().as_bytes(),
            &base,
            &challenge,
            1,
        ));
        let cert = Cert { base, challenge, ts: 1, sig: hex::encode(csig.to_bytes()) };
        let mut m = Moderation {
            ts,
            dismissed_keys: vec![],
            dismissed_targets,
            banned_identities: vec![],
            sig: String::new(),
            cert: Some(cert),
            signer: Some(pk(signer)),
        };
        m.sig = hex::encode(app_key.sign(moderation_msg(&m).as_bytes()).to_bytes());
        m
    }

    #[test]
    fn a_report_needs_a_valid_proof_bound_to_its_content() {
        let k = ante_key(1);
        let t2 = target_id(2);
        let (key, r) = report(&k, TARGET_A, 2, "copyright", "This is a song by X", 10);
        check_report(&key, &r).unwrap();
        let edits: Vec<Box<dyn Fn(&mut Report)>> = vec![
            Box::new(|r| r.note = "changed".into()),
            Box::new(move |r| r.target = t2.clone()),
            Box::new(|r| r.kind = "other".into()),
            Box::new(|r| r.ts += 1),
            Box::new(|r| r.contact = "me@example.com".into()),
        ];
        for edit in edits {
            let mut e = r.clone();
            edit(&mut e);
            assert!(check_report(&report_key(&e), &e).is_err());
        }
        let mut moved = r.clone();
        moved.track = 3;
        assert!(check_report(&report_key(&moved), &moved).is_err());
        let mut theirs = r.clone();
        theirs.a = pk(&ante_key(2));
        assert!(check_report(&report_key(&theirs), &theirs).is_err());
        assert!(check_report(&format!("{TARGET_A}:2:nope"), &r).is_err());
        let mut junk = r.clone();
        junk.proof = "00".into();
        assert!(check_report(&key, &junk).is_err());
    }

    #[test]
    fn too_little_work_is_refused() {
        let who = ante_key(3);
        let vk = who.verifying_key().to_bytes();
        let mut r = Report {
            target: TARGET_A.into(),
            track: WHOLE_RELEASE,
            kind: "copyright".into(),
            note: String::new(),
            contact: String::new(),
            ts: 1,
            a: hex::encode(vk),
            proof: String::new(),
        };
        let p = purpose(&r);
        let nonce = (0u64..).find(|n| pow::bits(&p, &vk, *n) >= 4 && pow::bits(&p, &vk, *n) < MIN_BITS).unwrap();
        r.proof = hex::encode(ante_core::to_cbor(&AnteProof::create(&who, p, nonce, 1)));
        assert!(check_report(&report_key(&r), &r).is_err());
    }

    #[test]
    fn bad_content_arbitrary_targets_and_future_ts_are_refused() {
        let admin_sk = ante_key(99);
        let admin = pk(&admin_sk);
        let k = ante_key(4);
        let long = "x".repeat(MAX_NOTE + 1);
        for (target, kind, note, track, ts) in [
            ("NoSuchRelease", "copyright", "x", 0u8, 1u64),
            ("a000", "copyright", "x", 0, 1),
            ("AbC123", "copyright", "x", 0, 1),
            (TARGET_A, "spam", "x", 0, 1),
            (TARGET_A, "other", "", 0, 1),
            (TARGET_A, "copyright", "line\nbreak", 0, 1),
            (TARGET_A, "copyright", long.as_str(), 0, 1),
            (TARGET_A, "copyright", "x", 51, 1),
            (TARGET_A, "copyright", "x", 0, 0),
            (TARGET_A, "copyright", "x", 0, u64::MAX),
        ] {
            let (key, r) = report(&k, target, track, kind, note, ts);
            assert!(check_report(&key, &r).is_err(), "{target:?} {kind:?} {track} {ts}");
        }

        // future ts rejected by apply_at and tainted first-PUT heals
        let mut s = State::default();
        let (fut_key, fut_r) = report(&k, TARGET_A, 0, "copyright", "future", NOW + MAX_SKEW_MS + 1);
        assert!(apply_at(&admin, &mut s, delta_of(vec![(fut_key.clone(), fut_r.clone())]), NOW).is_err());
        s.reports.insert(fut_key.clone(), fut_r);
        apply_at(&admin, &mut s, Delta::default(), NOW).unwrap();
        assert!(!s.reports.contains_key(&fut_key));
    }

    #[test]
    fn merge_dedupes_per_identity_caps_and_moderates() {
        let admin_sk = ante_key(99);
        let admin = pk(&admin_sk);
        let (a, b) = (ante_key(5), ante_key(6));
        let r1 = report(&a, TARGET_A, 0, "copyright", "first", 10);
        let r1_again = report(&a, TARGET_A, 0, "copyright", "second", 20);
        let r2 = report(&b, TARGET_A, 0, "copyright", "other person", 11);
        let r3 = report(&a, TARGET_A, 1, "copyright", "other track", 12);
        let mut s = State::default();
        apply_at(&admin, &mut s, delta_of(vec![r1.clone(), r2.clone()]), NOW).unwrap();
        assert_eq!(s.reports.len(), 2);
        apply_at(&admin, &mut s, delta_of(vec![r1_again, r3.clone()]), NOW).unwrap();
        assert_eq!(s.reports.len(), 3);
        assert_eq!(s.reports[&r1.0].note, "first");
        validate(&admin, &s).unwrap();

        let mut bad = r3.1.clone();
        bad.note = "tampered".into();
        let mut t = State::default();
        assert!(apply_at(&admin, &mut t, delta_of(vec![(report_key(&bad), bad)]), NOW).is_err());

        let sum = summarize(&State { reports: [r1.clone()].into_iter().collect(), moderation: Moderation::default() });
        assert_eq!(delta(&s, &sum).reports.len(), 2);

        // Unauthorized moderation rejected
        let fake_mod = mod_signed(&a, 10, vec![r1.0.clone()], vec![], vec![]);
        assert!(apply_at(&admin, &mut s, Delta { reports: Default::default(), moderation: Some(fake_mod) }, NOW).is_err());

        // Foreign-origin delegated moderation rejected
        let bad_orig_mod = mod_delegated(
            &admin_sk,
            10,
            vec![TARGET_A.into()],
            Some("https://attacker.example/v1/contract/web/Tunes1/"),
        );
        assert!(apply_at(&admin, &mut s, Delta { reports: Default::default(), moderation: Some(bad_orig_mod) }, NOW).is_err());

        // Admin dismisses one key and bans identity `a`
        let mod_ok = mod_signed(&admin_sk, 20, vec![r2.0.clone()], vec![], vec![pk(&a)]);
        apply_at(&admin, &mut s, Delta { reports: Default::default(), moderation: Some(mod_ok) }, NOW).unwrap();
        assert!(s.reports.is_empty());

        // Banned identity cannot submit new reports
        let r_banned = report(&a, TARGET_A, 3, "copyright", "still banned", 30);
        apply_at(&admin, &mut s, delta_of(vec![r_banned]), NOW).unwrap();
        assert!(s.reports.is_empty());

        // Delegated target dismissal by admin works and blocks target
        let t_dim = target_id(8);
        let mod_target = mod_delegated(&admin_sk, 25, vec![t_dim.clone()], None);
        apply_at(&admin, &mut s, Delta { reports: Default::default(), moderation: Some(mod_target) }, NOW).unwrap();
        let r_dim = report(&b, &t_dim, 0, "copyright", "dismissed target", 35);
        apply_at(&admin, &mut s, delta_of(vec![r_dim]), NOW).unwrap();
        assert!(s.reports.is_empty());
    }

    #[test]
    fn prune_enforces_per_identity_per_target_and_round_robin() {
        let attacker = ante_key(7);
        let honest = ante_key(8);
        let mut m = BTreeMap::new();
        for i in 0..8u8 {
            let (k, r) = fake_report(&attacker, &target_id(10 + i), 0, 1000 + i as u64);
            m.insert(k, r);
        }
        let (hk, hr) = fake_report(&honest, TARGET_A, 0, 50);
        m.insert(hk.clone(), hr);
        prune_with_limits(&mut m, 4, 3, 50);
        assert_eq!(m.len(), 4); // attacker capped to 3 + honest 1 = 4, honest survives
        assert!(m.contains_key(&hk));

        // Even when total cap is tighter than attacker cap, honest rank-0 survives
        prune_with_limits(&mut m, 2, 3, 50);
        assert_eq!(m.len(), 2);
        assert!(m.contains_key(&hk));

        // Per-target cap drops oldest on same target
        let mut same_target = BTreeMap::new();
        for i in 0..5u8 {
            let (k, r) = fake_report(&ante_key(20 + i), TARGET_A, 0, 100 + i as u64);
            same_target.insert(k, r);
        }
        prune_with_limits(&mut same_target, 100, 50, 3);
        assert_eq!(same_target.len(), 3);
        assert_eq!(same_target.values().map(|r| r.ts).min().unwrap(), 102);
    }

    /// Made by the browser side (ui/src/ante.ts, same vector in ui/src/ante.test.ts): both agree on the purpose
    /// digest and on the ante wire format, so a report built in the UI is accepted here.
    #[test]
    fn a_proof_made_by_the_ui_code_verifies() {
        let r = Report {
            target: TARGET_A.into(),
            track: 2,
            kind: "copyright".into(),
            note: "This is a song by X".into(),
            contact: String::new(),
            ts: 1_700_000_000_000,
            a: "ea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c".into(),
            proof: "a56b6964656e746974795f766b982018ea184a186c186318e2189c18520a18be18f51850187b13182e18c518f918951847187618ae18be18be187b18921842181e18ea186914184618d2182c67707572706f736578546672656574756e65733a7265706f72743a76313a30396663393165663462316566643339393936653964643965636539333636636631346437303263303831376134646334636363323530633965336631343463656e6f6e6365193bf96274731b0000018bcfe56800697369676e61747572659840183a1888186c18991876184a18f118590b18c7183d18c9184c0e18b60f18fa18df188a18d018c018861873182718ee188818db18d718ca1218d3186c184a18a20d18f8189518971518e218e4186718e1183f188e18d918ec185a0f189a189c18861718e918f51118a81893185518331862182218db0f".into(),
        };
        assert_eq!(
            purpose(&r),
            "freetunes:report:v1:09fc91ef4b1efd39996e9dd9ece9366cf14d702c0817a4dc4ccc250c9e3f144c"
        );
        check_report(&report_key(&r), &r).unwrap();
    }
}
