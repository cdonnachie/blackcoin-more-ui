# Blackcoin More dashboard

The page the Blackcoin More Umbrel app opens to. Plain Node.js, no npm packages,
no build step.

`server.js` serves the files in `public/` and a small JSON API. The browser never
talks to the node. The calls that change something all come from the page's own
buttons: `stop`, which the Settings tab uses to restart the node with new settings,
and the wallet's actions below.

| Endpoint | Calls |
|---|---|
| `/api/status` | `getblockchaininfo`, `getnetworkinfo`, `getpeerinfo`, `getmempoolinfo`, `getnettotals`, then `getblockheader` for the tip |
| `/api/blocks` | `getblockcount`, `getblockhash`, `getblockheader` |
| `/api/network` | `getdifficulty`, and block counts and stake weight from the chart history |
| `/api/staking` | `getstakinginfo`, `getwalletinfo`, `getbalances`, `reservebalance`, `listtransactions`, `getblockchaininfo`, `listunspent`, and `getblockhash`/`getblockheader` for when the coins matured |
| `/api/wallet` | `listwallets` (and `listwalletdir`, `loadwallet` when none is loaded), `getbalances`, `getwalletinfo`, `listunspent`, `listreceivedbyaddress`, `listtransactions` |
| `/api/wallet/<action>` (POST) | `create`: `createwallet`; `address`: `getnewaddress`; `unlock`: `walletpassphrase`, fully or for staking only; `lock`: `walletlock`; `encrypt`: `encryptwallet`; `passphrase`: `walletpassphrasechange`; `quote`: `fundrawtransaction`; `send`: `sendtoaddress`; `key`: `getaddressinfo`, `listdescriptors true`; `import`: `importdescriptors`; `staking`: `staking` |
| `/api/wallet-backup` (POST) | `getwalletinfo`, `backupwallet` into `TRANSFER_DIR`; the file is sent and removed |
| `/api/wallet-restore` (POST, the file as `application/octet-stream`) | `restorewallet` from the uploaded file in `TRANSFER_DIR`, only while the node has no wallet |
| `/api/charts` | `getblockchaininfo`, then `getblockcount`, `getblockhash` and `getblockheader` for the last 7 days of blocks, read once and kept in memory |
| `/api/events` | `getblockcount` and `getbestblockhash` every 3 seconds; a new tip is passed on to every open page as a server-sent event |
| `/api/settings` | none to read; saving writes `settings.conf` and calls `stop` |
| `/api/connect` | none; the P2P and RPC addresses from the environment |
| `/api/widget/*` | the umbrelOS home-screen widgets, from the cached status and staking readings |

Wallet calls go to `/wallet/<name>`: the wallet named by `WALLET_NAME` (default `main`,
the one the page creates) when it is loaded, or else the first one loaded. Each round is
cached briefly and shared between open tabs.

## What it shows

- A slowly turning globe, which can be dragged, with a line from the node to each peer.
  Each address is placed at the nearest city DB-IP knows, by `geo.js` from a table shipped
  in the image, so no address is sent anywhere. Peers on Tor or a private network are not
  drawn. The map code and data come from the
  [Avian Core dashboard](https://github.com/AvianNetwork/avian-core-ui).
- Synchronisation: percentage, block height against headers, a progress bar.
- Peers in and out, mempool, the latest block's age and the chain's size, and traffic.
- **This node**: whether the wallet stakes, with what weight, how often it can expect a
  reward, and what it earned in 7 days.
- **Network**: the coins staking on the network, the staking difficulty, blocks in 24 hours
  and the average time between them.
- Tabs: Staking (below), the latest eight blocks, Charts (coins staking, difficulty and
  blocks per period over 24 hours or 7 days), the peer list, the Wallet, Connect (the P2P
  address and the RPC host, port, user and password) and Settings.
- When the node is too busy to answer, the last figures stay on screen, dimmed, with the
  time they were taken.

Umbrel's login is in front of the app, so the dashboard has none of its own. The page
sends a strict Content-Security-Policy, loads nothing from outside (Inter and the logo are
bundled), and serves only the files in `public/`. Links to blocks and transactions go to
the chainz.cryptoid.info explorer.

## Staking

Blackcoin is proof of stake: a wallet with mature coins tries, every 16 seconds, to make
the next block with them, and earns a reward when it does. The Staking tab says whether the
wallet is staking and, if not, why, in this order:

1. switched off (`staking false`, or `staking=0` from the Settings page);
2. the node is still syncing;
3. the wallet is encrypted and locked, with a form to unlock it for staking only;
4. staking, with the expected time to a reward;
5. nothing to stake, all of it kept back by the reserve, or coins waiting for their 500
   confirmations (a stake spends the staked coins and pays them back with the reward, so
   after every block they wait again).

An encrypted wallet starts locked after every restart of the node or the app, and the page
does not keep the passphrase, so it has to be unlocked for staking again. Unlocking for
staking only (`walletpassphrase <passphrase> 100000000 true`) lets it stake while sending
still needs the passphrase.

**Since last reward** (or **since coins matured**, before the first) is the wait so far: from
the later of the last reward and the time the longest-held coin reached 500 confirmations,
from `listunspent` and the block header at that height, so restarts do not reset it. Every
16-second slot is a fresh draw, so it is a dry spell, not a countdown. The dashboard also
checks `getstakinginfo` every minute and counts the minutes the wallet was staking at both
ends, kept in `SETTINGS_DIR/staking-time.json`; when the wallet was not staking for part of
the wait (node stopped, wallet locked), the page shows how much of it was spent staking, as
far as it has counted.

Weights come from `getstakinginfo` (in satoshis, shown in BLK). The Network tile and the
charts estimate the network's stake from block difficulties the way the node does
(`GetPoSKernelPS`): difficulty x 2^32 per second, x16 for the 16-second timestamp mask,
x1.1429.

Rewards come from `listtransactions` (the last 5,000 entries): the node condenses each
coinstake into one entry whose amount is the reward, `immature` until it has 500
confirmations and `generate` after; `orphan` is a block that lost to another at the same
height. The amounts are after the development fund's share.

## Settings

Saving writes `$SETTINGS_DIR/settings.conf` and stops the node over RPC. The
[node image](https://github.com/cdonnachie/blackcoin-more-docker) reads `staking`,
`donatetodevfund`, `reservebalance`, `listen`, `maxconnections`, `maxuploadtarget`,
`blocksonly`, `dbcache` and `maxmempool` from that file at each start, ahead of its own lines
and `user.conf` (the first value in the file wins), and starts `blackmored` again after a stop
over RPC.

`donatetodevfund` is Blackcoin More's share of each stake reward for the Blackcoin
development fund, 20% by its own default; the page shows it on the Staking tab and lets it be
set from 0 to 95. The Staking tab's switch calls `staking` at once and writes the setting
too, so a restart keeps it.

Changing settings or the wallet needs a JSON request from the page's own origin and, with
`TRUSTED_PROXY` set, a connection from that proxy. umbrelOS 1.x runs the proxy with the
login on the host, so its requests arrive from the Docker network's gateway (`gateway`);
older versions ran it as the app's `app_proxy` container. Started as root, the server gives
`SETTINGS_DIR` and `TRANSFER_DIR` to `RUN_AS` (default `1000:1000`), because an app update
has Docker create those folders owned by root, and then drops to that user. `TRANSFER_DIR`
must be the same folder as the node sees at `NODE_TRANSFER_DIR` (default the same path);
without it, backup and restore are off. A restore upload is not JSON, so it needs the type
`application/octet-stream`, which a form on another site cannot send.

## The wallet

The node starts with no wallet. The Wallet tab creates a descriptor wallet named `main`,
encrypted from the start if a passphrase is given, and loaded at every start. Then:

- **Balance**, with stake rewards still maturing and unconfirmed amounts when there are any,
  and the progress of a rescan while one runs.
- **Send**: Review builds the transaction with `fundrawtransaction` and shows the fee
  without signing; Send then calls `sendtoaddress`. "Everything" has the node take the fee
  out of the amount. A wallet that is locked, or unlocked for staking only, takes its
  passphrase in the form; it is unlocked fully for the send and then put back as it was, so
  a staking wallet goes on staking.
- **Receive**: a new address with its QR code, drawn in the page by `public/qr.js`.
- **Addresses**, held or not, with what each holds and has maturing.
- **Private key** of one address, for `importprivkey` or Electrum. Descriptor wallets have
  no `dumpprivkey`, so `keys.js` derives it (BIP32) from the wallet's private descriptors
  (`listdescriptors true`), and the server returns it only when its public key is the one
  `getaddressinfo` reports for the address. Behind a warning and a tick box, shown once, and
  cleared from the page after two minutes.
- **Add a private key** from another wallet (WIF, as `dumpprivkey` gives it): imported as
  `combo(<key>)` with `importdescriptors`, then the node rescans the whole chain for its
  coins in the background.
- **Encryption**: encrypt (in place, no restart; the node keeps the old keys and starts a new
  seed for new addresses, so the page asks for a new backup), unlock for staking only or fully
  for 10 minutes, an hour or a day, lock, and change the passphrase.
- **Keeping it**: the keys live only in the wallet's folder in the node's data directory,
  and Umbrel's backups include it. **Download a backup** has the node's `backupwallet` write
  the whole wallet into `TRANSFER_DIR`, a folder the node and the dashboard both mount, and
  sends it to the browser; an unencrypted wallet's backup needs a tick box first.
- **Restore a backup**, beside Create while the node has no wallet: the uploaded file goes
  into `TRANSFER_DIR` and the node's `restorewallet` restores it as `main`. A file the node
  cannot use fails at once with its reason; a good one then catches up with the chain from
  where it was taken, which the page shows until it is done.

Only one wallet change runs at a time, a wrong passphrase costs a second, and a passphrase
or key is passed to the node and dropped: never logged, stored or returned.

## Peers refused

Peers whose user agent is `/Blackcoin:30.x/` run a daemon that follows a separate chain, and
the Blackcoin project has asked operators not to run it. Every 5 seconds the dashboard checks
the node's peers and bans the /24 (IPv6: /48) of any such peer for a year with `setban`, since
its operator runs many nodes in neighbouring addresses. A banned address is never dialled and
is refused inbound, and the ban list outlives restarts; `listbanned` shows it and
`clearbanned` empties it. Onion and I2P peers are disconnected only. Each one is logged.

## A node that is busy

A node verifying blocks holds `cs_main` for long stretches and does not answer while it
does. With a fifteen-second limit on each call, `classifyFetchError` tells a call that
timed out (busy) from one that found nothing listening (starting). Once the server has one
full reading, `/api/status` waits three seconds for a new one and then answers busy with
the old one, so the page shows the last figures, dimmed, with the time they are from.

The node image runs 16 RPC threads instead of 4, so the dashboard and `blackmore-cli` do not
queue behind each other's calls.

## The RPC password on the Connect tab

It is shown, masked until the Show button is pressed, because something configured by
hand needs it, and Umbrel's own Bitcoin app shows its credentials for the same reason. The
app's _Require Umbrel login_ setting is what keeps a browser on the home network from
reading it, and the page says so. Other apps on the same Umbrel reach this server directly
on the Docker network and can read it regardless.

## What has been checked

Run `node --test`. The tests cover the stake-weight estimate and block counts, the wallet's
encryption states (including unlocked for staking only), the address list, the stake
rewards, the home-screen staking item, BIP32 test vector 1 through both descriptor forms, WIF
encoding, the QR code's fixed patterns, a warming-up node, a busy node not called absent, the
cache, a peer's network and the widget number formatting.

On regtest, against Blackcoin More 28.4.2 (the 28.x branch at b9dd25ab): creating an
encrypted wallet, funding it, unlocking for staking (a wrong passphrase refused), the wallet
staking blocks and the rewards listed as maturing then mature, a send whose quoted fee was
the fee paid, from a wallet unlocked for staking only that was still unlocked for staking
afterwards, a key export that another wallet imported to the same address, and a key import
with its rescan.

## Map data

`geo/ip-place.bin.gz` and `public/globe-land.json` are built by `tools/build-geo.js` from
[DB-IP IP to City Lite](https://db-ip.com/db/download/ip-to-city-lite) under
[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), credited on the page as the
licence requires, and [Natural Earth](https://www.naturalearthdata.com) land, public domain.
See the [Avian Core dashboard](https://github.com/AvianNetwork/avian-core-ui) for how to
refresh it.

## The logo

`public/logomark.png` is the application icon from the Blackcoin More source
(`share/pixmaps/bitcoin256.png`), which is released under the MIT licence. The page's gold on
black comes from it.
