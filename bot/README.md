# FreeTunes bot

A small service next to a Freenet node. It does two jobs, each one turned on on its own:

- **MusicBrainz check** (`FT_CHECK=1`): looks the tracks of live releases up on MusicBrainz and files a `copyright`
  report in the reports contract for each track that already exists there. Its reports start with `[AI]`. It only
  reports; it hides nothing.
- **Seeding** (`FT_SEED=1`): fetches the audio and cover chunks of live releases so the node holds a copy. Releases with
  an open copyright report are skipped.

It used to run inside the Radica attester.

## Deploy on CapRover

1. Run a Freenet node as its own app (for example from `scobru/freenet-node`, reachable at `srv-captain--freenet:7509`).
2. CapRover → Apps → create `freetunes-bot`, tick **Has Persistent Data**, persistent directory `/data`.
3. Environment:
   - `FREENET_WS=ws://srv-captain--freenet:7509/v1/contract/command`
   - `FT_CHECK=1` and/or `FT_SEED=1`
   - `MB_USER_AGENT`: MusicBrainz asks for a name and a contact, for example `freetunes-bot/1 (you@example.org)`
4. Deployment: this repository (the `captain-definition` at the root points to `bot/Dockerfile`). No port, no domain.

The first start prints `reports as ante identity <pubkey>`. The key is in `/data/ante.key`: back it up.

### Moving from the Radica attester

Before the first start, copy from the attester's `/data` to this app's `/data`:

- `ante.key`: the same reporter identity, so tracks it already reported are not reported again;
- `freetunes.json`: the releases already looked up and today's lookup count;
- `ft-seed.json`: the chunks already fetched.

Then remove `FT_CHECK` and `FT_SEED` from the attester, so the two jobs run only once.

## Settings

| Variable | Default | |
| --- | --- | --- |
| `FREENET_WS` | `ws://127.0.0.1:7509/v1/contract/command` | the node's client API |
| `DATA_DIR` | `/data` in the image | key and state |
| `FT_CHECK` | off | MusicBrainz check |
| `FT_POLL_MS` | 30 min | between check passes |
| `FT_DAILY_LOOKUPS` / `FT_DAILY_REPORTS` | 300 / 20 | daily caps |
| `MB_USER_AGENT` | `freetunes-bot/1` | sent to MusicBrainz |
| `FT_SEED` | off | seeding |
| `FT_SEED_POLL_MS` | 60 min | between seeding passes |
| `FT_SEED_MAX_MB` | 2048 | stop fetching past this size |
| `FT_SEED_PER_PASS` | 3 | releases per pass |
| `FT_DIRECTORY` / `FT_REPORTS` | the published contracts | instance ids |

## Develop

```bash
npm --prefix ui ci
```

```bash
npm --prefix bot ci
```

```bash
npm --prefix bot test
```

Report proofs come from `ui/src/ante.ts`, the same code the site uses, so a report the bot files is one the site would
accept.
