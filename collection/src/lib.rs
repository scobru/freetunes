//! A collection: a playlist (ordered tracks from any releases) or a label (a curated list of releases), signed by
//! its curator. It holds only references (release instance + parameters + optional track index), never audio.
//! Parameters = owner (a whoiam persona, 32 bytes) || random salt (16 bytes) || app path, like a release.
//! The state is signed by an app key the owner delegated for that app path (see `whoiam-delegation`), carries
//! the delegation, and the message is bound to the full parameters. Last write wins by `ts`; the owner can
//! take it down with a signed tombstone (`deleted: true`, no content).
use freenet_stdlib::prelude::*;
use serde::{Deserialize, Serialize};
use whoiam_delegation::{check as check_cert, verify as verify_sig, Cert};

pub const KINDS: [&str; 2] = ["playlist", "label"];

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Collection {
    pub meta_json: String, // the exact string that was signed
    pub sig: String,       // hex ed25519, by the owner's delegated app key, over `ftp1|<params_hex>|<meta_json>`
    pub cert: Option<Cert>, // the owner's delegation to that key
}

#[derive(Deserialize)]
struct Meta {
    #[serde(default)]
    title: String,
    #[serde(default)]
    kind: String,
    #[serde(default)]
    about: String,
    #[serde(default)]
    items: Vec<Item>,
    #[serde(default)]
    deleted: bool,
    /// Milliseconds since the epoch; a newer one wins.
    ts: u64,
}

#[derive(Deserialize)]
struct Item {
    r: String,         // release instance id (base58)
    p: String,         // release parameters (hex)
    t: Option<u32>,    // track index; none = the whole release
}

type R<T> = Result<T, String>;

const MAX_ITEMS: usize = 500;

fn is_addr(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

fn is_params(s: &str) -> bool {
    s.len() >= 96 && s.len() <= 512 && s.len() % 2 == 0 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_text(s: &str, max: usize) -> bool {
    let n = s.chars().count();
    n >= 1 && n <= max && !s.chars().any(char::is_control)
}

fn check_meta(m: &Meta) -> R<()> {
    if m.deleted {
        return if m.items.is_empty() && m.title.is_empty() { Ok(()) } else { Err("a removed collection carries no content".into()) };
    }
    if !is_text(&m.title, 120) || !KINDS.contains(&m.kind.as_str()) || m.about.chars().count() > 2000 {
        return Err("bad title, kind or about".into());
    }
    if m.items.is_empty() || m.items.len() > MAX_ITEMS {
        return Err("bad item count".into());
    }
    for i in &m.items {
        if !is_addr(&i.r) || !is_params(&i.p) || (m.kind == "label" && i.t.is_some()) || i.t.is_some_and(|t| t >= 50) {
            return Err("bad item".into());
        }
    }
    Ok(())
}

/// The app path at the end of the parameters (after owner and salt).
pub fn app_of(params: &str) -> R<String> {
    let raw = hex::decode(params).map_err(|e| e.to_string())?;
    String::from_utf8(raw.get(48..).ok_or("params too short")?.to_vec()).map_err(|e| e.to_string())
}

fn verify(params: &str, s: &Collection) -> R<()> {
    let app = app_of(params)?; // first: it also checks that params are long enough to slice
    let app_key = check_cert(&params[..64], &app, s.cert.as_ref().ok_or("no delegation")?)?;
    verify_sig(&app_key, format!("ftp1|{params}|{}", s.meta_json).as_bytes(), &s.sig)
}

/// Validate a signed collection; returns its timestamp.
pub fn check(params: &str, s: &Collection) -> R<u64> {
    verify(params, s)?;
    let m: Meta = serde_json::from_str(&s.meta_json).map_err(|e| e.to_string())?;
    check_meta(&m)?;
    Ok(m.ts)
}

/// Last write wins by timestamp; equal timestamps are broken by the metadata text so every node converges.
fn rank(s: &Collection, ts: u64) -> (u64, &str) {
    (ts, s.meta_json.as_str())
}

/// Merge an incoming signed release into the current one (if any). Invalid input is an error.
pub fn merge(params: &str, current: Option<Collection>, incoming: Collection) -> R<Collection> {
    let its = check(params, &incoming)?;
    match current {
        Some(cur) => {
            let cts = check(params, &cur)?;
            Ok(if rank(&incoming, its) > rank(&cur, cts) { incoming } else { cur })
        }
        None => Ok(incoming),
    }
}

/// Timestamp of a state, 0 if it is empty or unreadable.
fn ts_of(state: &[u8]) -> u64 {
    serde_json::from_slice::<Collection>(state)
        .ok()
        .and_then(|s| serde_json::from_str::<Meta>(&s.meta_json).ok())
        .map_or(0, |m| m.ts)
}

/// Delta for a peer that knows the state with timestamp `peer_ts`: the whole collection if ours is newer.
pub fn delta_for(state: &[u8], peer_ts: u64) -> Vec<u8> {
    if ts_of(state) > peer_ts { state.to_vec() } else { Vec::new() }
}

// ---- Freenet glue ----

fn params_hex(p: &Parameters) -> String {
    hex::encode(p.as_ref())
}

fn parse_collection(b: &[u8]) -> Result<Collection, ContractError> {
    serde_json::from_slice(b).map_err(|e| ContractError::Deser(e.to_string()))
}

#[derive(Serialize, Deserialize, Default)]
struct Summary {
    ts: u64,
}

struct Contract;

#[contract]
impl ContractInterface for Contract {
    fn validate_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        _related: RelatedContracts<'static>,
    ) -> Result<ValidateResult, ContractError> {
        let ok = serde_json::from_slice::<Collection>(state.as_ref()).is_ok_and(|s| check(&params_hex(&parameters), &s).is_ok());
        Ok(if ok { ValidateResult::Valid } else { ValidateResult::Invalid })
    }

    fn update_state(
        parameters: Parameters<'static>,
        state: State<'static>,
        data: Vec<UpdateData<'static>>,
    ) -> Result<UpdateModification<'static>, ContractError> {
        let params = params_hex(&parameters);
        let mut cur = if state.as_ref().is_empty() { None } else { Some(parse_collection(state.as_ref())?) };
        for u in data {
            let payloads: Vec<Vec<u8>> = match u {
                UpdateData::State(s) => vec![s.as_ref().to_vec()],
                UpdateData::Delta(d) => vec![d.as_ref().to_vec()],
                UpdateData::StateAndDelta { state, delta } => vec![state.as_ref().to_vec(), delta.as_ref().to_vec()],
                _ => return Err(ContractError::InvalidUpdate),
            };
            for p in payloads.into_iter().filter(|p| !p.is_empty()) { // an empty delta means "nothing newer"
                cur = Some(merge(&params, cur, parse_collection(&p)?).map_err(|_| ContractError::InvalidUpdate)?);
            }
        }
        let out = cur.ok_or(ContractError::InvalidUpdate)?;
        let bytes = serde_json::to_vec(&out).map_err(|e| ContractError::Deser(e.to_string()))?;
        Ok(UpdateModification::valid(State::from(bytes)))
    }

    fn summarize_state(
        _parameters: Parameters<'static>,
        state: State<'static>,
    ) -> Result<StateSummary<'static>, ContractError> {
        let s = serde_json::to_vec(&Summary { ts: ts_of(state.as_ref()) }).map_err(|e| ContractError::Deser(e.to_string()))?;
        Ok(StateSummary::from(s))
    }

    fn get_state_delta(
        _parameters: Parameters<'static>,
        state: State<'static>,
        summary: StateSummary<'static>,
    ) -> Result<StateDelta<'static>, ContractError> {
        // an empty summary (a subscriber that knows nothing yet) means ts 0
        let peer = if summary.as_ref().is_empty() { 0 } else { serde_json::from_slice::<Summary>(summary.as_ref()).unwrap_or_default().ts };
        Ok(StateDelta::from(delta_for(state.as_ref(), peer)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn sk(n: u8) -> SigningKey {
        SigningKey::from_bytes(&[n; 32])
    }
    const APP: &str = "/v1/contract/web/Tunes1/";
    fn params(k: &SigningKey, salt: &str) -> String {
        format!("{}{}{}", hex::encode(k.verifying_key().to_bytes()), salt.repeat(16), hex::encode(APP))
    }
    /// Persona `k` delegates an app key for `app`.
    fn cert(k: &SigningKey, app: &str) -> Cert {
        let app_key = hex::encode(sk(100).verifying_key().to_bytes());
        let (base, challenge) = (format!("http://127.0.0.1:7509{app}"), format!("wd1.{app_key}.n1"));
        let sig = k.sign(&whoiam_delegation::connect_message(k.verifying_key().as_bytes(), &base, &challenge, 1));
        Cert { base, challenge, ts: 1, sig: hex::encode(sig.to_bytes()) }
    }
    /// A release state by persona `k`, signed with its delegated app key.
    fn signed(k: &SigningKey, params: &str, meta: &str) -> Collection {
        let sig = hex::encode(sk(100).sign(format!("ftp1|{params}|{meta}").as_bytes()).to_bytes());
        Collection { meta_json: meta.into(), sig, cert: Some(cert(k, APP)) }
    }
    const RP: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    fn meta(title: &str, ts: u64) -> String {
        format!(r#"{{"title":"{title}","kind":"playlist","ts":{ts},"items":[{{"r":"RelAddr1","p":"{RP}","t":0}},{{"r":"RelAddr2","p":"{RP}"}}]}}"#)
    }

    #[test]
    fn owner_edits_win_when_newer() {
        let k = sk(1);
        let p = params(&k, "aa");
        let v1 = signed(&k, &p, &meta("First EP", 100));
        let v2 = signed(&k, &p, &meta("First EP (remaster)", 200));
        assert_eq!(check(&p, &v1), Ok(100));
        // first write, then a newer edit replaces it
        let cur = merge(&p, None, v1.clone()).unwrap();
        let cur = merge(&p, Some(cur), v2.clone()).unwrap();
        assert_eq!(cur, v2);
        // an older state arriving later (another node, replayed message) does not win, in any order
        assert_eq!(merge(&p, Some(cur.clone()), v1.clone()).unwrap(), v2);
        assert_eq!(merge(&p, Some(v1), v2.clone()).unwrap(), v2);
        // equal timestamps converge on the same winner whichever arrives first
        let a = signed(&k, &p, &meta("A", 300));
        let b = signed(&k, &p, &meta("B", 300));
        assert_eq!(merge(&p, Some(a.clone()), b.clone()).unwrap(), merge(&p, Some(b), a).unwrap());
    }

    #[test]
    fn only_the_owner_can_edit_and_rules_still_apply() {
        let (owner, thief) = (sk(1), sk(2));
        let p = params(&owner, "aa");
        let v1 = signed(&owner, &p, &meta("Mine", 100));
        // someone else signs a newer version: refused
        assert!(merge(&p, Some(v1.clone()), signed(&thief, &p, &meta("Hijacked", 999))).is_err());
        // a signed copy for another release of the same owner is refused
        assert!(merge(&p, Some(v1.clone()), signed(&owner, &params(&owner, "bb"), &meta("Other", 999))).is_err());
        // the rules apply to edits too
        for bad in [
            meta("x", 200).replace("playlist", "mixtape"),
            meta("x", 200).replace(r#""title":"x""#, r#""title":"""#),
            meta("x", 200).replace("RelAddr1", "bad addr!"),
            meta("x", 200).replace(RP, "abcd"),
            meta("x", 200).replace(r#""t":0"#, r#""t":99"#),
            meta("x", 200).replace("playlist", "label"), // a label lists whole releases, not tracks
        ] {
            assert!(merge(&p, Some(v1.clone()), signed(&owner, &p, &bad)).is_err(), "{bad}");
        }
        assert!(check(&p, &signed(&owner, &p, r#"{"title":"x","kind":"label","ts":1,"items":[]}"#)).is_err());
        let label = format!(r#"{{"title":"L","kind":"label","ts":150,"items":[{{"r":"RelAddr1","p":"{RP}"}}]}}"#);
        assert_eq!(check(&p, &signed(&owner, &p, &label)), Ok(150));
        assert!(check("abcd", &v1).is_err()); // params too short
        // no delegation, or a delegation for another app
        assert!(check(&p, &Collection { cert: None, ..v1.clone() }).is_err());
        assert!(check(&p, &Collection { cert: Some(cert(&owner, "/v1/contract/web/Other/")), ..v1.clone() }).is_err());
    }

    #[test]
    fn tombstone_removes_references_and_stays_removed() {
        let k = sk(1);
        let p = params(&k, "aa");
        let live = signed(&k, &p, &meta("EP", 100));
        let gone = signed(&k, &p, r#"{"deleted":true,"ts":200}"#);
        assert_eq!(check(&p, &gone), Ok(200));
        // the tombstone replaces the live release...
        assert_eq!(merge(&p, Some(live.clone()), gone.clone()).unwrap(), gone);
        // ...and an older copy replayed later cannot bring it back, in either order
        assert_eq!(merge(&p, Some(gone.clone()), live).unwrap(), gone);
        // only the owner can take it down
        assert!(check(&p, &signed(&sk(2), &p, r#"{"deleted":true,"ts":300}"#)).is_err());
        // a tombstone must not smuggle content
        assert!(check(&p, &signed(&k, &p, &meta("EP", 300).replace(r#""kind""#, r#""deleted":true,"kind""#))).is_err());
        // the owner may publish again later with a newer state
        let again = signed(&k, &p, &meta("EP again", 400));
        assert_eq!(merge(&p, Some(gone), again.clone()).unwrap(), again);
    }

    #[test]
    fn delta_only_when_newer() {
        let k = sk(1);
        let p = params(&k, "aa");
        let bytes = serde_json::to_vec(&signed(&k, &p, &meta("EP", 500))).unwrap();
        assert_eq!(ts_of(&bytes), 500);
        assert_eq!(delta_for(&bytes, 0), bytes); // a new subscriber gets the collection
        assert_eq!(delta_for(&bytes, 400), bytes); // a peer with an older one gets the newer
        assert!(delta_for(&bytes, 500).is_empty()); // up to date
        assert!(delta_for(&bytes, 600).is_empty()); // the peer is ahead
        assert_eq!(ts_of(b""), 0);
    }
}
