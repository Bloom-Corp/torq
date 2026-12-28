# Patch updates: send only what changed

*   **Author:** Chakravarthi Chintapatla
*   **Status:** Approved to build (the owner, 2026-12-28). PRs 1 to 4 are built and open, and none is merged: #399,
    #400, #401 and #402, a draft that waits for the phone test (PR 4, "Gate"). PR 5 is not built. The owner approved the
    feature and did not answer Open Questions 2 to 5 one by one, so the build uses their proposed answers. Each can
    still be changed.
*   **Date:** 2026-12-28
*   **Depends on:** gzip copies of bundles (#395) and the longer bundle download limit (#398). Both merge before the
    parts that need them, but this work does not wait for them to be released.
*   **Will amend, as each part is built:** [torq.md](torq.md) (Alternative L, Future Improvements, Publish pipeline step
    7, Public endpoints, Admin endpoints, D1 schema, Native verification, JavaScript),
    [react-native.md](react-native.md) and [error-reports.md](error-reports.md) (the banner line),
    [update-assets.md](update-assets.md) (what its upload route stores), and, with PR 5,
    [binary-registration.md](binary-registration.md) (what `register` uploads) and
    [move-to-docker.md](move-to-docker.md) (one more kind of R2 key). AGENTS.md "Rules that protect users" does not
    change: a device still runs a bundle only after every check it makes today.

--------------------------------------------------------------------------------

## Overview

A device that takes an update downloads the whole bundle, even when two lines changed and it already holds the release
before. This design lets it download a **patch**: a small file that, applied to the bundle on the device, gives exactly
the new bundle.

`torq publish` makes the patches on the developer's machine and stores them beside the bundle. The server names one in
its launch answer when it knows the bundle the device holds. The device rebuilds the new bundle in a temporary file and
then runs the same checks as for a full download: the signed size, the signed SHA-256, the Hermes bytecode version and
the assets. If anything goes wrong with the patch, the device downloads the full bundle, and it never tries a patch for
that release again.

A patch is only a cheaper way to get the bytes. It is never trusted, so it is not signed and adds no key.

### Terms

*   **Base:** the bundle a patch starts from. The device must hold these exact bytes.
*   **Target:** the bundle the patch produces. Its size and SHA-256 are in the release's signed manifest.
*   **Banner:** the line `globalThis.__torqUpdateId="<release id>"` that publish puts before the app's code.
*   **TQP1:** the patch file format of this design.
*   **Embedded bundle:** the JavaScript inside the store build.
*   **Compile base:** a bundle given to `hermesc` with `-base-bytecode` while it compiles the target. This design does
    **not** use one. Section 2 says why.

### How to read the numbers

**Measured** numbers come from prototypes outside the repository, run on an Apple silicon Mac on 2026-12-28.
**Estimated** numbers say so. The test app is a React Native 0.89 and Expo 59 bundle with real libraries and 120
generated screens. It was compiled with the CLI's own `compileBytecode` and `rnPublishFlags`, with a new banner for
each release. The app code is synthetic, so real apps will differ. **No phone was measured.** Every table says how its
bundles were compiled.

## The Problem

A React Native release is about 3 MB of Hermes bytecode. Every device downloads all of it for every release. All
numbers are measured bytes. The last column is what this design ships: today's compile with the new banner of section 2.

| Release | Full bundle | Full, gzip -9 | Patch, today's compile | **Patch, this design** |
|---|---|---|---|---|
| Two-line fix | 2,981,124 | 1,161,371 | 105,370 | **18,808** |
| One new screen | 2,983,496 | 1,161,618 | 196,048 | **199,031** |
| One new screen and one new package | 3,010,144 | 1,177,548 | 342,502 | **341,158** |
| 15 screens edited | 3,012,868 | 1,178,026 | 204,262 | **202,296** |
| Four releases behind (all of the above) | 3,012,868 | 1,178,026 | 355,033 | **351,431** |

The random release id moves small patches. Over 12 pairs of ids, the two-line fix was 10 to 19 KB with the new banner,
and over 6 pairs it was 70 to 143 KB with today's.

**What each step is worth.** The owner can stop after any of them. Times are estimates: the bytes at 5 Mbps.

| Step | Two-line fix | New screen | Screen and package | Risk |
|---|---|---|---|---|
| Today | 2.98 MB, 4.8 s | 2.98 MB, 4.8 s | 3.01 MB, 4.8 s | |
| Gzip copies (being built) | 1.16 MB, 1.9 s | 1.16 MB, 1.9 s | 1.18 MB, 1.9 s | Low |
| **Patches (this design)** | 19 KB, under 0.1 s | 199 KB, 0.3 s | 341 KB, 0.5 s | New native code on the update path |
| With a compile base (left out) | 11 KB, under 0.1 s | 30 KB, under 0.1 s | 71 KB, 0.1 s | New bytecode every release |

An earlier test ran the real iOS download code on a Mac over a slowed link. At 5 Mbps the full bundle took 4.9 s, its
gzip copy 2.2 s and a 24 KB patch 0.27 s. At 50 Mbps the patch took 0.27 s against 0.59 s for the raw bundle.

The gain is real but limited. Downloads run in the background for the next launch, so people notice it as 0.8 to 1.1 MB
less mobile data per release, a shorter wait with `waitOnLaunch`, and updates that arrive before a short session ends.
R2 does not charge for downloads, so a Cloudflare owner saves no money. A Docker owner saves bandwidth. NitroUI bundles
are often small (one measured at 55 KB, 30 KB with gzip), and those gain nothing.

## Goals

1.  A device that runs one of the up to five releases publish chose as bases, with no other release staged, downloads
    at most half of the gzip copy's bytes. The ordinary releases in the table above all meet this.
2.  A device runs only bytes that pass every check of today's full download. A hostile server or CDN gains nothing.
3.  A patch never stops an update and never counts against the release. When it fails with an error, the full bundle
    follows in the same check. When the app dies during it, the full bundle follows at the next check. Either way, the
    device tries a patch only once for each release.
4.  A launch costs the server nothing extra: no more requests, D1 rows read, D1 writes or R2 reads.
5.  Old SDKs, old servers and old CLIs keep working in every combination.
6.  The owner can see how often patches work and why they fail, and can turn them off for the whole project without a
    deploy or a store build.

## Non-Goals

*   **Changing how releases are compiled**, apart from the banner line. Section 2 says why.
*   **Patches for asset files.** Images and fonts are already stored once by hash and mostly compressed.
*   **Patches made on the server or on demand.** Alternative H says why.
*   **Resuming a cut-off download.** Patches are small, and it is a separate change for full bundles.
*   **Fewer bytes for small NitroUI bundles.** The code is shared and works for NitroUI, but the size rule in section 3
    skips them.
*   **Patches between framework ids.** An update never crosses them.

## Open Questions

The owner settled 1 on 2026-12-28. The plan below uses the proposed answers to 2 to 5, which the owner can still
change. A different answer changes only the parts named here.

1.  **Is it worth building at all, after gzip?** Yes (the owner, 2026-12-28), without waiting for gzip copies to be
    live.
2.  **Do we leave the compile base out?** Proposed: yes. If the owner wants it, it needs its own design (section 2).
3.  **Do new installs get patches too?** Proposed: yes, in two halves. The device half ships in PR 4, because a store
    build without it can never get it. The server and CLI half is PR 5, which starts when PR 4 has run for two weeks
    within the limits of "What would make us stop". Without it, drop the embedded parts of PRs 4 and 5.
4.  **How many bases?** Proposed: up to five, chosen by the devices that hold them. It is one constant.
5.  **Are objects ever deleted?** Proposed: no, as today. Section 4 gives the cost.
6.  **How slow is the decoder on an old Android phone?** Not known. Only a phone can answer it. PR 4 does not merge
    until one has.

## Critical User Journeys (CUJs)

### CUJ 1: A two-line fix
*   **Given:** v12 is live and most devices run it. The app's SDK supports patches.
*   **When:** the developer runs `torq publish`.
*   **Then:** publish prints `ios: Patches: 5 stored, 19 KB to 351 KB (full bundle 1.2 MB with gzip), for 96% of the
    devices on an update yesterday and today`. A device on v12 downloads about 19 KB, checks the result and runs v13 at
    the next launch.

### CUJ 2: The patch does not work
*   **Given:** a device whose v12 file was damaged on disk, or a server that sends a broken patch.
*   **When:** it checks for updates.
*   **Then:** it downloads the full v13 in the same check and stages it. The release has no failure. The owner sees one
    `patch:base` or `patch:hash` in the numbers.

### CUJ 3: The app dies during a patch
*   **Given:** a decoder bug ends the app, or the person closes it while the patch is applied.
*   **When:** the app starts again and checks for updates.
*   **Then:** the device sees that it already tried a patch for v13, asks for no patch and downloads the full v13. The
    owner sees one `patch:died`. The release that runs is not affected.

### CUJ 4: A device far behind
*   **Given:** a device on v3 while v13 is live, and few devices still run v3.
*   **When:** it checks for updates.
*   **Then:** the answer has no patch, and it downloads the full bundle, as today.

### CUJ 5: An old piece
*   **Given:** an old SDK, or an old server, or an old CLI.
*   **When:** the others are new.
*   **Then:** updates arrive as full bundles, with no error. `torq publish` against an old server prints one line that
    says patches need `torq deploy`.

### CUJ 6: Turning it off
*   **Given:** the owner sees many `patch:format` results on Android.
*   **When:** they run `torq patches off --platform android`.
*   **Then:** from the next launch, no answer names a patch on Android. Publishes from CI or a teammate's checkout store
    none either, even one that was already running. `torq patches on` lets the next publish make them again.

--------------------------------------------------------------------------------

## Technical Plan

```
 developer's machine                      Torq server (D1 + R2)                device (holds v12)
 ───────────────────                      ─────────────────────                ──────────────────
 torq publish v13
  compile, sign manifest, store assets
  choose bases, check each ── GET bundle ▶
  make patches base → v13
  upload patches ─────────── PUT asset ──▶ R2 <sha of patch>
  create release ─────────── POST ───────▶ releases row + `patches`
                                                                   ◀── launch, currentUpdateId = v12
                                           v13's `patches` has an
                                           entry for v12
                                           signed answer + `patch` ──▶ 1 check answer and manifest
                                                                       2 tried before? then no patch
                                                                       3 note the try in state.json
                                                                       4 hash v12's file = base?
                                                       ◀── GET patch ─ 5 download, capped and hashed
                                                                       6 rebuild; size and SHA-256; sync
                                                                       7 bytecode, assets, fonts; stage
                                             any failure of 2 to 6: GET the full bundle, as today
```

### Decisions

| # | Decision | Reason |
|---|---|---|
| D1 | bsdiff's method, in one raw-deflate stream (TQP1) | Small, and it needs no library on either platform |
| D2 | The decoder is about 100 lines each of Swift and Kotlin | Both systems have inflate and SHA-256; no C to ship |
| D3 | The CLI makes patches at publish, within 60 s | A free Worker has 10 ms of CPU; one diff takes at least 0.5 s |
| D4 | The bases are the releases that devices hold | A list of the newest releases misses the one most devices run |
| D5 | The patch is named in the signed answer, not in the manifest | A release's signed facts do not change |
| D6 | The code that writes a download today writes the rebuilt file | Same cap, hash and sync, so no trust is needed |
| D7 | One try per release, noted on disk before it starts | A crash or a slow patch can happen only once |
| D8 | The banner's id becomes text no other string can share | A small fix's patch is 10 to 19 KB, not 70 to 143 KB |
| D9 | No compile base | It saves about 0.3 s per update and changes the bytecode of every release |
| D10 | The off switch is on the server | A file in one checkout does not stop CI or a teammate |
| D11 | `downloaded` carries the patch's result as its reason | No new event, table or write |

### 1. The format

**TQP1** is bsdiff's method with a simpler container. All numbers are little-endian.

```
bytes 0-3   "TQP1"
bytes 4-7   u32  size of the target
bytes 8-    one raw deflate stream (RFC 1951), which inflates to steps:
              i32 seek     move the place in the base by this much, before reading
              u32 add      bytes to rebuild: next `add` bytes of the stream + the same bytes of the base (mod 256)
              u32 copy     bytes to take from the stream as they are
              `add` bytes, then `copy` bytes
```

Once a store build ships, the format is frozen. So this is the whole decoder:

```
left = the SIGNED size of the target; refuse when bytes 0-3 are not "TQP1" or bytes 4-7 are not `left`
at = 0; steps = 0
while left > 0:
  read seek, add, copy                              (every read: refuse if the stream ends or cannot be inflated)
  steps += 1; at += seek                            (64-bit)
  refuse if steps > size / 16 + 1024
  refuse if add + copy == 0 or add + copy > left
  refuse if at < 0 or at + add > base size
  read `add` bytes d; write d[i] + base[at + i] mod 256; at += add
  read `copy` bytes; write them
  left -= add + copy
stop. Whatever follows in the stream or the file is not read.
```

*   The place in the base is checked for every step, also when `add` is 0. An encoder writes `seek` 0 for such a step.
*   Classic bsdiff may read past the ends of the base and take zeros there. TQP1 does not: the encoder ends `add` at the
    base's end.
*   A step that writes nothing is not allowed. The encoder drops it and puts its move in the next step's `seek`.

**A worked example.** Base: `release v12 is live`. Target: `v13 is live, release it` (23 bytes). Two steps: seek 8, add
11, copy 2; then seek -19, add 8, copy 2. The first inflates to `08000000 0b000000 02000000`, the differences
`00 00 01` and eight zeros, and `, `. The patch is 36 bytes:

```
54 51 50 31 17 00 00 00 e3 60 60 60 e0 06 62 26 06 10 60 64 80 02 1d 85 b7 ff ff ff e7 80 4b 40 40 66 09 00
```

Both prototype decoders rebuild the target from it. It is the first test vector.

**The encoder.** The method is fixed here so that PR 2 gets the sizes above. Sort the base's suffixes (Larsson and
Sadakane, as bsdiff 4.3 does). Walk the target and look for the longest match. Leave the current alignment only when a
match beats it by more than 8 bytes. Then grow each region forwards and backwards while at least half of its bytes
agree. Deflate the steps with zlib level 9. A different encoder is allowed later, because a decoder does not care.

**What was compared** (measured, bytes). Every bundle is today's compile with the new banner.

| Release | bsdiff, bzip2 | **TQP1** | TQP1 with xz | zstd `--patch-from` | gzip, no patch |
|---|---|---|---|---|---|
| Two-line fix | 13,311 | **18,808** | 20,028 | 61,715 | 1,161,371 |
| One new screen | 190,572 | **199,031** | 165,184 | 258,759 | 1,161,618 |
| One new screen and one new package | 338,178 | **341,158** | 278,368 | 397,312 | 1,177,548 |
| 15 screens edited | 194,399 | **202,296** | 166,164 | 289,887 | 1,178,026 |
| Four releases behind | 349,008 | **351,431** | 286,048 | 401,054 | 1,178,026 |

zstd ran at level 22. For the last full bundle with today's banner, compressed alone, zstd 19 gives 1,022,938
bytes, brotli 945,860 and xz 907,668.

TQP1 patches are 2 to 9 KB larger than classic bsdiff's. That buys a decoder with no third-party code. "Alternatives
Considered" has each rejected format. A fourth number per step for bytes that did not change at all, so that Kotlin
could copy them without a loop, was tried too. Only 8% to 50% of the bytes are in long unchanged runs, and patches grew
by up to 10%, so it is left out.

**Licence.** bsdiff is Colin Percival's, under BSD-2-Clause. The CLI's encoder is our own TypeScript, written from the
published method, and keeps his notice because it follows his code closely. The notice also goes in the CLI's
third-party list. The decoders use only Apple's Compression and CryptoKit, and Java's `Inflater` and `MessageDigest`.

### 2. What publish compiles

**The banner changes.** Every release has a new random id in its banner. `hermesc` packs strings so that they overlap,
so a new id can move the whole string table. An id that no other string can overlap fixes it:

```js
globalThis.__torqUpdateId="\u0001<release id>\u0002".slice(1,-1);
```

| Measured over several pairs of ids | Today's banner | New banner |
|---|---|---|
| The same code published twice | 75 to 133 KB | 3 to 5 KB |
| Two-line fix | 70 to 143 KB | 10 to 19 KB |

The value the app reads is the same, and it stays one line, so source maps keep their line offset. The bundle grows by
12 to 36 bytes. It does not help when a release adds modules (199 KB for a new screen), because their strings move the
table again. `torq binaries register` and `torq sim check` compare the app's code or a compile without a banner, so
neither is affected.

**`-base-bytecode` is left out.** `hermesc` can take an older bundle and keep its string table and layout. This fixes
the added modules too. Measured patch bytes, all for the same series of releases, which adds screens and a package
after the compile base:

| Compile base | Two-line fix | New screen | Screen and package | 15 screens edited | Four behind |
|---|---|---|---|---|---|
| **None (this design)** | 18,808 | 199,031 | 341,158 | 202,296 | 351,431 |
| The release before (today's banner) | 12,679 | 32,877 | 71,013 | 17,691 | 75,091 |
| One fixed release, the first (today's banner) | 12,679 | 29,012 | 71,549 | 20,913 | 71,792 |
| The iOS store bundle (new banner) | 10,591 | 29,838 | 70,687 | 21,082 | 71,404 |
| The Android store bundle (new banner) | 10,589 | 29,839 | 70,687 | 21,080 | 71,398 |

What it does to the bytes that ship, measured with an earlier release as the compile base:

| Question | Answer |
|---|---|
| Size | The new bundle is 0.1% to 0.2% larger: 3,018,268 against 3,012,832 bytes |
| Source maps | Identical to the ones without it |
| Startup, on a Mac | No difference in instructions (210.0 million), CPU (16.7 and 16.6 ms) or memory (11.9 MB) |
| Old text | It copies the compile base's **whole** string table. Text removed from the source stays in the bundle |
| Growth over 15 releases | 13.9 KB when each builds on the one before; 2.5 KB with one fixed compile base |
| A bad file | `hermesc` refuses a wrong version or a cut-off file, but **crashed** on one with damaged strings |
| A release without it, next to one with it | A normal release. The patch between the two is 243 to 346 KB |

The startup test ran in release Hermes, not on a phone and not with a cold disk cache.

A compile base makes the patches for new screens 5 to 7 times smaller. The design still leaves it out:

*   **The gain is small.** It takes a new screen from 199 KB to 30 KB, about 0.3 s at 5 Mbps in a background download.
    Patches alone already save 70% to 98% of the gzip copy.
*   **It is the riskiest part.** It changes the shipped bytecode of every release, also on devices that never use a
    patch, through an option Hermes barely documents.
*   **It keeps removed text.** A key that someone published by mistake and removed would be copied into later releases.
    Choosing the oldest registered store build does not help. `torq build` registers a build before it is uploaded, so
    that build may never have reached the public, and its text may not be public either.
*   **It changes the order of publish.** The compile base must be known before `hermesc` runs. For NitroUI, the
    framework id is known only after the split, inside the build, and `--require-check` compiles before it
    makes any request.
*   **Its effect on cold start is not known on a phone**, where a small change is hard to measure.

If PR 2 shows that real apps get patches near half of the gzip size, a compile base gets its own design. That design
should start from **one fixed, already signed release** per framework id: it needs no upload and no new signature, and
its patches were as small as with the store bundle. It must also say how an owner retires a base that holds a secret.

### 3. Which bases get patches

**Releases: up to five, chosen by the devices that hold them.** Publish reads the newest 100 releases of the channel,
keeps those with the new release's framework id and takes, in this order and without repeats:

1.  the newest enabled release at 100%, which most devices run or are about to run;
2.  the newest enabled release, which may be part way through a rollout;
3.  the releases with the most active devices yesterday and today, whatever their state. Devices still hold stopped
    releases, and experiment arms are published stopped.

A plain "newest five" is wrong for Torq. A busy week of small releases, or a slow rollout, leaves most devices on the
sixth. Publish already reads these device counts for its own checks. Launches are not authenticated, so the counts can
be forged. The worst result is a poor choice of bases. When the counts cannot be read, publish takes the newest five.
It prints the share of active devices that the bases cover.

For each base, publish checks the manifest's signature with the developer's own public keys, downloads the bundle, stops
at the signed size and checks the SHA-256. A base that fails is skipped with a note.

**When a patch is kept.** It is at most half of the target's gzip size **and** saves at least 32 KB against it. This
skips small NitroUI bundles. Bundles over 16 MB get no patches, because a diff's time and memory grow with the size:

| Measured, one diff | Time | Memory | Patch | Full, gzip |
|---|---|---|---|---|
| 3 MB bundle | 0.5 to 1.4 s | 130 MB | see the first table | 1.2 MB |
| 8.5 MB | 2.4 to 2.9 s | 340 MB | 668,374 | 3,024,897 |
| 14.1 MB | 5.9 s | 490 MB | 1,022,735 | 4,858,696 |
| 20.9 MB | 13.7 s | 700 MB | | |

The device may have a lower limit than 16 MB. PR 4's phone test sets it, and lowers the CLI's limit to match.

Expo makes patches ahead of time only from the second newest update, and makes others on demand on its servers. Torq
has no server that can do that.

**The embedded bundle** (PR 5). A new install holds no release, only the bundle in its store build, so its first update
is the full bundle. A patch from it is smaller too, with no compile base (measured, bytes):

| Store build | Same code | Two-line fix | Two new screens and a package |
|---|---|---|---|
| iOS, which keeps debug information (3,731,337 bytes) | 240,452 | 238,701 | 478,656 |
| Android (2,980,980 bytes) | 111,006 | 113,804 | 348,736 |

The build must be **registered**, because nobody else knows its bytes. It may come from another machine, another commit
or other flags, and compiling the same source again may not give the same file. `torq binaries register` and
`torq build` already read the bundle out of the exact file for the store and record its SHA-256 per version and
channel. PR 5 makes them upload the bundle as well.

*   The upload needs no signing key. A patch from a wrong base is harmless: no device can use it. A failed upload is a
    warning, and the registration stands. Registering the build again adds the bundle.
*   It is stored under `embedded/<sha256>`, not beside the public bundles, and only a console token can read it. A
    registered build may never have been released, or may be for testers, so its code must not become public.
*   Publish makes patches only from builds that a device has launched, and at most the newest three for the framework id
    and channel. A patch and the public new bundle together reveal parts of the base. A launch can be forged, so this
    rule only avoids useless patches and accidents. It is not protection for a secret build: use `--no-patches` there.

### 4. Where patches are made and kept

**When.** Publish makes the patches after every platform's assets and manifests are stored and signed, and before it
creates the first release. A fix must never wait long for a patch, so there are limits:

*   60 s for all platforms together, 20 s for one request and 20 s for one diff. A diff has its own limit because
    bsdiff's search is quadratic on two files that end in the same long run of bytes.
*   Diffs run one at a time in a child process, which publish can end. It takes the bases in the order of section 3,
    one platform after the other in turn. A child that a signal from elsewhere killed is started once more: Bun 1.4.5
    sometimes crashes as it starts.
*   When the time runs out, or a step fails, publish prints a note and goes on with the patches it has.
*   Before it uploads a patch, publish applies it and compares the result with the target.

Publish makes none, and says so in one line, with `--no-patches`, on a server that is too old or does not answer the
health check, without a console token, or when patches are off on the server.

**Stored** under their own SHA-256, at the same root keys as bundles and assets, through the console's existing
`PUT /v1/dash/assets/<sha256>`. That route already checks the hash, the size limit and the token's `release.upload`
right. Devices read them with the existing `GET /v1/bundles/<sha256>`.

**Recorded** in one new nullable column, `releases.patches`. It is a JSON object with at most eight entries, keyed by
what the device says it holds: a release's id, or `build:` and a store build's version.

```json
{
  "<release id of v12>": { "base": "<sha256 of v12's bundle>", "sha256": "<sha256 of the patch>", "size": 18808 },
  "build:2.1/45": { "base": "<sha256 of that build's bundle>", "sha256": "<sha256 of the patch>", "size": 113804 }
}
```

The CLI sends it as a new form field, `patches`, with the release. The server checks its shape and stores it in the same
insert, so a release and its patches appear together. A field with a bad shape is stored as null, and the release is
still created. The API gives back `patchCount`, never the text, and the CLI prints a note when the count is not what it
sent. The manifest does not name patches: it states what a release *is*, and old parsers refuse fields they do not know.

**Pruning.** Torq never deletes a bundle, and patches follow the same rule. Five patches with the sizes of the first
table add about 1 to 1.3 MB per release and platform (estimate), to the 4.2 MB of the bundle and its gzip copy. That
is about 30% more. R2's free 10 GB hold about 1,800 such releases, against 2,400 without patches. Turning patches off
leaves the files. If bundles are ever pruned, a patch may go when its release goes, and at any time before that: a
missing patch gives a 404 and the full bundle. The pruning must also delete the object's row in `asset_objects`, or a
later upload of the same bytes would be skipped.

**`torq move`** copies the new column with the database and checks every root key against its hash, and the bundle route
already works in moving mode. PRs 1 to 4 need no change, and a test covers it. PR 5 adds the `embedded/` keys to the
list of kinds that `move-objects.ts` knows.

### 5. How the server offers a patch

The device already says what it holds. `currentUpdateId` is the release it has staged, or else the one it is set to
run, or null for the embedded bundle. `binaryVersion` names the store build. The holder's key is therefore:

```
key = currentUpdateId                 when it is not null
      "build:" + binaryVersion        when it is null
```

The launch handler reads the candidate releases in one query today (`NEWER_CANDIDATES_SQL`), and the release that the
device holds in a second one. Only the first gets one more output column, whose parameter is bound first. The second
does not change, because a device never downloads the release it already holds:

```sql
IIF(json_valid(patches), json_extract(patches, ?), NULL)    -- bound to $."<key>"
```

So D1 returns only the matching entry, not up to 20 lists. When the chosen release has one, the answer gets:

```json
"patch": { "sha256": "<sha256 of the patch>", "base": "<sha256 of the base>", "size": 18808 }
```

Tried in Bun's SQLite, not in D1: the query keeps its index, bad JSON gives null, and 20 rows with eight entries each
took about 18 µs more. A version with a quote, a backslash or a control character has no key and is never put in the
path: some of those make SQLite fail the whole query with "bad JSON path". An unreadable entry means no patch, never an
error.

There is no address in the offer. The device builds it from the server address inside the store build and the hash, as
it does for assets, so an answer cannot send it to another host.

The answer keeps `manifest`, `signature` and `bundleUrl` as they are. In protocol v2 the server signs the whole answer
text, so the patch is **inside the signed answer** and a CDN cannot change it. It is also safe without that signature:
the field can only make a device fetch some bytes and throw them away. What the device runs is still named by the
manifest that the developer signed. A device that does not know the field does what it does today.

### 6. What the device does

The order is fixed. "The attempt" is steps 3 to 7. The process-wide download lock and the release's `fetching` mark are
held from the end of step 1 until the check is over, so the assets already stored are not swept between the patch and
the full bundle.

1.  **Check the offer.** The answer's signature, then the manifest: it parses, a trusted key signed it, and its app,
    platform, channel, framework id and framework match this binary. A release that failed here before is refused. This
    is today's code.
2.  **Decide whether to try.** No attempt, and today's full download, when:
    *   the offer is missing or not well formed in JavaScript (64 lowercase hex characters twice, a whole number of at
        least 9);
    *   `state.json` says that a patch was already tried for this release;
    *   the signed bundle is over the device's size limit. This is not a try and gives no reason, so an app with a large
        bundle does not look broken;
    *   the running release is not confirmed yet. If the app died now, that would count against the running release;
    *   another release is staged. A JavaScript reload during the attempt would start it, and if the app then died, that
        would count against it. The download lock is held, so nothing else can be staged during the attempt.
3.  **Note the try.** Save `patch: { id: <release id>, reason: "patch:died" }` in `state.json`. If it cannot be saved,
    do not try: the result is `patch:storage`. Old SDKs ignore the field.
4.  **Check the base, before any request.** The offered size is at most half the signed bundle size. The held file is
    the current release's, else the embedded bundle. This is what `currentUpdateId` named, because nothing is staged.
    Its SHA-256, computed now, equals `base`. A record from an earlier
    launch is not enough, because the file may have been damaged since. On Android the embedded bundle is inside the
    APK, so it is copied to a temporary file while it is hashed.
5.  **Download the patch** to `updates/.tmp-<uuid>` with the existing `downloadToTemporary`, with the patch's own size
    and SHA-256.
6.  **Rebuild.** The decoder is a source of bytes, like a network response. The existing `downloadToTemporary` reads it
    into a second `.tmp-<uuid>` file, with the **signed** size and SHA-256. So the size cap, the hash, the complete
    writes, the sync to disk and the cleanup are the ones that a full download has. The decoder reads the base from the
    file opened in step 4.
7.  **Delete** the patch and any copy of the base.
8.  **Stage.** The existing `stageFile`: the Hermes bytecode version, the asset list and every file it needs, and the
    fonts. Then rename, set pending and clear the `patch` field, to run at the next launch.

**When steps 3 to 7 fail**, in any way, the device deletes the attempt's temporary files, saves the reason over
`patch:died` and downloads the full bundle, in the same native call. "In any way" includes every exception, and running
out of memory on Android, because JavaScript treats an exception from a native method as a failed check and would not
ask for the full bundle. A failure in `stageFile` is about the release, not the patch, because the bytes are already
proven to be the signed ones. It is recorded as today, and no second download follows.

**When the app dies in steps 4 to 7**, nothing runs after it. The next launch deletes the temporary files, as today, and
the next check finds the note and goes straight to the full bundle. The bundle that runs is never touched.

**A failed patch never says anything about the release.** It calls neither `rejectHash` nor `fail`, and does not touch
`rejected` or `failed`. Only the full bundle's result does.

**Why one try per release.** A patch that failed will most likely fail again, and each try costs data and time. After a
bad network it might work the second time, but then the full bundle, in the same check, usually fails too, and the next
check takes the full bundle. That is a cost of up to 1.2 MB once, for a rule with no counter and no way to loop.

*   *Time.** The attempt has 15 s in all, for the network and the decoder. It is a constant in the native code. On
    Android the patch's request runs on its own thread, because a blocked read could otherwise hold the attempt past the
    limit. The full download then has the rest of its own limit (600 s, with 30 s without data, on the download-limit
    branch). With `waitOnLaunch`, whose cap is 10 s, a patch that stalls can use up the whole wait. The app then starts
    on the code it has, and the release runs one launch later, although the full bundle alone might have arrived in
    time. This can happen once per release. An owner who cannot accept it for an urgent release publishes it with
    `--no-patches`.

**Which code calls it.** A new native method:

```ts
downloadUpdatePatched?(manifest: string, signature: string, url: string, frameworkId: string, deadlineMs: number,
  patchSha256: string, patchBase: string, patchSize: number): Promise<string>
```

It gives the same answers as `downloadUpdate`. JavaScript calls it only when the binary has it. JavaScript from a newer
release can run on an older binary, so the check is made each time, as for `downloadUpdate`.

### 7. Untrusted patches

A patch comes from a server or a CDN that may be hostile. These rules hold in both decoders:

| Attack | Rule |
|---|---|
| A huge download | Stop past the offered size, which is at most half of the signed bundle size |
| A decompression bomb | Output stops at the **signed** size. The file's own size field must equal it |
| Steps that write nothing | Every step writes at least one byte. A bomb of empty steps ended at the first one |
| Millions of tiny steps | At most `size / 16 + 1,024` steps |
| A stream that ends early, or gives no more bytes | Refused at once. Neither decoder waits or loops |
| Reading outside the base | 64-bit sums, checked before every read: `0 <= at` and `at + add <= base size` |
| Overflowing numbers | `add` and `copy` are unsigned and their sum is checked against what is left to write |
| A size from JavaScript that is not a whole number, or is too large | Clamped and checked before it is converted |
| Memory | Four 64 KB buffers and the inflater's 32 KB window. No size in the file sets an allocation |
| Time | 15 s for the attempt, checked for every buffer |
| Wrong but well-formed output | The SHA-256 differs from the signed one |

In Swift, an index or a sum out of range ends the app. So the decoder checks first, adds bytes with the wrapping
operator, and does its sums in `Int64`.

Measured, on both prototype decoders with the final rules (all but the time limit, which the prototypes lack):

*   18 hostile files, one or more for each file-format row: no wrong output was accepted. Each was refused where the
    rules say, or accepted with the right bytes when only the bytes after the last step were wrong.
*   20,000 copies of a small patch with random damage, on each decoder: no wrong output was accepted.
*   The two decoders can give different answers for a stream that is damaged after its last needed byte, because Apple's
    inflater and Java's look ahead by different amounts. One may refuse a file from which the other rebuilds the right
    bytes. This does not matter in use: the patch's own SHA-256 is checked before the decoder starts. The shared test
    files assert the named cases and "never wrong bytes".

So the most a hostile server gains is one extra request, half a bundle of data and 15 s, once per release. It can
already waste more by sending a wrong full bundle.

### 8. Old and new versions together

| Old piece | What happens |
|---|---|
| SDK in the store build | It ignores `patch` and gets full bundles. Patches need a new store build |
| JavaScript in an update, on a new binary | It does not read `patch`: full bundle |
| New JavaScript, old binary | The method is missing: full bundle |
| Server | The CLI sees its schema number, skips patches and prints one note. `torq patches` says to run `torq deploy` |
| CLI | It sends no `patches`. Its releases are full downloads, and can still be bases for later ones |
| Server rolled back later | The old code does not read the column. `patch` reasons count as `other` |
| Protocol v1 answers (unsigned) | The field works the same, since it is not trusted |

A release published by an old CLI has the old banner, so a small fix's patch from it can be about 0.1 MB larger
(estimate). For React Native, a new SDK version changes the fingerprint, as always.

### 9. With the rest of Torq

*   **Gzip copies.** They remain the full download, and the fallback. A patch is already compressed, so it gets no gzip
    copy. On a device that accepts gzip, the server first looks for a copy and misses, then reads the patch. That is
    two R2 reads, the same as a bundle with a gzip copy (as that branch stands today).
*   **The download limit.** Every binary that can apply a patch also has the longer limit, because that change ships
    first.
*   **Rollouts and ramps.** Unchanged. The server picks the release first, and the patch comes with it.
*   **Experiments.** Unchanged. Arms are ordinary releases and get patches. A device that moves to an older arm has no
    patch for that direction and gets the full bundle.
*   **Rollback.** A device sent back to an older release gets its full bundle, because patches only go forward.
    Rolling back to the embedded bundle downloads nothing.
*   **Assets.** Unchanged. They are fetched before the bundle, patched or not.
*   **Simulators.** `torq sim check` serves full bundles from its local server, so a check still tests the whole path
    that every device can fall back to. The e2e harness tests patches.
*   **Blocked bytes.** Publish refuses the bytes of a stopped release that devices failed. The rule reads the bundle's
    hash and does not change.

### 10. What it costs

**Cloudflare, free plan:**

| | Today, with gzip copies | With patches |
|---|---|---|
| Worker requests per device and release | 1 launch, 1 bundle | The same; 1 more when a patch fails |
| D1 rows read per launch | as today | The same rows, by the same index |
| D1 writes per device | as today | The same: a device's `downloaded` event updates one row either way |
| Worker CPU per launch | as today | One small JSON parse (estimate: well under 0.1 ms) |
| R2 reads per download | 2 | 2 |
| R2 writes per publish and platform | About 9 for 3 MB (bundle, 6 gzip pieces and the copy, source map) and new assets | Up to 5 more; 8 with PR 5 |
| D1 per publish and platform | as today | 2 rows read and 1 written per patch, and one more read of the counts |
| Requests per publish and platform | as today | Up to 5 base downloads and 5 patch uploads more |
| Rows in `stats` | as today | Up to 11 more per release and day, one for each reason seen |

R2's free plan has 1,000,000 writes a month and D1's 100,000 written rows a day.

A publish of a 3 MB bundle takes about 5 to 15 s longer per platform (estimate: five diffs of 0.5 to 1.4 s, five
downloads and five uploads). Measured with PR 2, on a Mac with 50 ms a request: 5 to 12 s for one platform and 12 to
15 s for two. At 16 MB a diff takes about 8 s and 500 MB (estimate, from 7 to 8 s and 440 MB at 14 MB), so the 60 s may
end before the last patches.

**The device:**

| CPU to rebuild | 3 MB | 8.5 MB | 14 MB | An old phone, 3 MB |
|---|---|---|---|---|
| Swift, on a Mac | 3 to 25 ms | 21 ms | 35 to 37 ms | 0.05 to 0.3 s (estimate) |
| Kotlin, on a desktop JVM | 12 to 38 ms, first run 21 to 50 ms | 46 ms | 85 ms | Not known |
| Kotlin, with the JVM's compiler off | 0.4 to 0.6 s | 1.5 s | 2.8 s | |

*   The decoders that ship, measured with PR 4 on a Mac, first run in a process: Swift 12 ms for 3 MB and 80 ms for
    14 MB; Kotlin on a desktop JVM 24 to 37 ms and 73 to 200 ms, depending on the load.
*   A phone that has not compiled the code yet may behave like the last row, or worse. An earlier run of that row, on a
    busy Mac, took up to 2.1 s for 3 MB. This is the largest unknown in the design, and PR 4 has a gate for it.
*   Hashing the 3 MB base takes 1.3 to 1.9 ms on a Mac, and 10 to 50 ms on an old phone (estimate).
*   Extra memory is under 1 MB for any bundle size. The Swift test process had a peak of about 7 MB in all.
*   Extra disk while it runs is the patch, and for a first update on Android a copy of the embedded bundle.

The work runs on the thread that downloads today, never on the main or JavaScript thread, after the app has started.
Inflating a 1.2 MB gzip body costs CPU too, so part of this is not extra.

### 11. How the owner knows it works

The device already queues one `downloaded` event when it stages a release. The event gets a reason when a patch was
tried for that release, in this check or an earlier one:

| Reason | Meaning |
|---|---|
| none | Full bundle, and no patch was tried |
| `patch` | The patch worked |
| `patch:base` | The held file is missing, cannot be read or is not the base |
| `patch:network` | The connection failed or the body was cut off |
| `patch:server` | The server answered with a status other than 200 |
| `patch:transfer` | The body was not the offered patch: another size or SHA-256 |
| `patch:format` | The offered size is outside the limits, or the patch broke a rule of section 1 |
| `patch:hash` | It rebuilt something else than the signed bundle |
| `patch:storage` | The note, a temporary file or the rebuilt bundle could not be written |
| `patch:time` | The 15 s ran out |
| `patch:died` | The app ended during the attempt. This includes a person closing it, and a disk that stays full: the real reason could not be saved |
| `patch:error` | Anything else, such as running out of memory |

The first check that fails gives the reason. All but the first two mean that the full bundle was used. The reason stays
in `state.json` until the release is staged, so it is not lost when the full download fails as well. The server adds
these to the reasons it knows, on `downloaded` events only, so a forged launch cannot add rows for the other event
types. An older server counts them as `other`.

Every place that counts downloads adds up all reasons, so failure rates, checks, ramps and experiments do not change. A
release's page and `torq insights` get one line:

```
patches: tried on 3,940 of 4,210 downloads (94%); 118 of those (3%) fell back to the full update: base 88, network 30
```

The console says the reasons in plain words, such as "installed file did not match (88)".

`--json` gets `patches: { downloads, tried, fellBack, reasons }`. "Tried" are the downloads with one of the `patch`
reasons. The rest had no patch for their base, an SDK that cannot use one, a bundle over the device's limit, a running
release that was not confirmed yet, or another release staged. A low share is not a fault, so no rule stops patches
because of it.

Launches are not authenticated, so these numbers can be forged, like all device numbers. Nothing acts on them alone.

### 12. The kill switch

*   **For the project: `torq patches off [--platform <p>]`.** The server keeps one switch for iOS and one for Android,
    in `project_settings`. One batch sets the switch, sets `patches` to null on all releases of that platform and writes
    an audit row. Launch answers are not cached, so it takes effect at each device's next launch. While the switch is
    off, the statement that creates a release stores null for its patches. That covers CI, teammates and a publish that
    was already running, which a setting in one checkout's `torq.json` would not. Launches do not read the switch.
*   **`torq patches on`** clears the switch. Later publishes make patches again. Old ones do not come back.
*   **For one release:** `torq publish --no-patches`.
*   **On devices, if the server cannot help:** an update whose JavaScript does not read `patch`.

`torq patches` alone prints the state. Turning patches on or off needs the `release.act` right. There is no switch that
needs a store build, and a device that is in the middle of a patch finishes it.

--------------------------------------------------------------------------------

## Alternatives Considered

### Alternative A: gzip alone
*   **Pros:** nearly built, works on installed apps, no new code on the device.
*   **Cons:** a release is still about 1.2 MB: 3 to 6 times a patch for new screens, and 60 times one for a small fix.
*   **Reason for Rejection:** Not rejected: it goes first and stays the fallback. **If the owner thinks 1.2 MB in the
    background is good enough, stopping there is a fair choice.** This design is worth it only for apps with large
    bundles, frequent releases or people on slow or paid data.

### Alternative B: classic bsdiff files (three bzip2 streams)
*   **Pros:** the smallest of the ready-made formats; many tools read it.
*   **Cons:** Android has no public bzip2, so we would ship and maintain a decoder for untrusted input. It reads three
    parts of the file at once.
*   **Reason for Rejection:** It saves 2 to 9 KB on a patch. That is not worth a native library.

### Alternative C: zstd `--patch-from`
*   **Pros:** fast, well known, one tool for making and applying.
*   **Cons:** measured larger: 61,715 bytes against 18,808 for the two-line fix. It finds equal runs, but not runs where
    many small numbers moved by the same amount, which is what bytecode has. The decoder keeps the whole base in memory,
    and both platforms need libzstd.
*   **Reason for Rejection:** Bigger patches, more memory and a new native library.

### Alternative D: xz instead of deflate inside TQP1
*   **Pros:** 17% to 19% smaller for releases with new code.
*   **Cons:** Android has no xz decoder for apps. For a small fix it is 6% larger.
*   **Reason for Rejection:** Same as B. The magic number leaves room for another version if this changes.

### Alternative E: a format that understands Hermes bytecode
*   **Pros:** torq.md's prior-art list names Pushy for this. It could follow each function and string, and might get
    small patches for new screens without a compile base.
*   **Cons:** the device would parse Hermes's private format from untrusted input, in two languages, and change with
    each bytecode version. Its sizes were not measured.
*   **Reason for Rejection:** Too much risk on the device for a gain of a few hundred kilobytes.

### Alternative F: one shared C decoder
*   **Pros:** one implementation, the fastest on Android.
*   **Cons:** memory errors in C on untrusted input, and a native build for four Android ABIs in two packages that share
    code as Swift and Kotlin today.
*   **Reason for Rejection:** The decoder is about 100 lines, and shared test files keep the two equal. If PR 4's phone
    test shows Kotlin is too slow, this is the first thing to look at again.

### Alternative G: `Content-Encoding` deltas (RFC 3229, or shared-dictionary compression)
*   **Pros:** a standard; the web address of the bundle stays the same.
*   **Cons:** URLSession and `HttpURLConnection` do not support it, and proxies may change or drop the headers.
*   **Reason for Rejection:** The device code would be the same, with less control.

### Alternative H: make patches on the server, on demand
*   **Pros:** any base, and nothing extra at publish.
*   **Cons:** a diff needs at least 0.5 s of CPU and 130 MB, and the free plan gives 10 ms. The first device waits or
    gets the full bundle anyway.
*   **Reason for Rejection:** It cannot run on the plan Torq is built for.

### Alternative I: a compile base
*   **Pros:** patches for new screens are 5 to 7 times smaller.
*   **Cons:** section 2 lists them.
*   **Reason for Rejection:** About 0.3 s per update is not worth new bytecode for every release. Section 2 says what a
    later design has to settle.

### Alternative J: a table of patches, or patches in the signed manifest
*   **Pros:** a table has no limit on entries. In the manifest, the developer signs the patch's hash.
*   **Cons:** a table adds a D1 read to launches. The manifest cannot change after signing, and old servers and devices
    refuse unknown fields. Signing a patch protects nothing, because the result is checked against a signed hash.
*   **Reason for Rejection:** A nullable column costs no read, and lets the owner clear it.

### Alternative K: the device sends the hash of what it holds
*   **Pros:** exact, also for the embedded bundle.
*   **Cons:** a new launch field, and a hash of the embedded bundle to compute and keep.
*   **Reason for Rejection:** `currentUpdateId` and `binaryVersion` already say it, and the device checks the hash
    before it spends any data. Two builds with one version cost a hash and give the full bundle.

--------------------------------------------------------------------------------

## Risks & Mitigations

| Risk | Mitigation |
|---|---|
| The decoder writes wrong bytes | The signed SHA-256 catches it. Shared, hostile and randomly damaged test files |
| The decoder ends the app | The note in `state.json`: once per release, then the full bundle. `patch:died` shows it |
| Decoding is slow on old Android phones | Measured before PR 4 merges, with a limit; 15 s at run time |
| A real app's patches are larger than these | PR 2 shows real sizes before any device uses a patch |
| Publish hangs or gets slow | 60 s in all, 20 s per request and per diff, and a child process that can be ended |
| The new banner breaks a tool that reads the old one | Only tests and generators here do. PR 2 lists them |
| More code on the update path | The full download is unchanged and always there |
| Patches fail for many devices and cost them data | Section 11 shows it. Section 12 turns it off |

## Non-Functional Requirements

### Performance and scalability
*   No new request, D1 read or D1 write on a launch. `worker.js` grew by 1.3 KB in PR 1, 1 KB of it new budget.
*   Decode limits on the oldest Android phone we can get: at most 1 s of CPU for a 3 MB bundle, on the first run after
    the app starts, and at most 2 MB of extra memory. The device's size limit is the largest bundle that takes at most
    5 s there.

### Security and compliance
*   Every row of section 7's table has a test on both platforms.
*   No new secret on the device or the server. Patches between releases are public files, like the bundles on both ends.
*   A patch from an embedded bundle, with the public new bundle, reveals parts of that store build. Section 3 limits it
    to builds that devices have launched, and keeps the store build's own bundle private.

### Reliability
*   With patches on and every patch broken, all devices still update, in the same check. If every patch ended the app,
    they would update one check later.

--------------------------------------------------------------------------------

## Additional Resources

*   [torq.md](torq.md), [update-assets.md](update-assets.md), [hardening-0.5.md](hardening-0.5.md),
    [protocol-v2.md](protocol-v2.md), [move-to-docker.md](move-to-docker.md), [react-native.md](react-native.md),
    [binary-registration.md](binary-registration.md).
*   Expo's bundle diffing also uses bsdiff. It became the default in SDK 56, and for embedded bundles in SDK 58:
    [announcement](https://expo.dev/blog/ship-smaller-ota-updates-bundle-diffing-comes-to-ota-updates-in-sdk-55),
    [docs](https://docs.expo.dev/eas-update/bundle-diffing/).
*   bsdiff's licence: [mendsley/bsdiff](https://github.com/mendsley/bsdiff/blob/master/LICENSE).
*   The prototypes and raw results are kept outside the repository. PR 2 adds a script that measures sizes again.

## Future Improvements

*   A compile base, with its own design (section 2).
*   Use the release that is still on disk when a device is sent back to it, with no download.
*   A patch from the `previous` release on disk when the current one has none.
*   Resume a cut-off full download.
*   Patches for bundles over 16 MB, with a faster diff.

--------------------------------------------------------------------------------

## Detailed Implementation Plan

Each PR is green alone. The first version is PRs 1 to 4, and devices use patches only after PRs 1, 2 and 4. Edits to
`torq-native-core` are followed by `bun run sync-core`, which rewrites the copies in the two SDKs.

**Order:** the PRs are stacked on the gzip change (#395), and PR 4 also needs the download limit (#398). Nothing here
waits for a release of either. The two gates stay: PR 4 does not merge before the phone test, and PR 5 waits two weeks.

### PR 1 `server/patch-offers`: protocol, server and kill switch

*   **`packages/torq-protocol/src/patches.ts` (New).** `parseReleasePatches(text)` (strict: at most 8 entries, a UUID or
    `build:` key, lowercase hex hashes, sizes from 9 bytes to 8 MB, no unknown fields), `patchKey(currentUpdateId,
    binaryVersion)`, `PATCH_REASONS`, and the limits `PATCH_BASES = 5`, `PATCH_BUILDS = 3`, `PATCH_MAX_BUNDLE`.
*   **`packages/torq-protocol/src/api.ts` (Modify).** Optional `patch` on the `update` answer. Optional `patchCount` on
    `Release`.
*   **`packages/torq-server/migrations/<next>_release_patches.sql` (New).** `releases.patches TEXT`, and
    `project_settings.patches_off_ios` and `patches_off_android`, `INTEGER NOT NULL DEFAULT 0`.
*   **`packages/torq-server/src/admin.ts`, `releases.ts` (Modify).** `createRelease` reads the optional `patches` field;
    its insert stores null when the platform's switch is off. `toRelease` copies every column today, so it must drop the
    text and give `patchCount`.
*   **`packages/torq-server/src/launch.ts` (Modify).** The output column of section 5, `patch` in the answer, and
    `PATCH_REASONS` in `KNOWN_REASONS`.
*   **`packages/torq-server/src/dash-patches.ts` (New), `dash.ts` (Modify).** `GET /v1/dash/patches?appId=` (right
    `read`) and `PUT /v1/dash/patches` with `{ appId, platform?, on }` (right `release.act`), which answers with the
    state and how many releases it cleared. Audit actions `patches.off` and `patches.on`.
*   **`packages/torq-dashboard/src/copy.ts` (Modify).** Text for the two audit actions.
*   **`packages/torq-server/scripts/size-check.ts` (Modify).** 1 KB more for `worker.js`.
*   **Tests:** `launch.test.ts` (offered to a held release and to a build; not for an unknown key, a null column, bad
    JSON or a version with a quote; a stopped base works), `admin.test.ts` (a bad field still creates the release; the
    raw text is in no answer; null while off), a new `console-patches.test.ts`, `migrations.test.ts`, and
    `test/cloudflare-only/launch-cost.test.ts` with the same `rows_read` as before, checked in the Workers run.
*   **Docs:** the endpoint and schema sections of `torq.md`.

### PR 2 `cli/make-patches`: publish makes and uploads them

*   **`packages/torq-cli/src/patch/diff.ts`, `apply.ts` (New).** The TQP1 encoder, with bsdiff's notice, and a decoder.
*   **`packages/torq-cli/src/patch/child.ts` (New).** Runs a diff and its check in a child process, as `splitInChild`
    does for the bundle split, without Torq's secrets in its environment.
*   **`packages/torq-cli/src/patch/make.ts` (New).** Sections 3 and 4: pick the bases from `listReleases` and the
    counts behind `devicesYesterday`, fetch and check them (`verifyManifest`, `readPublicKeys`), diff, keep or drop,
    upload with `AssetsApi` and `retryUpload`, and stop at the time limit.
*   **`packages/torq-cli/src/bundle/build.ts`, `bundle/rn/build.ts` (Modify).** One `bannerLine(releaseId)` for both,
    with the form of section 2.
*   **`packages/torq-cli/src/commands/publish.ts`, `api.ts`, `health.ts`, `args.ts` (Modify).** The step between the
    loop that signs and uploads and the one that creates releases, `PATCHES_SCHEMA`, `--no-patches`, a time limit on
    these requests, and the lines of section 4.
*   **`packages/torq-cli/src/commands/patches.ts` (New), `cli.ts` (Modify).** `torq patches [on|off] [--platform]`.
*   **`packages/torq-native-core/tests/vectors/generate-patches.ts`, `patches.json` (New).** The worked example, good
    patches, and each hostile file of section 7 with the expected reason.
*   **`scripts/patch-sizes.ts` (New).** Two bundles in; patch size, time and memory out.
*   **Tests:** `bundle.test.ts`, `publish.test.ts`, `rn-build.test.ts` and `rn-publish.test.ts` for the new banner; the
    value the app reads; round trips and the vectors; the choice of bases, also without counts; a base that fails; a
    server that stops answering; an upload that fails and a publish that still works; an old server; the size rule; and
    `move-objects.test.ts` with a patch. The source-map fixtures keep the old banner, so that both forms are tested;
    their generators are changed for the next time someone runs them.
*   **Docs:** `publishing.mdx`, `cli-reference.mdx`, and the banner line in `torq.md`, `react-native.md` and
    `error-reports.md`.

From this PR on, a publish stores patches that no device asks for. That is safe, and shows real sizes on real apps.

### PR 3 `console/patch-stats`: the numbers

*   **`packages/torq-server/src/dash-reads.ts`, `packages/torq-protocol/src/metrics.ts` (Modify).** Patch counts for a
    release, from the `downloaded` reasons.
*   **`packages/torq-cli/src/commands/insights.ts` (Modify).** The line and the `--json` fields of section 11.
*   **`packages/torq-dashboard/src/components/release-panels.tsx`, `copy.ts` (Modify).** The same line. It shows only
    when a patch was tried.
*   **Tests:** both, and that failure rates, ramps and checks give the same numbers with and without reasons.
*   **Docs:** `insights.mdx`, `console.mdx`.

### PR 4 `client/apply-patches`: the devices

*   **`packages/torq-native-core/ios/TorqPatch.swift`, `android/TorqPatch.kt` (New).** The decoder of sections 1 and 7,
    as a source that `downloadToTemporary` can read.
*   **`packages/torq-native-core/ios/TorqAssets.swift`, `android/TorqAssets.kt` (Modify).** `downloadUpdatePatched`. The
    part of `downloadUpdate` after `beginBundleDownload` becomes one function that both use. The patch's address comes
    from the function that builds asset addresses.
*   **`packages/torq-native-core/ios/TorqStore.swift`, `android/TorqStore.kt` (Modify).** The `patch` field of
    `state.json`; `heldBundle()`, read on the store's own thread: nothing when `pending` is set, else `current`, else
    the embedded bundle.
    It is never the loaded release, which can differ after a reset. `stageFile` takes the reason for its event.
*   **`packages/torq-native-core/js/launch.ts`, `types.ts`, `fakes.ts` (Modify).** Read `patch`, check that the method
    exists, call it.
*   **`packages/nitro-ui-torq/src/Torq.nitro.ts`, `packages/react-native-torq/src/specs/Torq.nitro.ts` (Modify)**, their
    `HybridTorq` files, `react-native-torq/ios/loader/TorqModuleAPI.swift`, and the regenerated specs.
*   **Build lists (Modify).** `scripts/sync-core.ts`; the `build.gradle.kts` files of
    `torq-native-core/tests/kotlin`, `react-native-torq/tests/kotlin` and `e2e/device/kotlin`, which name each source
    file; and the links in `torq-native-core/tests/swift` and `e2e/device/swift`.
*   **`e2e/run.ts`, `e2e/lib` (Modify).** A patched update; a first update from an embedded bundle; each failure of
    section 11 followed by the full bundle in the same check, with nothing in `rejected` or `failed`; the process ended
    in the middle of a rebuild, then a full bundle at the next check; and an old device.
*   **Tests:** the vectors on both platforms; 100,000 randomly damaged patches; a cut-off patch; a base replaced between
    hash and read; a full disk, a short write and a failing sync; a server that stalls; an exception inside the decoder;
    the second check after each failure makes no attempt; no attempt and no reason while a release is staged or for a
    bundle over the limit; the release's assets are still there after a fallback.
*   **Docs:** `how-it-works.mdx`, `limitations.mdx`, `self-hosting-and-costs.mdx`, `CHANGELOG.md`, and the sections of
    `torq.md` listed at the top.
*   **Gate:** decode time and memory on one old Android phone (Android 7 to 9, the slowest at hand) and one old iPhone,
    for bundles of 3 MB and about 14 MB, on the first run after the app starts and when warm. The numbers go into this
    document and set the device's size limit. The same change lowers the CLI's `PATCH_MAX_BUNDLE` to that limit. No
    emulator counts for this.

### PR 5 `cli/embedded-patches`: first updates

It starts when PR 4's release has run for two weeks within the limits below. Devices need nothing new.

*   **`packages/torq-cli/src/commands/binaries.ts`, `commands/build.ts` (Modify).** `registerArtifact` gets the bundle's
    bytes and uploads them.
*   **`packages/torq-server/src/dash-embedded.ts` (New), `dash.ts` (Modify).** `PUT` and `GET
    /v1/dash/embedded/<sha256>`, only for a hash that a registered build of the project has.
*   **`packages/torq-server/src/dash-reads.ts`, `packages/torq-protocol/src/console.ts` (Modify).** `bundleSha256` for
    each version in the list of builds by framework id.
*   **`move-objects.ts` (Modify).** The `embedded/` keys.
*   **`packages/torq-cli/src/patch/make.ts` (Modify).** `build:` entries for launched builds.
*   **Tests:** a build no device launched gets no patch; the public route does not serve an embedded bundle; a failed
    upload keeps the registration; a version registered for two channels; a wrong match that falls back; a move.
*   **Docs:** `builds.mdx`, `publishing.mdx`, `binary-registration.md`, `move-to-docker.md`.

### Verification Plan

*   **Every PR:** `bun run typecheck`, `bun run lint`, `bun run format:check`, `bun run test`.
*   **PRs 1, 3 and 5:** `bun run --cwd packages/torq-server test:bun-target`, `bun run --cwd packages/torq-server size`,
    `bun run e2e --target docker`.
*   **PR 2:** `bun run e2e`, and `bun run smoke:pack`.
*   **PR 4:** `bun run sync-core --check`; the Swift tests and the three Kotlin suites of AGENTS.md;
    `bun run smoke:pack -- --native ios` and `--native android`, for NitroUI and with `--framework react-native`;
    `bun run e2e`. A first update with a real APK, once with the bundle compressed and once not.
*   **By hand, once, before the release of PR 4:** a patched update through a real Cloudflare Worker, and through a
    Docker server behind Caddy, on one iPhone and one Android phone.

## What would make us stop

*   **After PR 2:** on two real apps, the patch from the previous release is usually over half of the gzip size.
*   **At PR 4:** decoding 3 MB takes over 1 s of CPU on the old Android phone, and neither tuning nor Alternative F
    fixes it. Patches could still ship on iOS alone; the owner decides.
*   **After release,** over a week and at least 1,000 tries on a platform: more than 5% fall back for reasons other than
    `network`, `server` and `time`, or more than 2% are `patch:died`. Run `torq patches off` for that platform and find
    out why. People closing the app are part of `patch:died`, so look for `TorqPatch` in the stores' crash reports.
*   **At once:** a device stages bytes that are not the signed bytes. That would be a bug in the final check, not in the
    patch, and it is a security problem for full bundles too.
