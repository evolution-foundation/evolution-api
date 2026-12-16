## Request-local group roster enrichment (2026-10-29)

`BaileysStartupService.findParticipants` replaces per-participant Contact scans
with a request-local JID-to-returned-row-index map and selects only remote JID,
name and photo columns through native Prisma. Preserve instance-scoped alias
selection, first returned contact across PN/LID aliases (not a new alias priority),
provider fields/order, nullish name/photo precedence and existing cache writes.
No persistent cache, schema/index, dependency, metadata call, provider transport,
retry, session or Signal-recovery change. One runtime method: 12 added / 3 removed
lines. Both provider schemas already contain the selected fields.

Literal-method synthetic CPU at 1,024 participants / 2,048 contacts: median
11.839 → 0.413ms; Contact JID reads 1,048,576 → 4,096. Small-roster behavior and
full response parity also pass. These are mocked-I/O CPU measurements, not
production/API latency. Evidence, limitations and reproduction:
`docs/performance/2026-10-29-group-participants.md`. Architecture invariants:
`docs/architecture/we-digital-read-paths.md`; regression:
`tests/group-participant-lookup.test.ts`.

On upstream updates, reapply only if the repeated scan remains and re-run the
literal-method contract; remove when upstream offers an equivalent lookup.
Rollback is the previous immutable application image; no data migration.

## Narrow chat-list history projection (2026-10-28)

`ChannelStartupService.fetchChats` selects the latest message IDs per peer before
joining Contact/Chat and loading message payloads. Instance, peer and timestamp
filters remain inside the selector; existing pagination, JSON projection and
latest-timestamp tie semantics remain unchanged. No contact-only chats are added.
No schema/index, dependency, Baileys/Signal, provider send, retry or session change.

The runtime delta is one SQL method (11 added / 7 removed lines).
The deployment payload also pins the current reviewed receiver f0e6f38ff2fe36c75773e12496b8ac06a9447428; the old receiver pin would fail the current main admission gate. The closed Actions allowlist is refreshed for that exact workflow. Reapply that
selector boundary during upstream upgrades, then run the literal method's
PostgreSQL contract and payload-parity benchmark. Rollback is the previous
immutable application image. Details and measured limitations:
`docs/performance/2026-10-28-chat-list.md`.

## Native WhatsApp mention identity (2026-10-28)

Mention markdown is converted to matching native `@<JID-localpart>` text plus Baileys `mentionedJid`, not arbitrary display labels. LID is opaque and never a phone fallback; real PN aliases enrich names only when known. Incoming PN/LID tokens resolve through the provider-mentioned participant snapshots in one pass. Staff/team/Telegram tokens are rejected on public WhatsApp dispatch. Fresh metadata for the exact destination group validates explicit mention recipients immediately before sends and edits; cached/removed participants cannot reach transport. Reply/caption transport options remain unchanged. Participant name lookup batches known PN/LID aliases without scanning other groups or accounts.

No dependency, Signal identity, session or native send retry changes. Provider/client contact books still control how a recipient displays a native mention; an unsaved participant can legitimately appear as a number. Synthetic tests cover actual sender/edit pre-transport fences, replies/captions, incoming conversion and real Baileys message serialization without network. Rollback is the previous immutable main image. Reapply helpers and transport boundaries on upstream upgrades; no live sends are part of automated acceptance.

## Native group forwarding and delivery error diagnostics (2026-10-19)

Native WhatsApp forwards now use the same group device/session/sender-key
preparation as ordinary sends. First send after socket creation forces fresh
metadata/devices/sessions; later sends clear the cache-aware group delivery
memory. Preparation precedes the existing durable send fence and rechecks abort
before transport. Direct sends and flag-off behavior remain unchanged. Preserve
source media, force-forward semantics, planned WhatsApp IDs and post-transport
acknowledgement retention; never fall back or replay an ambiguous send.

C170 (2026-11-18): the forward source is reduced to its one content key
(`native-forward-content.ts`) before Baileys' `generateForwardMessageContent`.
A stored message also holds its chat's `senderKeyDistributionMessage` and
`messageContextInfo`; Baileys copies them and marks the forward on the first key
after its protobuf round-trip (the SKDM), so group forwards carried another
group's sender key and the phone app dropped them. Keep this until upstream
picks the content key with `getContentType` and drops delivery-only fields.

MessageUpdate has an additive nullable `providerErrorCode` (VARCHAR(6)) in both
provider schemas. Only numeric Baileys negative-ACK codes are retained and added
to existing message-update webhooks. Error dedup separates distinct codes. Raw
stub text is not stored/logged by this diagnostic; no recipient text or Signal
key material is logged. A group ERROR is device/display evidence, not proof of
global failure and does not cause automatic resend or a global failed status.

Production PostgreSQL migration is metadata-only and bounds lock acquisition to
five seconds. Apply migration before new generated Prisma runtime. Old images
remain compatible with the nullable field; rollback the immutable image and keep
the diagnostic column/receipts. No dependency, flags, sessions or permission
changes. Reapply shared transport preparation and literal messages.update tests
on upstream merges. Run focused native-forward/persistence/queue/Signal and
PostgreSQL migration tests plus build/lint and exact shared-lab checks. See
`docs/operations/baileys-group-sender-key-refresh.md` for handset acceptance.
Synthetic Signal/SDK receipts are not WhatsApp UI-display acceptance; never
resend a business image merely to verify the release.

## Explicit canonical member in retained multipart receipts (2026-10-18)

The complete exact Chatwoot receipt may identify its already-bound canonical
member with additive `canonical_part_index`. EVO validates an integer in range,
all frozen keys/indices/source IDs and the exact corresponding canonical source
before acknowledgement or native mapping. Without that field, the original
part-zero rule remains. Foreign, incomplete, malformed or rotated receipts
still fail closed; legacy WAID-prefix equivalence applies only to the explicit
member and existing canonical-binding checks.

This preserves provider identities and uniqueness guards when a retained
multipart message's current source is a later part. No alias takeover, message
removal, transport replay, schema, dependency or flag change. Deploy this
backward-compatible reader before the Chatwoot server preservation rule. Keep
reader compatibility during rollback while explicit receipts remain. Reapply
callback, canonical binding, history/native-event and malformed-index checks.

## Multipart callback recovery and transport-only backlog (2026-10-18)

The queued Chatwoot callback acknowledges every frozen part before writing any
local canonical native binding. This recovers a retained partial receipt whose
legacy canonical source points at a later attachment: the final conditional
PATCH restores part zero and the complete exact receipt before canonical mapping
locks run. Every response and the complete persisted part set remain validated;
route, snapshot, lease, identity and no-blind-resend fences are unchanged.

Admission depth/age counts pending/preparing/sending/deletion transport work,
not success/failure callback-only maintenance. Old callbacks remain observable,
retryable with reserved maintenance capacity, and never invoke WhatsApp transport.
True transport backpressure and unresolved multipart protections remain intact.

No schema, dependency, flag, provider-send, or infrastructure change. Rollback
retains all ledger receipts; restoring old source can restore the stale-callback
admission defect. Reapply the queue-store and literal multipart-consumer tests
plus the opt-in shared-lab PostgreSQL recovery test after upstream merges.

## Bounded history memory and process observation (2026-10-15)

Use dependency-native device/retry TTLs, batch-scoped bootstrap deduplication,
250-row stored-history payload pages and a compact version-bound two-pass plan.
Global selection/deduplication, timestamps, names, native source identities and
existing provider/destination guards are retained. No dependency/schema/send
change. Main-process memory/cache/event-loop metrics remain loopback-only in
production. See `docs/operations/memory-budget-and-observation.md` for exact
checks, limits, sizing observation and rollback. No production leak cure or
Droplet-downsize acceptance is inferred from a synthetic benchmark.

## Group participant names (2026-10-15)

Live inbound group ingress carries a validated native PN/LID participant JID,
using only its native paired alternate when present. No push name, saved display
name or customer text is added to the immutable recovery body. Chatwoot resolves
this identity under its existing account/inbox route contract. Old messages and
provider payloads remain unchanged. No schema, dependency or send change.
Reapply `tests/chatwoot-ingress-scope.test.ts` and existing group/recovery tests.
Rollback omits the additive attribute; legacy text/identity fallback remains.

## Durable API send receipts for Zoho notifications (2026-10-13)

Opt-in Baileys text/JSON-media API operations bind a UUID to instance and exact
payload, claim attempts through database CAS/leases, and retain the planned
WhatsApp key before optional history/webhook work. Authenticated status lookup
recovers interrupted receipts from exact native instance/key/direction/peer
evidence, including unavailable message bodies. Existing ordinary API and
Chatwoot send semantics remain unchanged. Unknown outcomes retry only under an
explicit caller policy that accepts duplicates. Both database schemas have an
additive migration; PostgreSQL has synthetic migration/real CAS coverage.

Reapply native hook-order, HTTP/auth/binding, concurrency, timeout, restart and
existing Chatwoot outbound regressions after upstream updates. See
`docs/operations/api-outbound-operations.md`. Rollback keeps the table and all
delivery evidence; enable the coordinated sender only after immutable Evolution
deployment/migration and Zoho process-metadata readback. Real phone delivery and
production alert receipts remain release acceptance checks.

## Retained native lists and live locations (2026-10-13)

Destination-aware cached history accepts the closed native liveLocation, single-select list and list-response shapes already handled by the stock renderer. It validates finite coordinates, bounded protobuf metadata, native sequence numbers, unique typed menu rows and an exact selected-row identifier; unknown actions/product lists, mixed payloads and malformed fields still refuse. Lists retain their native menu-button label and section labels. No list action executes.

Only these validated ordinary shapes bypass file preparation. The normal authoritative source/direction/version guards, account/inbox checks, stock history SQL projection and verified destination acknowledgements remain in place. Original native keys, payloads, timestamps, quotes and metadata are unchanged. Templates and mixed album containers retain their existing refusal/dependency requirements; no placeholder, control reclassification, source rewrite, manual cache marker, media download or provider send is introduced.

Reapply the literal read → classify → render → history SQL projection regression, retry/foreign-inbox/direction/stale-source refusals and typed malformed negatives after upstream changes. Rollback restores safe refusal for these retained ordinary subtypes. Synthetic candidate proof is separate from immutable production and external-result acceptance.

## Stored native media with contradictory reported lengths (2026-10-12)

Cached history may reuse a source-bound stored Media object whose complete physical SHA256 matches the native digest even when its reported native length differs. Storage still verifies MIME, bounded authenticated stat size, exact stream length and deadline; preparation verifies the complete native digest before importing the measured physical size. The original source envelope and reported length remain unchanged. Missing-object/provider-download paths retain exact native length checks.

Tagged destination replay requires the native digest, scope, peer, direction and timestamp plus an authenticated physical storage proof for the actual blob size. Corrupt, truncated, oversized, uncertain or foreign bytes refuse before history imports; replay does not duplicate imports. No source/cache body rewrite, manual processed markers, provider sends, dependencies or schema changes are introduced. Validate the synthetic candidate in the shared lab before immutable deployment; revert this change to restore refusal for contradictory native lengths.

## History bindings for acknowledged multipart sends (2026-10-11)

History recovery resolves a secondary outgoing WhatsApp ID through the exact retained multipart delivery acknowledgements of its existing Chatwoot owner. It requires a public outgoing message, complete canonical acknowledgement set, exact source membership, account/inbox scope, canonical peer locks and unchanged native source/version. Ordinary aliases retain their uniqueness checks; any new conflicting alias, private/foreign target or unproved acknowledgement refuses.

Only native binding pointers can change. Message bodies, files, delivery acknowledgements, timestamps and cache processing markers remain unchanged. Provider sends do not run. See `docs/operations/history-multipart-binding337.md` for validation and production acceptance requirements.

## Retained plaintext hydrated quick replies (2026-10-09)

- Render the closed native text-only hydrated-template shape as exact title, body, footer and quick-reply display labels. Keep original template/button IDs, indexes, context and full native payload/version unchanged; no quick-reply action executes and no control accounting substitutes for visible text.
- Accept only bounded typed plaintext fields and quick-reply buttons with valid indexes/IDs/labels. Header/media/unknown nested fields, mixed template variants and malformed values still refuse. Existing URL/image templates and ordinary/control classification retain their previous behavior; the observed interactive image-header variant remains unsupported.
- Reapply focused source/compiled decoder and classifier tests, zero-media-IO checks, negative shapes and existing retained-template regressions. No schema/dependency/runtime flags, provider sends, downloads or cache/processed-marker rewrites change. Rollback restores safe refusal for these plaintext quick-reply templates.

## Native plaintext transport-copy reconciliation (2026-10-08)

Durable inbound retries distinguish a verified provider-original plaintext body
from equivalent sender-key transport copies. The original snapshot must still
exist in current native rows, including its timestamp, exact peer/key/direction,
author and context. Protobuf byte representations may normalize only known
transport fields. A non-edited blank sender-key copy does not erase that text;
conflicting supported text, edits, unknown controls and source selection overflow
still refuse. The ledger hash format is unchanged. A unique existing receiver
message can reconcile through the normal queue without another POST, and the
raw native roster is checked again before each original-row pointer CAS. No
native message/cache body, outgoing delivery, schema or runtime configuration is
changed.

## Request-local canonical reuse for inbound delivery (2026-10-08)

- Resolve and validate the canonical Chatwoot conversation once during one durable incoming delivery. The nested event handler may reuse that result only for the identical body object, instance, registered receiver binding, account, provider fingerprint, peer, direction and complete native payload hash. Any changed identity or source fails before the message POST.
- The context exists only during that invocation and is removed on success or failure. Each retry resolves the route again and reads exact scoped aliases before writing. Outgoing events, reactions and non-queued ingress retain their previous resolution path; there is no shared cache, TTL authority, new worker or schema/configuration change.
- Preserve the protected Chatwoot write path, post-write scoped owner checks, media bytes and native version/pointer CAS before acknowledging the durable ledger. Reapply with literal service regressions for one resolver call, source/route rotation, cross-receiver identity, lost ACK and request cleanup. Inert exact-image qualification does not claim production latency; measure natural ingress independently after deployment.

### Native JPEG cryptographic key-family selection (265)

A missing-cache native plain JPEG can retain an image envelope while its authenticated encrypted bytes use WhatsApp Document keys. The bounded default read authenticates the native Image MAC first. Only if that fails does it select Document decryption, requiring the exact native encrypted SHA-256, AES block shape and Document MAC from the same native media key and the same single fetched ciphertext. The original Baileys decryptor still produces bytes that must match the full native plaintext SHA-256 and size before any history write. Missing/corrupt digest, wrong keys/MAC, wrong plaintext or uncertain reads refuse; no second GET, key rewrite, MIME/source-kind change, retry or provider send is introduced. Owned media remains first, and video formats are unchanged.

Reapply this narrow `chatwoot-cached-media.ts` default-path check with its focused whole250/native-envelope regression after upstream changes. Rollback restores strict safe refusal for mismatched JPEG cryptographic families without modifying native rows, stored attachments, cache records or acknowledgements. Verify the original installed SDK with synthetic Image/Document encryption, negative encrypted/plaintext hashes and MAC/key/size, one-read bounds, unchanged MIME/envelopes, cache-first handling and the exact synthetic candidate lab before immutable deployment. Real private retained ciphertext fixtures are separate local evidence and are never committed.

# we:Digital Evolution API fork

## Retained Word document storage presentation (2026-10-08)

- Reuse a source-bound Word document whose native envelope declares `application/msword` while storage identifies the exact same bytes as OOXML Word. Retained CW media reuse now applies the existing MIME presentation comparison, with this one observed directional presentation exception.
- Native source key, account/group ownership, every native SHA and size remain required; the actual attachment bytes must still match the exact native SHA and size. Other mismatches refuse. Preserve the native MIME and full source envelope; storage presentation never grants source identity or permission.
- Reapply the shared MIME comparison and retained-CW reader together with correct-byte, corrupt-byte, wrong-size and unrelated-MIME regressions. No schema, dependencies, provider requests or sends change.

## Associated JPEG native source metadata (2026-10-08)

- Retain the installed WhatsApp protobuf's optional `imageSourceType` enum (0 through 3) on associated JPEG records. This metadata does not alter image bytes, caption, author, timestamp, direction, source fingerprint or cache ownership.
- Absent values remain supported; null, strings, unknown enum values and malformed native digests/keys/lengths still refuse. The complete native envelope remains the source version used for recovery acknowledgement.
- Reapply the narrow descriptor validator with its installed-protobuf roundtrip and negative cache-authority regression. No dependencies, schema, history acknowledgement contract, provider requests or customer sends change. Rollback restores safe refusal for sources carrying this optional field.

## Scoped native event targets and admitted history mapping copies (2026-10-08)

- Resolve known incoming edit/reaction/read/delete/reply targets by instance plus raw provider key and the known target peer/direction. Unscoped ambiguous keys return null; never infer target direction from a reply actor or group title.
- Edits/reactions may lazily repair historical NULL native pointers using the existing canonical source-alias/peer lock, current native critical source and independently checked configured inbox. Complete and acknowledged multipart mappings remain protected; conflicting non-null pointers refuse. No provider request, Chatwoot message/file write or cache-marker mutation is introduced by reconciliation.
- The locked admitted database row retains its timestamp/version guard. Only fully critical-equivalent receives share its pointer update. Differing envelopes remain untouched and are reported separately, so an unselected passive copy cannot block an otherwise fully qualified cached source.
- The ingress delivery fence and persisted existing-row check also include the exact native peer and direction, so a colliding key in another group is not suppressed.
- Source areas: chatwoot service, ingress fence, native message-key/event-binding helpers and history-message-binding. No dependency, database schema, endpoint or configuration changes. Reapply scoped caller wiring and the canonical pointer-only guards together; rollback restores safe refusal for unresolved mappings.
- Focused regressions: real group event methods with cross-peer/fromMe collisions, native version rotation, NULL pointer recovery, destination ambiguity, preserved multipart/outbound ACKs and admitted-versus-unselected receives. Production deployment and real-result acceptance remain separate.

## Unavailable native edit originals without a destination (2026-10-07)

- A retained edited image whose authoritative native payload is JSON null and whose native Chatwoot pointers are null can be acknowledged as `ignored_unavailable_provider_edit_original` only after exact source identity, one retained EDITED update and scoped destination absence are proved and rechecked.
- An encrypted edit of that same unavailable original records the complete envelope, original and ordering evidence without claiming successful decryption or a preserved destination. A target-key direction discrepancy is explicitly retained. Competing edits, identity changes, available originals and ambiguous destinations stop recovery.
- The outcome is skipped with a version-bound unavailable-original gap. The History service stores it in a separate schema-7 gap family; old preservation records retain their meaning. A changed source payload/version becomes eligible for reconciliation again. Ordinary missing media continues through authenticated media recovery and is never skipped by this branch.
- Existing unique destinations retain the previous preservation path. No provider sends, replacement content, placeholder imports or manual processed markers are introduced.

## Rails JSON store representation in recovery media proof (2026-10-07)

- The media import postimage reader accepts Chatwoot content attributes as a plain object or one JSON-encoded plain object, matching the Rails JSON store representation. It retains every field and compares every expected native/ingress attribute exactly. Malformed, null, array, double-encoded and changed attributes refuse before acceptance.
- No persisted attributes, media bytes, routing, provider requests or history markers are changed by this correction. Existing source, owner, attachment digest, timestamp and physical storage proof checks remain required.
- Source: `chatwoot.service.ts`; focused validation covers real service postimage checks, both valid representations and malformed/native-field negatives.

## Canonical routing for delayed provider writes (2026-10-04)

- Resolve actual Chatwoot message ownership under the Chatwoot provider peer lock before persisting Evolution conversation mappings. Preserve all source payload fields and existing outgoing null-source behavior; stale display IDs require the exact retained internal route.
- History imports serialize per inbox and then acquire sorted authenticated provider peer/alias locks before the existing source checks and insert. This replaces the broad messages table lock and preserves importer deduplication without claiming a universal source-ID uniqueness constraint.
- Source areas: chatwoot.service, chatwoot-canonical-message-binding and chatwoot-import-helper. No dependency, provider authentication, Baileys, template, auto-reply flag or Evolution schema changes. Deploy this compatible bridge before the additive Chatwoot routing migration.
- Reapply the cross-store lock lifetime and import lock order together. A native commit followed by a Chatwoot connection failure requires reconciliation; it is never evidence of rollback or authority to replay a send.
- Rollback: old shells remain through qualification. After deletion, retain compatible mapping/import consumers and durable Chatwoot routes; unbridged writers are unsafe. This change introduces no provider sends or business operations.
- Focused validation: literal mapping/import helper recordings, actual PostgreSQL delayed writer/import interleavings and duplicate import, existing direction/source guards, targeted TypeScript checks and lint. Runtime bridge and final cleanup acceptance are separate.

## Source and deployment contract

`main` packages the production source for `bbc-evo`; `staging` packages the
staging source for `bbc-stage-evo`. The source workflow publishes an immutable
`<branch>-<40-character-sha>@sha256:<digest>` reference and sends the exact
repository, branch, source SHA, image namespace, and digest to the reviewed
receiver in `we-digital/bbc-devops`.

Runtime configuration, secrets, destination inventory, migration/bootstrap,
isolation, smoke checks, and rollback remain owned by bbc-devops. Mutable image
tags are never deployment inputs.

## Minimal GitHub Actions policy

- **Behavior:** exactly one source workflow may exist and it may only package,
  publish, reuse, and dispatch an immutable Evolution API image for `main` or
  `staging`.
- **Source areas:** `.github/workflows/build-and-deploy.yaml`,
  `.github/we-digital-actions-allowlist.txt`,
  `.github/check-we-digital-actions-policy.sh`, and
  `docs/we-digital-ci-policy.md`.
- **Flags/schema:** no application flag or database schema change.
- **Upstream reapply/conflicts:** remove every workflow introduced by an
  upstream merge, keep the one-file allowlist closed by default, and refresh
  the reviewed workflow blob only after inspecting the exact diff.
- **Reviewed workflow identity:** blob
  `4aab8c71a79ead19706891c1f697d0ae755be592` groups build identity outputs and
  dispatches staging through the authoritative `bbc-devops:main` receiver.
- **Rollback:** revert the policy commit only together with a conscious review
  of any workflow being restored. Deployment safety checks remain mandatory.
- **Focused regression:** run the local policy checker, `git diff --check`,
  `npm run lint:check`, affected tests, a production image build for Dockerfile
  changes, and stage smoke before promotion.
- **Build optimization:** the Docker context excludes documentation, policy,
  and test-only paths; npm downloads and cross-branch BuildKit layers use
  registry-backed caches. A policy-versioned runtime tag allows an exact
  validated `BUILD_INPUT_SHA` match to receive a new immutable commit tag
  without rebuilding identical production bytes.

## BBC Manager branding

- **Behavior:** the bundled Evolution Manager uses the local Evolution logo
  and displays an environment-aware browser page title: `Evo :: BBC :: Stage`
  on `stage.evo.respon.io` and `Evo :: BBC :: Prod` on `evo.respon.io`.
  Unknown/local hosts fall back to `Evo :: BBC` instead of being mislabeled as
  a BBC deployment contour.
- **Source areas:** `manager/dist/index.html` and the bundled Manager assets
  under `manager/dist/`.
- **Flags/schema:** no application flag, API contract, or database schema
  change.
- **Upstream reapply/conflicts:** an upstream Manager rebuild can replace the
  committed `dist` output. Reapply the exact hostname-to-environment title map
  after every Manager upgrade and confirm that no bundled script overrides
  `document.title`.
- **Rollback:** restore the upstream `<title>` value; the Manager runtime and
  API are otherwise unchanged.
- **Focused regression:** verify the title script maps `stage.evo.respon.io` to
  `Evo :: BBC :: Stage`, maps `evo.respon.io` to `Evo :: BBC :: Prod`, and keeps
  the neutral fallback for unknown hosts. Package the immutable image, deploy
  to staging, and verify the browser title on both login and authenticated
  Manager routes.

## Chatwoot ingress scope contract

- **Behavior:** every live EVO-to-Chatwoot inbound message includes the
  version 2 `content_attributes.we_digital_ingress` object with provider
  `evo_whatsapp`, inbound/outbound direction, `from_me`, scope `direct`,
  `group`, `broadcast`, or `unknown`, and a route binding for the exact EVO
  instance and Chatwoot inbox. The route contains an HMAC fingerprint of the
  physical receiver number, never the number itself. Text and multipart media
  paths use the same helper. Unknown identities fail closed; a LID is direct
  only when its alternate JID is a confirmed `@s.whatsapp.net` identity.
  Automatic replies require an explicit boolean `fromMe: false`; a missing or
  malformed direction is forwarded normally but marked unknown and therefore
  fails closed for auto-reply eligibility. EVO
  reconciles the expected binding into the selected Chatwoot API channel's
  `additional_attributes` before forwarding an inbound message. A missing
  binding or a physical-number/instance change fails closed for automatic
  replies; an existing mismatched binding is replaced only by an explicit
  Chatwoot integration update. The live phone-form Baileys owner JID is the
  authoritative receiver; a present LID/non-phone owner fails closed rather
  than falling back to a possibly stale creation-time number. When WhatsApp
  delivery fails, EVO updates that exact Chatwoot message to `failed` before
  writing the existing private diagnostic note; this preserves the original
  auto-reply intent/cooldown while exposing a correlatable failure outcome.
  Chatwoot auto replies must also carry a versioned delivery binding with the
  exact EVO instance, physical receiver fingerprint, and Chatwoot inbox. EVO
  rebuilds that expected route from the live instance and rejects missing,
  stale, foreign, or mismatched bindings before calling Baileys, then marks
  the exact Chatwoot message failed. Successful Chatwoot and public `sendText` calls persist a
  privacy-safe origin and request ID in the stored message `contextInfo`, so a
  server send is distinguishable from an unbound linked-device `fromMe`
  message after the fact. Group ingress also preserves only the validated,
  sorted WhatsApp participant JIDs from native `mentionedJid` metadata under
  `we_digital_ingress.mentioned_jids`; message text is never copied into the
  provenance envelope. This lets read-only reporting distinguish an explicit
  linked-account mention from unrelated operational or informational group
  traffic. Extraction reads only the current message and supported wrappers;
  quoted-message mentions are deliberately ignored. EVO also retains a
  bounded, privacy-safe cache of only `stanzaId` and validated `mentionedJid`
  values from an earlier Baileys `append` event. If the matching `notify`
  event is stripped of that context, EVO restores those identifiers before
  Chatwoot delivery so native replies and mentions keep their structure;
  quoted content and message text never enter this cache. Concurrent
  `append`/`notify` deliveries for the same provider identity share one
  Chatwoot request and retain its result briefly; later replays reuse the
  already persisted Chatwoot binding. This prevents duplicate Chatwoot rows
  without suppressing a retry after a failed request. Native reaction
  callbacks mark authenticated `fromMe` actors as `external_id=me` and forward the
  provider event timestamp so reporting can reconstruct additions/removals
  without using callback receipt time. Provider deletion callbacks first obtain
  an authenticated Chatwoot soft-delete acknowledgement containing explicit
  WhatsApp provenance, then remove the local provider mapping. A failed or
  uncertain Chatwoot callback leaves that mapping intact for safe retry; the
  provider event never hard-deletes the Chatwoot row. For live group ingress, exact native
  `mentionedJid` actors are also joined to the freshly persisted participant
  roster by either the exact participant identity or its confirmed phone alias,
  then rendered as Chatwoot structured mention links using the roster identity.
  Unresolved actors
  remain plain text and cannot become a false notification.
- **Source areas:**
  `src/api/integrations/chatbot/chatwoot/utils/chatwoot-ingress-scope.ts`,
  `chatwoot-auto-reply-binding.ts`, `chatwoot-provider-deletion.ts`,
  `outbound-provenance.ts`, and
  the message/inbox creation paths and correlated delivery-failure update in
  `chatwoot.service.ts`.
- **Flags/schema:** no EVO feature flag or database schema change. Ingress,
  channel route binding, delivery binding, and outbound provenance are
  additive metadata; Chatwoot owns its separately gated automatic-reply
  behavior. The Chatwoot API token is used only as the local HMAC key and is
  never written into the route metadata.
- **Upstream reapply/conflicts:** preserve the helper call on both JSON text
  and multipart media forwarding paths when upstream changes Chatwoot payload
  construction. Preserve fail-closed cached-inbox reconciliation and the
  explicit-rebind-only rule when instance lifecycle code changes. Never infer
  direct scope or physical receiver identity from contact names, assignees,
  agent access, or Chatwoot conversation shape.
- **Rollback:** deploying the prior immutable EVO image removes the additive
  marker. Chatwoot then classifies new messages as unclassified and must not
  auto-reply, while ordinary message delivery remains available. Roll back the
  provider-deletion callback only together with a Chatwoot image that retains
  the legacy deletion behavior; local message mappings remain recoverable
  because they are removed only after acknowledged soft deletion.
- **Focused regression:** run `npm run test:unit --
tests/chatwoot-ingress-scope.test.ts tests/chatwoot-auto-reply-binding.test.ts
tests/chatwoot-provider-deletion.test.ts tests/outbound-provenance.test.ts`,
  `npm run lint:check`, and `npm run build`;
  staging canary must prove direct/text, direct/media, group, broadcast,
  unknown, wrong-instance auto-reply rejection, stored provenance, a failed
  provider delivery, missing route, cross-instance/inbox replay,
  receiver-fingerprint mismatch, and explicit relink before production
  promotion.

## Chatwoot LID contact creation and webhook echo acknowledgement

- **Behavior:** when a direct WhatsApp message arrives with a LID but no
  `remoteJidAlt`, EVO first asks the live Baileys LID mapping for a phone JID.
  A confirmed phone JID follows the canonical phone-contact path and is stored
  back on the message key. If no mapping exists, EVO creates or reuses a
  provisional contact keyed by the canonical `@lid` identifier without
  inventing a `phone_number`; later history reconciliation can merge or update
  that identity when a trusted phone mapping becomes available. For incoming
  LID-addressed group messages, a confirmed phone `participantAlt` remains the
  participant identity while the group JID remains the conversation route. A
  missing or invalid alternate preserves the participant's provisional LID
  namespace instead of reinterpreting its numeric user part as a phone. Avatar
  lookup receives the canonical phone, LID, hosted-LID, or group JID, and newly
  created contacts are labelled from the returned contact ID or an exact
  identifier lookup. Incoming
  `message_created` events and outgoing Chatwoot echoes that already carry a
  `WAID:` source are acknowledged before loading the Chatwoot client. A valid
  new outgoing message still follows authenticated durable admission.
- **Flags/schema:** no new flag, schema, or public API. The behavior uses the
  existing Baileys LID mapping, Chatwoot contact identifier, `WAID:` source ID,
  and durable outbound admission contract.
- **Source areas:** `chatwoot.service.ts`, `src/utils/createJid.ts`, with focused unit coverage in
  `chatwoot-create-conversation-lid.test.ts` and
  `chatwoot-webhook-fast-ack.test.ts`.
- **Upstream reapply/conflicts:** preserve the distinction between phone JIDs,
  LIDs, hosted LIDs, and groups when upstream changes conversation creation.
  Never derive a phone number from the numeric portion of a direct or group
  participant LID, and never gate group `participantAlt` selection on the
  group route itself being a LID. Keep the fast
  acknowledgement before `clientCw`; do not bypass authentication or durable
  admission for a genuinely deliverable outgoing webhook.
- **Rollback:** revert this block to the prior conversation lookup and webhook
  path. Provisional contacts remain valid Chatwoot contacts and can be
  reconciled by the existing LID maintenance path; no schema rollback is
  required.
- **Focused regression:** run both focused tests, including direct provisional
  reuse/reconciliation, group `participantAlt`, provisional group participant,
  canonical avatar lookup, and contact-label targeting; then the complete unit suite,
  `npm run lint:check`, `npm run build`, and staging canaries for an unresolved
  LID, a resolved LID, an inbound/retained echo, and one valid outgoing message
  before production promotion.

## Durable Chatwoot API-inbox outbound delivery

- **Behavior:** validated Chatwoot outgoing webhooks are transactionally
  recorded as one durable operation per text/attachment part before HTTP 202.
  Only the exact top-level `message_created` payload is used; deletion of a
  retained message atomically stops its frozen set and removes every confirmed
  WhatsApp part before clearing that part's local mapping. Stable numeric attachment IDs are sorted to
  make part identities independent of webhook array order, and the exact
  content/origin/part set is frozen by hash plus database uniqueness.
  The signed webhook's authoritative payload fingerprint is frozen with that
  set and must still equal Chatwoot's locked exact-message fingerprint before
  transport, so an edit during an unbounded socket outage cannot send stale
  content.
  A database-leased worker sends each part with a deterministic planned
  WhatsApp ID. Signed admission resolves the persisted instance/provider route
  without requiring a local WhatsApp socket; the exact local socket is checked
  again before transport. A missing, stale or disconnected socket keeps the
  operation pending with bounded backoff and does not consume the six
  preparation attempts. Preparation failures retry before transport; failures after the
  persisted `sending` boundary become `ambiguous` and reconcile by exact ID
  without blind resend. Preparation is bounded to six attempts and then emits
  one exact message-level failure callback without invoking transport. The
  captured provider/account/inbox/conversation/message/contact origin and the
  live physical receiver/instance binding, authoritative enabled provider row,
  inbox ID/name and route metadata, current conversation/message relationship,
  and destination are revalidated at enqueue, preparation, transport and
  callback; reassignment, rename, deletion, or mismatch quarantines the whole message.
  Multipart callback begins only after all parts resolve. The leader PATCHes
  every part in canonical order with its stable operation key, index, count and
  raw WAID. EVO validates Chatwoot's exact contract-version-1 acknowledgement
  and complete accumulated source-ID mapping for each response. Chatwoot picks
  part 0 as canonical `source_id`; EVO keeps every part WAID durable. Partial
  callback success is replayed idempotently from part 0 after outage/restart,
  never repeats WhatsApp transport, and marks the whole message completed only
  after all acknowledgements succeed. Conflicting mappings fail closed. The
  callback response must also acknowledge the exact message ID and valid status
  (or exact `failed` status). Mixed terminal multipart outcomes preserve the
  exact successful mappings as `PartialDelivery` without resending. Validation,
  readiness, media/send and callback work have abortable time budgets; only a
  pre-transport timeout may retry. Feature-off preserves the legacy source-ID
  path for new messages while retained ledger rows prevent replay across
  rollback/cutover.
  The live message check uses the bounded inbox-scoped exact-message contract
  and production `{meta,payload}` shape, including numeric outgoing enum `1`,
  rather than a recent-message list. Provider-delivery PATCHes use actual
  `application/json` with a nested three-key object. Persistent per-claim
  generations fence every lease mutation, and Baileys rechecks abort after the
  awaited transport boundary. Deletion requires an authoritative live
  `deleted=true` snapshot; the callback-outage window is handled through the
  deterministic planned WAID and exact retained `contextInfo` provenance
  without accepting conflicting top-level mappings. Signed attachment names
  are derived only from a decoded, sanitized URL pathname, never credentials,
  query parameters, or fragments. A validated download response MIME remains
  authoritative when the safe filename has no recognized extension.
  Media-preparation logs retain only the bounded error class, while binding
  and abort errors pass through. Locally generated `send.message` or
  `messages.upsert` echoes that carry complete Chatwoot outbound provenance, or
  whose byte-exact WhatsApp ID and instance ID are retained in the durable Chatwoot outbound ledger,
  are not imported back into Chatwoot as a second outgoing message. The ledger
  lookup covers Baileys socket echoes that do not retain custom message
  metadata. Ordinary API sends, inbound messages, and unknown IDs keep their
  existing event path. History recovery treats an exact raw WhatsApp source ID
  and its `WAID:`-prefixed form as the same retained Chatwoot message, so a
  later production history pass cannot re-import a successfully delivered
  live outbound row. Destination lookup failures abort the history batch
  instead of being interpreted as an empty destination.
  Quoted sends retain both the Chatwoot parent row and its exact external
  WhatsApp ID in the durable payload. Preparation resolves the internal
  provider binding first and then the exact external ID within the same
  instance; a requested quote that cannot be resolved fails before transport
  instead of silently becoming an unquoted message. The existing operation
  identity remains compatible because the signed snapshot fingerprint already
  binds the complete quoted-message attributes.
  Native same-session forwards use the same durable operation, deterministic
  planned WhatsApp ID, transport fence, callback retry, and webhook replay
  protection as text/media delivery. Source resolution and async-delivery
  availability fail before transport. Once Baileys acknowledges the forward,
  message-row persistence failure is deferred into callback maintenance and
  can never return to the copied-content path or trigger a second provider
  send. The prepared provider result is retained in the operation so local
  persistence and Chatwoot binding can be retried without transport.
  Admission no longer serializes every route through the singleton
  `ChatwootOutboundAdmissionGuard`. The short transaction first acquires the
  existing destination lane row, which serializes only messages that share an
  `instance + WhatsApp destination`; independent lanes commit concurrently.
  Backlog depth/age is measured only for that destination lane before the
  transaction, so a stale or exhausted disconnected instance/destination does
  not reject another lane. The check never holds the lane lock or a database
  connection while scanning. Duplicate receipt and
  frozen-message checks are repeated after the keyed lane lock, preserving
  idempotency for a lost HTTP 202. Prisma transaction acquisition and execution
  budgets are configurable and default to 2 seconds / 5 seconds instead of the
  previous 500 ms / 1.5 seconds.
- **Source areas:** `chatwoot-outbound-queue.ts`,
  `chatwoot-outbound-prisma-store.ts`, `chatwoot.service.ts`, the Chatwoot
  router/controller startup wiring, `chatwoot-transport-options.ts`, Baileys'
  existing message-ID option and `media-message-metadata.ts`,
  provider Prisma schemas/migrations, and
  `docs/operations/chatwoot-outbound-delivery.md`.
- **Flags/schema:** `CHATWOOT_OUTBOUND_ASYNC_ENABLED` and
  `CHATWOOT_OUTBOUND_ASYNC_DRAIN_ONLY` default to false. The
  `CHATWOOT_OUTBOUND_ADMISSION_MAX_WAIT_MS` and
  `CHATWOOT_OUTBOUND_ADMISSION_TIMEOUT_MS` controls default to `2000` and
  `5000`, and are clamped to bounded safe ranges. The
  additive `ChatwootOutboundOperation` table and claim-generation fence are present in PostgreSQL,
  PgBouncer and MySQL schemas; migrations exist for PostgreSQL and MySQL.
- **Upstream reapply/conflicts:** preserve the database transition immediately
  before the first Baileys transport call, the deterministic message ID on
  text/audio/media/native-forward, persisted authenticated admission during socket outages,
  non-terminal readiness deferral, exact-current-message selection, route validation before
  enqueue, every per-part `provider_delivery` acknowledgement, API-only live
  source-ID confirmation, and fail-closed treatment of expired `sending`
  leases. Never collapse multipart to a primary-only callback, move media
  preparation behind the sending boundary, remove retained-ledger cutover or
  deletion coordination, wrap `OutboundBindingMismatch` in an adapter error,
  or log operation payloads/customer identifiers.
- **Rollback:** establish an explicit ingress cutoff, then enable drain-only
  while async remains enabled, reject new ingress, and wait for active states
  to drain. Reconcile `ambiguous` only by
  exact planned WAID and investigate `quarantined`; never reset or blindly
  resend either. Disable async on the compatible ledger-aware image only after
  every accepted operation is terminal. Deploy the prior immutable image only
  after additionally proving that no queued upstream webhook, retry, or
  redelivery can cross the cutoff; otherwise roll forward. Keep the additive
  table and rows.
- **Focused regression:** run `npm run test:unit --
tests/chatwoot-outbound-queue.test.ts tests/chatwoot-outbound-prisma-store.test.ts
tests/chatwoot-provider-dto.test.ts tests/chatwoot-delivery-failure.test.ts
tests/chatwoot-auto-reply-binding.test.ts tests/whatsapp-media-metadata.test.ts
tests/outbound-provenance.test.ts tests/chatwoot-history-sync.test.ts
tests/persist-native-forward-message.test.ts`,
  generate Prisma for PostgreSQL and
  MySQL, then run `npm run build` and `npm run lint:check`. Staging must prove
  text, media, multipart, duplicate webhook, callback retry, pre-send failure,
  process restart and deliberate ambiguous reconciliation before promotion.

## Upstream maintenance

Keep upstream Git history and reapply the fork as ordinary reviewable commits.
After every reviewed upstream merge, compare `.github/workflows`, run the local
policy checker, and preserve only the explicitly reviewed packaging workflow.
Do not revive upstream Docker Hub publishers, CodeQL, dependency review, or PR
quality jobs as part of conflict resolution.

## Native Chatwoot bridge authentication

- EVO includes `X-Chatwoot-Native-Bridge-Token` from `CHATWOOT_NATIVE_BRIDGE_TOKEN` on its authenticated Chatwoot client. Chatwoot requires this second credential before accepting `skip_native`, channel reaction actors, or other bridge-only parameters.
- Native-forward ambiguity and archive-key acceptance are shared production helpers imported directly by unit tests; tests must not duplicate these conditions.

## Local development lab and existing inbox binding

The local Docker lab in `bbc-devops/local/messaging` mounts this worktree using
`Dockerfile.dev-lab`, runs `tsx watch`, and retains independent database and
session volumes. It starts from production `db98edeca8eda7c55556207a64dc8d22901dca43`.
During setup, `POST /chatwoot/set/:instanceName` with `autoCreate=false` returned
500 because the route provides no `instanceId` when storing the signed webhook
secret. `ChatwootService.create` now resolves the persisted ID by route name
before either inbox initialization path and overrides any query-supplied ID.
Regression cases cover missing and foreign IDs; the live local API verifies
both existing inbox bindings and durable 24-character signing secrets.
No production deployment is part of this local change.

## API-inbox WhatsApp destination identity and immediate send (2026-09-28)

- **Behavior:** The authenticated Chatwoot webhook accepts a valid WhatsApp JID or numeric identifier; an opaque contact label such as `whatsapp:<id>` falls back to a valid E.164 phone. The selector is shared by normal message, edit, and deletion paths and must match Chatwoot's exact-message snapshot. Invalid destination data is not coerced into a guessed JID. Durable queued text delivery no longer waits an artificial randomized 500–2000 ms or emits typing presence solely for that delay; the existing Baileys destination check, transport fence, deterministic WAID, and callback remain in place.
- **Source areas:** `chatwoot-outbound-binding.ts`, `chatwoot.service.ts`, and focused outbound-binding tests. The matching Chatwoot snapshot selector must deploy in the same cutover.
- **Flags/schema:** No new flag or schema. `CHATWOOT_OUTBOUND_ASYNC_ENABLED` continues to control durable delivery.
- **Upstream reapply/conflicts:** Keep the same destination rule at webhook admission and in Chatwoot's signed frozen/exact snapshot. Do not remove authoritative pre-transport checks or retry an ambiguous send merely to improve latency.
- **Rollback:** Drain nonterminal operations before rolling both selectors back together; terminal failed operations need exact-ID reconciliation and are never blindly replayed.
- **Focused regression:** `npx tsx --test tests/chatwoot-outbound-binding.test.ts`, `npm run build`, `npm run lint:check`, and local/contour smoke checks. Measure creation-to-transport time on a designated test-only dialogue.

## EVO-first Chatwoot snapshot compatibility (2026-09-28)

- **Behavior:** During an EVO-first deployment, the prior Chatwoot image can still return an opaque contact label in its exact-message snapshot even though the authenticated webhook contains a separate valid phone. If and only if the exact destination differs from EVO's frozen valid phone, EVO reads the current account-scoped conversation and accepts the legacy snapshot only when account, inbox, conversation, contact ID, exact opaque label, current phone and frozen destination all agree. The existing exact snapshot fingerprint, route, deletion, provenance and pre-transport fence still apply. Normal matched snapshots incur no extra conversation read.
- **Source areas:** `chatwoot-outbound-binding.ts` and `chatwoot.service.ts`; focused mixed-version binding regression.
- **Upstream reapply/conflicts:** Keep this narrow transitional check until all production Chatwoot images and retained outbox rows have migrated. Never accept an arbitrary destination mismatch or skip the fresh phone/contact comparison. The exact message response alone does not include the current phone.
- **Rollback:** Do not roll EVO back after new Chatwoot is active unless no nonterminal operations exist and the old EVO can safely consume the frozen Chatwoot payloads. Preserve immutable receipts and reconcile any ambiguous send rather than replaying it.
- **Focused regression:** `npx tsx --test tests/chatwoot-outbound-binding.test.ts`, full EVO tests/build/lint, stage runtime canary, and a non-sending production legacy-shape validation before Chatwoot promotion.

## Bounded release and drain of uncertain outbound sends (2026-09-28)

- **Behavior:** Production EVO restart began transport for Chatwoot message 2463608 before shutdown; its exact provider WAID was not durably observed, so it correctly remained `ambiguous` and was never retried. Seven subsequent distinct messages in the same destination lane were then indefinitely pending. After a full 10-minute transport-lease window, an ambiguous or transport-unresolved quarantined predecessor with a known `sendStartedAt` no longer blocks _different_ Chatwoot message IDs. The ambiguous operation remains unchanged and exact-ID maintenance continues; sibling parts of that same multipart message, recent ambiguities, and missing-start timestamps remain fenced. Pending siblings of an aged ambiguous multipart message no longer starve distinct later messages or their webhook admission; they can send only after their own preceding part reconciles. Pending/preparing/sending/deletion blockers retain their existing behavior. Unresolved outcomes are excluded from delivery-backlog depth/age, preventing an aged reconciliation row from rejecting new webhook admissions. This trades only indefinite cross-message ordering for live delivery, not exactly-once send safety.
- **Source areas:** `chatwoot-outbound-prisma-store.ts`, `main.ts`, `Dockerfile`, focused tests, and `docs/operations/chatwoot-outbound-delivery.md`; no schema or flag change. Docker execs Node as PID 1 after database bootstrap, and SIGTERM/SIGINT close HTTP ingress then await accepted requests and the outbound worker drain before exit. The paired bbc-devops compose files give this bounded drain three minutes in both contours.
- **Upstream reapply/conflicts:** Keep the no-resend rule for `ambiguous`, deterministic planned WAID, claim-generation fencing, and same-message multipart ordering. Never mark an ambiguous send failed merely because no local mapping exists.
- **Rollback:** Do not roll back to an image that permanently fences a lane while distinct successor operations remain pending. An ambiguous predecessor still needs exact provider/device reconciliation independently of later deliveries.
- **Focused regression:** `npx tsx --test tests/chatwoot-outbound-prisma-store.test.ts`, full unit suite, type/build/lint, Docker entrypoint signal test, staging exact-image verification and a production ledger readback of the affected lane without creating or replaying a customer message.

## Selected WhatsApp reply excerpts (2026-09-29)

- **Behavior:** WhatsApp ingress reads the provider quotedMessage and persists its textual quote snapshot as Chatwoot content_attributes.quote_text only when it differs from the currently stored complete parent. Equality proves an ordinary whole-parent reply. A difference can represent either a selected fragment or the provider snapshot of a missing/edited parent, so the bridge preserves the exact snapshot without claiming a distinction WhatsApp does not expose. Outbound delivery freezes quoteText into the durable operation identity and presents a cloned Baileys quoted message whose key still identifies the complete parent while its quoted content contains that snapshot. Ordinary whole-message replies retain the previous payload, operation identity, and provider behavior.
- **Source areas:** chatwoot-reply-context.ts, chatwoot-outbound-queue.ts, and chatwoot.service.ts.
- **Official contract:** Baileys accepts a WAMessage in the quoted send option and copies its key and message into contextInfo; the pinned fork retains this contract for text and attachment sends.
- **Flags/schema:** No new flag or database migration. The optional quoteText field is part of newly admitted durable operation JSON and its hash only when a selected excerpt exists.
- **Upstream reapply/conflicts:** Preserve wrapper-aware inbound extraction, parent-content comparison including missing/edited-parent fixtures, cloned rather than mutated stored provider content, and quoteText in the deterministic message-set hash. Do not retry an ambiguous transport after changing quote metadata.
- **Rollback:** Drain or reconcile nonterminal outbound operations before rolling EVO and Chatwoot back together. Existing terminal rows and Chatwoot quote_text metadata can remain.
- **Focused regression:** full serialized EVO unit suite, TypeScript build, lint, shared-lab synthetic inbound/outbound text/media request shapes, and exact-current-main merge-candidate verification.

## 2026-09-30: WhatsApp provider edits preserve the original identity

Edit callbacks POST to the existing authenticated Chatwoot native edit endpoint instead of creating a notice with the original WAID. Source content/edit history is persisted before the awaited callback; native outgoing edit/delete lookups are scoped by instance because two connected instances can legitimately observe the same WhatsApp ID. Original Chatwoot IDs and bindings are never overwritten by an edit notice.

Destination-aware cached recovery reconciles retained edited content through that same endpoint, including messages whose status was later replaced by a read receipt. It compares the destination text/edited flag and verifies persistence before acknowledging an existing source; imported edited originals receive the same update. Existing guards, account/inbox/direction scope, unsupported outcomes and immutable deployment contract remain unchanged. No new schema, provider retry queue or public n8n changes.

Reapply: retain this behavior when upstream changes messages.edit/send.message.update, import helper or native mutations. Rollback: stop in-place outgoing edit callers before reverting the coordinated Chatwoot permission extension; repaired original/provider ownership remains valid. Focused checks: chatwoot-provider-edit, history-sync/source guard, TypeScript/build/ESLint, exact synthetic shared lab and protected immutable receiver readback.

WhatsApp edit eligibility now uses the original send time and a strict 15-minute window. New edit persistence preserves messageTimestamp and stores the original time in existing contextInfo JSON. Legacy edited rows use a completed exact outbound operation sentAt; without proof they reject before sending. Incoming/accepted provider callbacks and history reconciliation are not age-gated. Native edit restriction is a structured rejected probe, never local success. Extended-text edits update the actual text field. No migration or added queue. Focused check: tests/whatsapp-edit-restrictions.test.ts.
Expired native edit probes carry only the structured time_expired reason; other eligibility failures retain the provider restriction. This lets Chatwoot show the owner's “Exceeded time for edit” copy without mislabeling a permission error as time expiry. Same 15-minute authority checks and no local success on rejection.

2026-09-30 automatic backfill correction: an outgoing Chatwoot message with multiple attachments legitimately owns multiple WhatsApp provider deliveries. History now reuses the existing confirmed provider_delivery contract1 complete part set, preserves part0 as canonical source, checks all part aliases for independent destination owners, and skips already delivered secondary parts instead of creating another bubble or overwriting source ownership. Incomplete/duplicate/wrong-canonical receipts remain conflicts. Body-free notify ingress telemetry distinguishes provider age at receipt, pre-delivery processing and destination delivery time. The unfiltered baseline includes44 delays over120seconds on p-yuli (max574.4s), so natural-traffic acceptance must include these outliers; a subset defined by post-delivery source persistence is insufficient proof.

2026-09-30 source-guard correction: PostgreSQL guard distinguishes an actual provider inbox/source change from an UPDATE that merely repeats the existing identity columns. Legacy alias duplicates previously made ordinary delivery/read status PATCH requests fail with23505, despite no new identity being created. Unchanged identity updates preserve all rows; INSERT/new/rebound aliases still lock the guard and reject duplicates. Source: chatwoot-history-source-guard.ts; focused PostgreSQL regression includes retained legacy aliases, no-op identity update, new alias/rebinding rejection and both arrival orders/in-flight writer. Existing production function needs a separately reviewed, exact-definition-backed-up refresh after deployment; future guard activation uses corrected source. No row cleanup or uniqueness relaxation for new identities. Rollback restores the prior function from verified backup and retains all provider records.

## Cached recovery with unavailable provider edits

- Known standalone reaction and sender-key encryption controls are explicit skipped outcomes, never message placeholders or reaction writes. Unknown/contradictory records stop before destination changes.
- Recovery compares the cached message key/body/timestamp with authoritative source and verifies unique destination aliases, account, inbox and direction before ACK. Missing supported ordinary messages use the existing guarded import path.
- An empty retained image edit may return `preserved_existing_source_payload_unavailable` only for one matching public image with a stored image blob and matching bridge metadata. The helper locks and reads that destination without changing its caption, attachments, sender, timestamps, replies or reactions. Missing/conflicting/deleted images fail closed.
- History persists that outcome as an unresolved source-version gap atomically with ACK. A newer nonempty `provider_edit_reconciled` outcome resolves the gap after persisted edit readback; mere message existence does not prove an edit.
- Contract version remains 2026-08-28; this is an additive outcome, not permission to replay old operator approval. No new feature flag or EVO schema migration. History adds SQLite schema v3. Rollback to previous immutable sources preserves gap rows; do not drop the ledger or manually change ACK markers.
- Focused checks: history/provider edit and unavailable image tests, cache restart/race/version tests, source lint/build and exact synthetic shared-lab candidate. Provider sender-key compatibility remains pinned and unaffected.
- The native SQL history importer does not materialize attachment blobs. Fresh missing media therefore stops this recovery before edit/import/ACK instead of silently acknowledging a placeholder as complete media. Fresh supported conversation/extended-text records can import once; existing media and uniquely proven unavailable image edits remain eligible.

## Canonical Chatwoot provider conversations (2026-10-01)

Opt-in `CHATWOOT_PROVIDER_CONVERSATION_BINDINGS=false` preserves the legacy path
by default. After Chatwoot's additive binding schema/controller is deployed, live
WhatsApp capability reads and trusted native resolution use the stable native peer
within the exact account/inbox. The protected reply distinguishes API display ID
from database ID, validates its complete scope, and bypasses old conversation caches.
Resolved incoming conversations reopen through the existing Chatwoot message path;
pending configuration is retained. Existing contacts, avatar attachments and files
are reused; group metadata is fetched only for new contacts and roster synchronization
retains the previous cache interval. Incoming group participants still reuse their
native PN/LID contact, or create it
when missing, without downloading existing avatars or inventing phone identities.
Native bridge credentials are sent only to the already configured trusted Chatwoot
origin, without redirects. Contact failures no
longer dump the complete HTTP error object into logs.

The direct SQL history resolver shares Chatwoot's binding, sorted
`provider-conversation:<account>:<inbox>:whatsapp:<peer>` PostgreSQL transaction
locks, ownership constraints and earliest-conversation rule. It fails on contradictory
native ContactInbox identities and ambiguous contacts. History timestamps and existing
statuses are preserved and no live callbacks/auto replies are introduced. Verified
LID normalization retains its original peer only while the opt-in is enabled; both
writers lock its aliases and stop when alias history needs independent reconciliation.
This release does not merge conversations, rewrite mappings, remove blobs or upgrade
Baileys. The controlled dependency/lockfile and sender-key layer remain unchanged.

Deploy Chatwoot first, then source with the opt-in off. Enable source capability reads
before independently reviewed account activation; rollout must include all live/history
writers before destructive cleanup. Rollback disables opt-ins and retains the binding
schema. Reapply in the Chatwoot service, identity normalization/import helper and provider
SQL resolver; check upstream new ingestion/creation paths. Focused checks: TypeScript,
changed-file ESLint, LID/cache/identity/history tests, actual PostgreSQL cross-runtime
worker through Chatwoot concurrency RSpec, exact-source synthetic lab and runtime readback.

The opt-in live contact resolver uses exact identifier/phone filters instead of
legacy Brazilian-number rewriting or contact merging. Duplicate, truncated or
contradictory PN/LID/group identities fail closed. Group participant creation must
return a positive contact ID and its exact native identifier before roster updates.
Existing confirmed contacts and avatars are reused. The legacy route remains
unchanged with the opt-in off. Focused regression includes phone fallback,
ambiguous filter results and unproven participant creation.

## Trusted provider requests and personal pins (2026-10-02)

Conversation detail GET requests now carry the existing native bridge credential
as well as the account API token when the configured destination is the trusted
Chatwoot origin. This lets the paired Chatwoot personal-pin feature retain shared
native pin state for provider reads and updates, without creating personal pin
preferences or changing a user's Unpin decision. Ordinary API credentials alone
do not authorize the native bridge context. No new secret, provider request,
conversation creation, media download or schema change is introduced.

Reapply around the existing Chatwoot getConversation request and trusted-origin
header helper; retain redirect rejection. Rollback is coordinated with Chatwoot
and keeps personal pins disabled until both runtimes are compatible. The existing
provider-conversation bindings remain enabled in the managed production runtime;
the deployment configuration must preserve that accepted setting and Telegram
session registry bytes. The controlled Baileys dependency is unchanged.

Focused verification: 13 actual-method tests, changed-source ESLint, the normal
commit hook's complete TypeScript check and independent paired source review.
Exact shared synthetic lab and immutable production readback remain release gates.

## Retained image edits with a JSON null payload (2026-10-02)

Cached history now classifies JSON null as unavailable content only for a retained
EDITED image. Reconciliation preserves the existing image only after proving one
destination with matching source identity, inbox and direction. It retains the
durable unavailable-edit result rather than claiming that an edit was applied.
Undefined, contradictory and encrypted payloads continue to stop recovery.

Reapply in the cached-history classifier and image-edit import helper. No schema,
provider send, media download, cache acknowledgement or job resume accompanies
this source change. The two recovery jobs remain paused while their current
source contains unsupported encrypted edits and their cached versions are stale.
Rollback preserves the consumer's existing unavailable-edit ledger.

Focused verification: 44 EVO tests, TypeScript and changed-file lint, plus real
PostgreSQL preservation of all image fields for a JSON null source. Independent
source review, exact candidate lab and immutable production readback remain gates.

### Exact provider contact precedence for history import

History now uses the exact account-scoped WhatsApp identifier before the unique PN phone fallback, matching live provider ingress. A same-phone Telegram contact remains intact, including its documents and message authors; contact merge, deletion and identifier rewrites are excluded. Duplicate exact identifiers, foreign provider identifiers, inconsistent PN phones and existing binding/contact-inbox conflicts still refuse. This does not itself authorize cross-contact consolidation or reparent conversations.

Validation: five whole-resolver cases on an owned Unix-only PostgreSQL17 fixture, including the old two-contact refusal, exact WA selection with both contacts/authors/documents unchanged, duplicate exact/foreign fallback refusals and normal missing-contact creation. Portable regression: `node tests/provider-history-contact-pg.cjs /tmp/historycontact246-OWNED/socket` (requires an exclusively owned synthetic schema and fixture user; refuses TCP/other socket paths). The ROOT release remains PR → owned lab → immutable main readback.

## Authenticated retained-history edits and explicit semantic gaps (2026-10-06)

Cached recovery authenticates encrypted MESSAGE_EDIT plaintext against a unique
same-instance original and exact inner target, author, peer and direction.
Ordering/current-source checks refuse newer or ambiguous native edits before a
write. The existing CW edit endpoint receives an optional locked content CAS;
no older recovery edit may overwrite a different current edited body. Original
native key, UTC, ciphertext and attachment/media remain intact; document-caption
deltas never replace attachments. NULL edited text can preserve an existing
nonempty matching target with an explicitly unresolved unavailable-body gap.
Known pins/polls remain unsupported UI semantics with durable original payload
and version in the coordinated history worker; unknown records still stop.
No dependency, provider send, live routing, permissions or implicit resume change.

Reapply around chatwoot-cached-history-record.ts, chatwoot-encrypted-history-edit.ts,
chatwoot-import-helper.ts and ChatwootService.syncStoredHistoryRecoveryBatch.
Rollback first pauses coordinated recovery; retained official gap rows survive.
Verification: `npx tsx --test tests/chatwoot-authenticated-history-edit.test.ts
 tests/chatwoot-unavailable-image-edit.test.ts tests/chatwoot-provider-edit.test.ts`,
`npx tsc --noEmit --incremental false`, normal ESLint on those four runtime files,
and exact synthetic shared-lab/immutable readback. The matching history schema4
and optional CW CAS must be accepted before activating recovery outcomes.

### Authenticated edit wrapper metadata

Retained encrypted MESSAGE_EDIT recovery accepts an optional authenticated
`messageContextInfo` containing only a canonical 32-byte `messageSecret`.
This wrapper metadata is validated and discarded: the recovered body keeps the
original message context, key, UTC and attachments. Extra message bodies, unknown
metadata, malformed lengths, invalid authentication, different targets, authors,
directions or unsafe ordering still refuse. No provider sends, dependencies,
live ingress behavior, source acknowledgements or automatic resume are changed.

Reapply in `chatwoot-encrypted-history-edit.ts`; rollback restores its strict
single-body refusal and leaves retained source/gap data intact. Focused checks:
`npx tsx --test tests/chatwoot-authenticated-history-edit.test.ts`,
`npx tsc --noEmit --incremental false`, normal ESLint on the helper, and an exact
candidate network-isolated synthetic lab before immutable production readback.

### Missing retained PDF document edit payload

Cached recovery explicitly preserves a NULL edited document only when the existing public destination is unique for its source/account/inbox/direction, authenticated peer and bound message/display IDs, with exactly one file attachment backed by nonempty PDF blob metadata. It emits the existing unresolved payload-unavailable outcome, keeps original content/context/media and never claims the edit or blob content was recovered. Unknown types, non-NULL malformed documents and ambiguous targets still stop the whole batch. No provider sends, routing change, dependency upgrade or migration.

Source: `chatwoot-cached-history-record.ts`, `chatwoot-import-helper.ts`, and `chatwoot.service.ts` under `src/api/integrations/chatbot/chatwoot/`. Reapply these focused branches after upstream changes to recovery classification/edit reconciliation; reverting restores safe refusal. Deploy the matching official cache document gap validator before acknowledging this new outcome. Focused regression: `node node_modules/tsx/dist/cli.mjs --test --test-name-pattern="NULL edited PDF" tests/chatwoot-authenticated-history-edit.test.ts`.

Native source-bound pointer IDs remain mandatory: absent or stale pointers refuse. A saved storage existence check alone never establishes native-pointer eligibility or recovered edit content.

### Typed album-container preservation (259)

Recovery recognizes only bounded incoming group image albums (1–13 declared JPEG images, no videos). Before any batch effect it validates the complete current same-instance association set, unique native keys, authoritative outer participant/direction and each existing scoped CW pointer/binding/media destination. Full native and destination snapshots are checked again before accounting. Nested sender-relative `fromMe` bits remain raw; no normalization policy, media availability or restored album UX is asserted. Unknown variants/missing/extra/conflicting dependencies refuse; no parent bubble/import/edit/media write or provider send occurs.

The official history schema5 adds only `recovery_album_gaps`; prior schema4 tables/data remain. A skipped preserve-only outcome stores the exact parent and dependency proof as an unresolved gap, atomically with version-CAS processed bookkeeping. New source versions invalidate ACK. Existing SQLite backup, jobs/leases/cache/other gaps are retained. Deploy new history schema5 before activating EFO album support, through exact PR→synthetic lab→main→immutable readback. Rollback must preserve the new table/gaps; older readers cannot claim schema5 compatibility. Do not replay ambiguous effects.

Source areas: EFO `chatwoot-history-album.ts`, `chatwoot-cached-history-record.ts`, `chatwoot.service.ts`; history `cache/album-preservation.ts`, `cache/sqlite-cache-store.ts`, `evolution/evolution-client.ts`. Focused checks: EFO `node --import tsx --test tests/chatwoot-album-preservation.test.ts` and `node node_modules/typescript/bin/tsc --noEmit`; history `node node_modules/vitest/vitest.mjs run test/album-preservation.test.ts` and `node node_modules/typescript/bin/tsc --noEmit`. Runtime lint: EFO normal ESLint on the three named runtime files. No dependency/provider upgrade.

### Explicit ignored provider edit preservation (260)

Owner-authorized recovery skips unavailable encrypted edits and preserves the latest known original when edit content/order conflicts. This never applies rejected identity metadata: the original native instance/key/peer/business direction and unique public current account/inbox destination with exact native pointers remain mandatory. Source/ordering snapshots and destination versions are recorded; missing/ambiguous targets, source drift, unknown failures and uncertain writes still stop. No message/media/provider send or reaction changes occur for an ignored edit.

The official cache schema6 adds only `recovery_ignored_edit_gaps`, atomically recording the raw source version and typed dependency proof with ordinary version-CAS bookkeeping. New source versions remain eligible for recheck. An ignored edit is not reported as applied or fully recovered. Deploy schema6 before the matching EFO outcome; rollback preserves gap tables and existing jobs/cache/state. Source areas: EFO `chatwoot-ignored-history-edit.ts`, import helper and recovery service; history `cache/ignored-edit-preservation.ts`, SQLite store and Evolution outcome validator. Checks include scoped preservation/identity/unknown-error tests, whole batch conflict/source drift regressions, durable gap/repeated batch/stale ACK/migration tests, TypeScript and exact synthetic candidate lab.

### Confirmed multipart callback source binding (260)

A successful conditional multipart callback retains part zero as the public message source. Later acknowledged parts can bind their native rows to that same message only when the locked outgoing message holds the complete exact acknowledged part set: every frozen part key, index, count and source must match, with the public source still equal to part zero. The callback supplies this proof only after its existing provider-delivery acknowledgement validator passes. Ordinary source matching, tenant/inbox/peer routing locks and claimed-conversation checks remain in force; absent, incomplete or conflicting receipts refuse before a native binding write. No enqueue, provider resend, message import, deletion or media/content update is added.

Reapply the optional acknowledged-parts argument in `chatwoot.service.ts` and `chatwoot-canonical-message-binding.ts`, using `chatwoot-delivery-status.ts` receipt validation. Rollback restores safe later-part refusal; keep sent operation state and callback evidence. Focused synthetic checks: `node node_modules/tsx/dist/cli.mjs --test tests/chatwoot-confirm-multipart-binding.test.ts tests/chatwoot-multipart-history.test.ts`; normal ESLint on the three runtime files and exact candidate lab before immutable activation.

## Provider source-key recovery index (2026-10-06)

- Publish a separately operated PostgreSQL 16 nonunique partial source-key index and runbook. Exact instance plus `key->>'id'` lookup retains every duplicate version and NULL mapping; it does not change any message, sender, recovery marker, source schema consumer or live routing policy.
- Source areas: `docs/operations/native-source-key-index.sql` and its runbook. The existing three edit-target statements and application files remain unchanged.
- Reapply the operator-only serial/autocommit, key-size/continuity and no-retry contract; never add this index to automatic startup migration. Invalid or unknown index outcomes require inspection, not automatic replacement.
- Validate on synthetic PostgreSQL 16.15: full-row conservation, OR/UNION equivalence, exact catalogue/conditioned plans and duplicate versions. Runtime identity and recovery eligibility remain independent.

### Cached-media recovery UTC timestamp verification (263)

The cached-media tagged preflight and import postimage queries compare PostgreSQL's persisted UTC epoch with the native message timestamp at whole-second precision. A `timestamp without time zone` returned by node-pg otherwise inherits the process timezone and can reject correct stored media in a non-UTC deployment. Both checks require a finite numeric epoch before flooring; a different native second still refuses. This changes read verification only: no global date parser, timezone configuration, stored timestamp, permissions, source identity, provider send or recovery acknowledgement is changed.

Reapply the two query projections and comparisons in `chatwoot.service.ts` when upstream changes cached-media verification. Keep native descriptor/digest/size, peer/inbox/direction/cardinality and authenticated physical storage proof guards. Rollback restores strict safe refusal without changing historical messages or cache data. Focused regression: `TZ=America/Sao_Paulo node node_modules/tsx/dist/cli.mjs --test --test-name-pattern="literal whole250|tagged document" tests/chatwoot-cached-media.test.ts`; the real pg timestamp parser, fractional seconds, wrong seconds/nonfinite epochs, tagged replay and import postimage are covered. Run normal runtime ESLint, the test-only parser override, TypeScript checks and an exact synthetic candidate lab before immutable readback.

### Retained reaction-removal control typing (263)

History recovery recognizes the native protobuf reaction-removal representations with absent or NULL reaction text as the existing `reaction_control` category. The native target key/id/peer shape and allowed wrapper keys still apply; numeric/object/boolean text, missing targets and contradictory message bodies refuse. This aligns retained controls with Baileys' nullable optional field and the existing live removal interpretation. It does not apply a reaction, import a message or prove recovery identity: the original whole-batch source/direction/version checks and durable known-control outcome remain required.

Reapply the bounded reaction text condition in `chatwoot-cached-history-record.ts`; rollback restores strict safe refusal and retains all source/cache outcomes. No provider sends, routing, schema, migrations or manual markers change. Focused regression: `node node_modules/tsx/dist/cli.mjs --test tests/chatwoot-retained-control-formats.test.ts`, runtime ESLint and the test-only parser override, TypeScript and exact synthetic candidate lab before immutable readback.

## Retained native history formats (2026-10-06)

- Recovery classifies native nullable reaction removals and exact protocol metadata controls without inventing visible content. Known sender-key, device and reply sidecars preserve pin/encrypted/album classification; album child and destination preservation proofs remain mandatory.
- Native hydrated templates retain title/body/footer and template metadata. The supported interactive CTA template retains its body/action data and verifies its header video through the same bounded owned cached-media path as associated video wrappers. Contacts retain the complete native vCard. All native rows and cache versions remain unchanged. Owned media is reused first. Only the supported native video wrappers/header may use one necessary descriptor-bound GET (fixed WhatsApp host, no redirect/reupload/retry, five-second abort, exact full SHA/length); every media byte is verified before writes. Unsupported/corrupt results stop the batch.
- A same-native declared text-type conflict records strict ignored-edit preservation of the current uniquely bound original. Unavailable retained audio edits prove the existing public audio attachment and all original pointers; neither case applies the unavailable/conflicting edit. The schema6 history consumer validates the matching proof/categories separately.
- Scope: cached history classification, import/display helpers and cached-media descriptors. No provider send, dependency, global parser, database migration or runtime capacity change. Reapply these guards with the matching history validator and current immutable source map.
- Focused validation covers nullable protobuf reactions, exact control shapes and malformed negatives, two edit preservation paths, native templates/wrappers and original whole250 silent media import/replay/postimage guards. Production source/image/readback, current receiver and full source/destination proofs remain separate.

The retained encrypted-edit preservation path accepts a native LID phone alias only when the native `remoteJidAlt` agrees with the current scoped WhatsApp conversation binding and its contact/inbox relation. The original native key, peer, and full native/destination version hashes remain intact; foreign or absent bindings refuse preservation.

### Missing native JPEG cache authority (264)

A current native plain `imageMessage` with JPEG MIME may use the existing necessary, bounded descriptor download when its unique same-instance `Media` relation is absent. Owned cached media remains the first choice; a corrupt or unavailable owned object does not trigger a provider fallback. The native key/direction and full plaintext SHA-256/length are mandatory, with the existing fixed HTTPS WhatsApp host, no redirects/reupload/retry, five-second abort, 8 MiB file and 16 MiB batch limits. All missing media is verified before any edit, source guard, import or processed outcome. Unknown kinds/MIME, malformed descriptors, incorrect bytes and uncertain results stop. No socket operation, provider send, read acknowledgement, cache mutation, dependency or schema change is added.

Reapply only `chatwoot-cached-media.ts` and its service callback; rollback restores missing-image refusal. Focused synthetic JPEG tests cover the missing-row path, native envelope retention, cache-first/no-fallback, corrupt SHA/length, host/kind/MIME refusal and the existing deadline. Exact candidate lab and immutable runtime readback remain required before recovery.

### Native media pointer and installed SDK transport (264)

Necessary retained-media reads select a validated canonical `https://mmg.whatsapp.net` URL from the current native `directPath` when present, before making a request. A malformed native path refuses; the stored native URL is used only when no direct path is present. This is one pointer selection, without retrying another pointer on HTTP or byte failure. The complete persisted native envelope, media key, plaintext SHA/length, cache-first policy and whole-batch preflight remain unchanged.

The installed Baileys downloader drops its supplied signal and redirect options. Its default recovery path therefore reads one bounded ciphertext through a scoped Undici agent with certificate validation, no redirects, a five-second abort and an encrypted-byte bound, then supplies those bytes through an isolated in-memory dispatcher to the original Baileys decryptor. No global fetch mutation, dependency update, socket reupload, send, read acknowledgement or cache write is added. Wrong bytes, unavailable pointers and uncertain reads stop before history writes. Reapply only this helper and its focused tests; rollback restores safe refusal. Verify actual installed-SDK decryption, HTTP/redirect/overflow/hash negatives, native envelope retention, real abort delivery, and existing JPEG/video/cache-first preflight tests in the exact synthetic candidate lab before immutable readback.

### Album container-only preservation with retained protocol companions (266)

A selected, authenticated image-only album may share its native key with an earlier context-only protocol row. Recovery retains the complete selected album and every same-key native row in a distinct version2 `container_only` proof, when all companions have the exact known empty-thread/canonical32-byte-secret context shape and matching instance, key, peer and direction. Supplied participant fields must match; absent fields remain absent in the raw proof. Another visible payload, later companion, missing selected version, excess cardinality or any native rotation refuses.

This disposition preserves the raw container as an unsupported versioned gap. Declared image counts do not assert that children were queried, present, imported or complete, and the proof carries no fabricated destination IDs. Ordinary children keep their existing independent import/source/version/media guards. The original version1 complete-child proof remains unchanged for a unique native parent, including all destination requirements. Reapply `chatwoot-history-album.ts` together with the matching History schema7 album-proof validator; existing gap rows and reasons remain intact without a migration. Focused tests cover exact protocol companions, visible/identity/ordering/malformed negatives, final native rotation and the existing version1 proof. Exact synthetic lab and immutable source/runtime readback precede recovery.

### Preserve unavailable retained Word document edits (266)

A NULL retained document edit may preserve its uniquely bound existing PDF or Word (`application/msword`) attachment. The existing single document attachment/file relation, positive durable blob/key, public direction, peer, complete native pointers and undeleted destination checks remain mandatory. Unknown MIME, ambiguous or absent destinations and malformed pointers refuse. This keeps the complete existing content and attachment intact, applies no edit, and uses the existing version-bound unavailable-payload disposition; ordinary missing media is never skipped. No History contract, schema, provider request or destination write is added. Reapply only the document preservation predicate together with its focused regression; exact synthetic lab and immutable source/runtime readback precede recovery.

### Missing native PDF cache authority (267)

A plain native `documentMessage` with exact `application/pdf` MIME may use the existing bounded necessary download only when its same-instance Media relation is absent. Its current native key, direction, media key, plaintext length/SHA and selected native version remain mandatory; recovery retains the full source envelope and caption. Owned media stays first, and an unavailable or corrupt owned object never falls back to a provider request.

The single validated native pointer is read through the existing five-second TLS/redirect/size bounded transport. Native encrypted SHA and Document MAC authenticate those same ciphertext bytes before the original Baileys Document decryptor; full plaintext length and SHA remain required before any history write. No alternate pointer, retry, socket, send, read acknowledgement, cache mutation, dependency or schema change is added. Other missing document MIME/kinds refuse. Reapply only the cached-media helper with the focused native-PDF/cache-first/whole250/default-SDK crypto/abort regression; exact synthetic candidate lab and immutable runtime readback remain separate requirements.

### Native unavailable NULL text originals

- Extend the existing versioned unavailable-original edit evidence to authenticated `EDITED` native `conversation` and `extendedTextMessage` records whose payload is NULL and whose native Chatwoot pointers are all NULL. A unique native owner, exact EDITED-update provenance, stable source/order hashes, and complete scoped destination absence remain required. Keep the image proof and existing destination preservation paths; ordinary, available, empty-object, unknown, ambiguous, or rotated records cannot enter this disposition.
- For a NULL text edit with an existing destination, accept a native LID phone alias only when the same immutable native `remoteJidAlt` agrees with the current scoped WhatsApp binding and contact, and the conversation contact-inbox matches. Preserve the full native representation and current nonempty public destination; no phone-only association or source rewrite is introduced.

### Typed retained keep-in-chat bookkeeping and recovery import diagnostics (269)

Retained native `keepInChatMessage` records use the installed protobuf keep/undo enum, exact complete target key, bounded native timestamp and existing strict device metadata shape. They are acknowledged through the existing `known_metadata_control` outcome without changing Chatwoot messages, attachments or the provider's saved keep state. Unknown enum values, malformed identity/timestamps and contradictory visible bodies remain unsupported.

Explicit recovery SQL imports now propagate only a fixed phase and bounded PostgreSQL code, constraint and routine identifiers when their existing catch rejects a batch. SQL, token values and customer text are excluded from the returned diagnostic. Buffered live-history behavior, SQL/locking limits and all native/source/version/ACK checks remain unchanged. The retained album classifier test now reflects the already deployed explicit container-only opaque metadata policy; album runtime code is unchanged.

### Remaining retained formats (269)

Recovery accepts authenticated zero-count album headers only through the explicit version-2 container-only audit, with full source and same-key row fingerprints and no child-completeness claim. NULL EDITED contact and album bodies use the existing versioned ignored-edit disposition; all current native source/update proofs remain mandatory and no destination preservation is asserted.

Known protocol history bundles/notices are metadata controls with exact typed descriptors and bounded retained sidecars; their payloads are neither downloaded nor written as customer messages. Hydrated/interactive JPEG templates retain their body and URL-button text plus native header image. Plain buttons retain body, footer and response labels without executing actions. Lottie sticker wrappers retain the original WAS file as a document attachment with a native-source fingerprint; the same bounded native download authenticates encrypted SHA and Image/Sticker MAC before SDK decryption and verifies native plaintext size/SHA. Existing source scope, identity, direction, version, cache-first authority, 32 MiB bounds and official ACK paths remain mandatory. Unknown contradictory outer payloads still refuse.

## Group recovery and native message lookup performance (2026-10-07)

The authenticated `POST /chat/requestGroupHistory/:instance` accepts a native
group JID, a bounded count (1–500), and optionally a native anchor message ID
belonging to that instance. Current native group membership is checked. Without
an anchor, it requests recent history before the current timestamp using the
optional protobuf cursor. Group ingestion must be enabled, and the existing Baileys
primary-device history request is used. No customer message is sent and no
local checkpoint or source payload is fabricated; returned primary history
uses the normal cache, idempotent importer and canonical conversation binding.
Request acknowledgement is not evidence that the primary returned history.

The additive concurrent PostgreSQL Message index matches Prisma's JSONB `#>`
source-key lookup and timestamp ordering, avoiding an instance-wide scan that
the existing text `->>` expression index cannot serve. Retain the old index.
Rollback can keep this additive index; the group request endpoint has no
automatic callers. Preserve these paths during upstream reapply.

## Participating WhatsApp group conversations (2026-10-07)

- Authenticated `chatwoot/syncGroups/:instance` defaults to dry-run and reads the existing socket's current participating groups. The current owner must match a native participant phone/LID; each group resolves only in the provider's verified bound inbox. Existing conversations/statuses are reused, and missing group contacts/conversations are created through the canonical resolver. No message, unread state, source identity, attachment or provider send is synthesized.
- Connection-open, group-upsert and participant events schedule coalesced background reconciliation. All service instances share a two-operation limit and per-instance serialization; live message handlers never await roster work. New live messages keep the existing peer resolver and deduplication.
- Keep these event hooks alongside the protected provider conversation contract when rebasing. Rollback removes automatic discovery/endpoint; already-created valid group conversations remain usable and cannot be deleted by rollback. Known group-ignore settings still explicitly disable ingestion.
- Validation: participating-groups synthetic tests include two inboxes for one group, reuse, owner/inbox conflicts, no customer-send path and bounded primary-history requests. Recovery remains a separate guarded operation after actual primary history is received.

Roster creation requires Chatwoot whatsapp_group_roster_contract_version=1.
Contact and canonical conversation requests carry the authenticated native
bridge plus history-import/inbox headers, suppressing live callbacks; roster
contact creation does not write labels. Deploy the Chatwoot capability before
EVO; unsupported runtimes refuse safely and leave live ingress unchanged.

## 2026-10-07 bounded roster lookup

Participating group discovery reuses one bounded account/inbox/native-peer SQL read for destination contacts and conversations when the existing import connection is available. Duplicate contacts/conversations or conflicting canonical bindings stop the operation. Native owner/membership and the registered silent capability remain required. Missing destinations still use the protected canonical API with fresh identity checks; no SQL writes, messages, read-state updates or provider sends. Without the import connection, retain the existing HTTP reader. Exact synthetic PostgreSQL checks cover cross-account/inbox isolation and duplicate identities.

### Participating group coverage and retained media reuse270

Group roster reconciliation trusts the authenticated fresh `groupFetchAllParticipating(false)` joined-group IQ after the bound inbox/capability checks. Community and LID metadata can omit the receiving number; this does not invalidate that server membership proof. No groups.update fanout or provider message send is introduced. History requests retain their existing explicit membership guards.

Missing group media first searches registered enabled routes on the same Chatwoot URL/account for the exact group/source/type/timestamp. Only stored bytes with the target's native size, MIME and SHA256 are reused; the target retains its author, direction, caption and source. Retained candidate snapshots are reread around the bounded storage read. Missing or conflicting source bytes still stop recovery; source/cache markers and native media rows are not fabricated. This avoids expired WhatsApp CDN pointers when another participating inbox already retained the file.

Validation:20 focused cases, including exact PG roster scope lab, omitted receiver metadata, same group media copies, cross-peer/source isolation, corrupted bytes, provider transport and source-size limits; TypeScript and staged source lint. Production replay uses the existing guarded cached worker only.

### Missing plaintext edit originals (270)

Cached recovery classifies only validated MESSAGE_EDIT plaintext envelopes. When the original is absent from the authenticated native instance, it emits a version-bound unavailable-original proof and repeats the target/source check before acknowledgment. History records the unresolved gap atomically with the checked source version. It does not import the edited text as a new message, change existing messages or send anything to the provider. Existing originals require explicit reconciliation; unknown envelopes and changing identities still stop. Release the paired History proof-v4 receiver first. Focused synthetic tests cover exact typed plaintext shapes, identity conflicts, stale sources and receiver tampering.

## Bounded atomic history inserts (2026-10-08)

Production group recovery hit PostgreSQL cancellation (57014) on a 250-row message INSERT under the existing five-second statement limit. `chatwoot-import-helper.ts` now builds at most 50 rows per INSERT while retaining one serialized transaction, inbox/peer advisory locks and a single final COMMIT for the entire batch. Any later statement error rolls back every chunk; no cache/source acknowledgement or transaction deadline was relaxed. Reapply the chunk builder and transaction loop together after upstream updates. Tests `tests/chatwoot-history-insert-budget.test.ts` prove real PostgreSQL121-row chunking, zero-write duplicate replay and full rollback when the third statement fails. TypeScript and focused ESLint passed. No schema or configuration changes; rollback restores only statement size.

## Retained Chatwoot group video bytes (2026-10-08)

When an exact native group video has canonical embedded SHA256, size and MP4 MIME but no native Media row, recovery can reuse its existing Chatwoot attachment from a registered enabled route in the same account and trusted URL. Bounded native source/peer/type/timestamp candidates authorize the copy; native and Chatwoot directions must match for that copy, while the target retains its own direction, author, timestamp and caption. The authenticated indexed source lookup yields an exact attachment's signed ActiveStorage proxy URL. Both HTTP reads stay on the trusted Chatwoot origin with redirects disabled and fixed byte limits. Native/CW/route snapshots are reread, and actual bytes must match native SHA256 and length before the existing guarded importer can write. Legacy receive timestamps are snapshot-checked without being represented as native timestamps. No Media row, caption, placeholder, provider download or source acknowledgment is fabricated.

Readonly production evidence verified a retained 4,910,865-byte MP4 through the exact proxy path and independently matched its native SHA256; the source-only patch requires EVO release, with existing CW proxy support and no schema or configuration changes. Four authorized CW copies passed the same metadata validator using real private local fixtures; none of those fixtures is committed. Focused synthetic tests: 14 passing, including literal service/native/CW/route rotation, ambiguous copies, foreign identity/account/MIME, unknown or corrupt digest, forbidden reads and untrusted URLs; source TypeScript and ESLint passed. Preserve this utility and its service integration when rebasing; rollback restores strict refusal when native retained media and the provider pointer are unavailable.

Retained-byte qualification uses source ID, group, native SHA256, length and MIME. Per-instance receive timestamps may differ, and multiple native rows or stored messages do not inherently make bytes ambiguous. Every candidate native row must retain a valid positive timestamp and agree on source/group/type, canonical digest/size/MIME and its own CW direction. The target keeps its original timestamp, full source/version guard and caption. Requery the entire bounded native source scope and CW copy scope after the proxy read, so inserted or changed copies stop the batch before any import. Actual private evidence has eleven native copies with receive offsets of 0–29 seconds and an identical 5,550,459-byte MP4 digest; focused synthetic coverage reproduces those eleven offsets, duplicate native/CW copies, conflicting duplicate directions/digests and newly inserted rows. Sixteen media tests pass. There is no destination selection relaxation for edits or any copying of message content.

## Reuse authenticated stored group files (2026-10-08)

The existing retained Chatwoot video byte path also accepts native documents, images, audio and stickers. A stored copy must belong to the same account and canonical provider group, match its own native source identity/direction, and agree on native MIME, SHA-256 and byte length. Receive timestamps may differ by inbox; captions and target direction remain from the target native envelope. Both native and destination snapshots are reread before import; trusted Rails proxy reads prohibit redirects and privileged API headers. Expired provider URLs can therefore reuse an already stored PDF without a provider download. Missing, conflicting or corrupt byte authority still refuses. Reapply the service media selection and helper/test checks together. Rollback restores video-only reuse without changing stored data, routing or recovery markers.

### Observed associated JPEG children and missing-original edit deltas (274)

A closed native associated-child image wrapper selects image display, JPEG decryption and SHA256/length/MIME-verified bytes while the full original wrapper tag and native source snapshots remain unchanged. Retained CW byte reuse includes associated children under the same scoped ownership, source identity, direction, digest, attachment API and before/after snapshot guards. Unknown wrapper/descriptor keys and unproved bytes refuse; no reaction, caption or source payload is rewritten.

Version4 missing-original edit proofs also cover the observed JPEG delta and typed zero-valued text-preview metadata. The service requires independently empty same-instance target queries, recaptures full source/version/absence proof before acknowledgement and retains an explicit durable unavailable-original gap. It never applies the edit body or claims full recovery. Present/ambiguous originals, changed direction/peer, source rotation and unknown fields refuse. Release the paired History receiver first; no schema change. Verification:28 focused Node26 tests, TypeScript and scoped lint, actual private retained-format classification (all paused candidates known); normal build/hooks.

The bounded ciphertext-only SDK dispatcher now supports Node26 fetch's controller/response callbacks as well as the installed legacy interface. A reproduced `handler.onConnect is not a function` TypeError is fixed without another provider request, broader URL authority or deadline change. Actual SDK JPEG/WAS decryption regressions validate native hashes and exactly one ciphertext GET under Node26.

### Guarded own-device media pointer refresh (275)

The official `getBase64FromMediaMessage` endpoint now recognizes the installed SDK's actual `Boom.output.statusCode` for HTTP403/410. The former SDK retry inspected `error.status`, so expired media bypassed its own-device receipt and merely failed another CDN read. This endpoint requests stock `updateMediaMessage` once, under an exact instance/source/peer/direction and native-envelope proof; it never sends an ordinary chat or group message. The 45-second operation includes the source read, rejects late receipts before a new download, and bounds returned bytes by the native length and 64MiB cap. Native SHA256, MIME metadata, caption, reply context, key and timestamp must remain unchanged.

After authenticated bytes are read, only the fresh HTTPS WhatsApp URL/directPath are persisted to the exact admitted native primary key, guarded by the full message/key/type/timestamp compare-and-set and independent readback. The ordinary SDK update event does not persist these pointers itself. Cached history apply remains unchanged and never performs this refresh: operators must capture the new native/cache versions and destination again before an official job resume. Never replay a timed-out receipt or unproved pointer write. Synthetic tests cover real SDK403, encrypted JPEG decryption, own-device receipt shape, changed metadata/identity, ambiguity, corrupt bytes, timeout, source rotation and failed CAS/readback. Rollback restores prior official endpoint behavior; no schema or runtime configuration changes.

### Canonical media retry key decoding (276)

The installed SDK receipt HKDF requires a 32-byte key. Persisted native media JSON stores that key as canonical base64; passing the string directly produced an empty SDK key derivation input and an unauthenticatable receipt. The qualified refresh path now decodes the already-validated key only in a detached SDK message. Canonical source JSON, its full version guards, caption, author, reply and timestamps remain unchanged. No cached-apply fallback, deadline extension or automatic provider retry is introduced.

A deterministic installed-SDK regression proves the raw string receipt fails authentication under the native key, the decoded receipt authenticates the exact original stanza, and neither original nor input message JSON is mutated. Focused refresh coverage now has 25 passing cases; actual provider refresh requires a fresh guarded operator request after immutable release.

### Omitted native album counters (276)

The installed protobuf represents omitted optional album counts as absent JSON properties. Explicit container-only accounting accepts those omissions without inferring children or importing a visible message. A version3 durable proof records nativeImageCountPresent/nativeVideoCountPresent and the exact original source JSON/hash; zero is only the bookkeeping bound when a count is unavailable. Existing explicit-count version2 proofs and legacy child-preservation rules remain unchanged. Explicit null, malformed counts, nonzero video counts and unknown payload keys refuse. Release the paired History version3 receiver first; no schema migration or provider action.

Verification: 44 focused synthetic album/format cases, including actual installed protobuf omission, preserved JSON, changing presence/source, explicit malformed counters and unchanged legacy refusal.

### Silent roster binding repair (276)

The scoped bulk roster lookup now retains whether an existing conversation has an exact provider binding. Apply routes an unbound existing group through the protected canonical resolver and requires the same conversation ID; dry-run and already bound groups do not write metadata. Authenticated joined-group membership, account/inbox/contact/peer checks and conflict refusal remain unchanged. No messages, source payloads or provider sends are created, and no schema change is required.

Verification: nine focused synthetic tests pass, with the optional isolated-PostgreSQL case not enabled; the new cases cover dry-run, unbound repair, bound reuse and rotated canonical ID refusal. TypeScript, scoped source ESLint and formatting pass.

### 2026-10-08 — Direct migration connection

- `runWithProvider.js` accepts an optional `DATABASE_MIGRATION_CONNECTION_URI` only for `npx prisma migrate deploy`; application and client-generation connection environments stay unchanged.
- This avoids session advisory locks on transaction poolers without disabling migration locking or rewriting configured connection URLs. The deployment script no longer prints a database URL.
- Focused synthetic subprocess tests cover scoped migration override, absent override, generate/dev commands, provider selection and error handling.

- Recovery-only retained message-list and signed attachment GETs allow 60 seconds; write requests remain 30 seconds and tagged verification reads retain 15 seconds. Identity, SHA/size, no-redirect and response byte bounds remain unchanged. Existing literal service tests verify both read deadlines and refuse rotated source/CW/route snapshots.

### Empty group conversations follow message ingress

Group roster discovery reports missing member groups without creating empty
conversations, including automatic connect/join/reconnect reconciliation. Existing
canonical conversations and their bindings remain reusable; roster-only reconciliation
does not call a create-capable resolver even when a binding is absent. Real supported message
ingress/history resolves the account/inbox/provider peer through the existing shared
canonical bridge after content is available. Group reactions/edits require an existing
original destination and cannot recreate a deleted empty card. Contacts, native source
rows, media, sessions, read cursors and history checkpoints are retained.

### Durable native inbound delivery (281)

Supported native ordinary live notifications are persisted in a separate
`ChatwootInboundDelivery` ledger before Chatwoot access. Failed or unknown receiver
outcomes remain pending and retry after 20 seconds with two background receiver
writers. An atomic process lease, renewal and database receipt preserve pending
work across process restart. This is an inbound Chatwoot bridge, not the WhatsApp
outbound queue; it makes no WhatsApp sends or automatic replies.

Every retry verifies the original instance/provider route and connected native
session, rereads the latest exact native peer/source/direction payload, resolves
its canonical account/inbox conversation and queries indexed scoped source aliases
before any message POST. A unique matching destination can satisfy a lost ACK;
foreign, private, changed, deleted, ambiguous or missing-media destinations remain
pending. Native back-pointers use exact source-version CAS after receiver readback;
source content, cache/history processed markers and native records are retained.
Successful-only in-memory delivery receipts no longer cache empty results.

Both supported database provider schemas add the same ledger and pending index.
Production deployment runs the stock migration through the configured direct
migration connection; application pool/session credentials are unchanged. Focused
synthetic cases cover timeout/502/restart/lost ACK, multi-inbox groups, source edits,
route changes and identity conflicts. An isolated PostgreSQL test exercises the
actual generated Prisma delegate, concurrent claims, expired leases, inbox CAS,
receipt owner checks and persistent source JSON.

### 2026-10-09 — Native client edits normalized by Baileys

The pinned SDK emits client edits as `messages.update` with `message.editedMessage`.
Handle this shape before delivery-status dedup and share the guarded native edit
adapter with protocol-edit upserts. Resolve one original by instance, source key,
direction and exact peer, allowing only the original's explicit typed PN/LID aliases.
Serialize edits by the original native identity; same-second different bodies remain
ordered, stale edit epochs cannot replace newer content, and success dedup requires
both native persistence and a real Chatwoot edit ACK. Edit-specific receiver failures
propagate rather than being swallowed; no client or ACK leaves the event retryable.

Replace only native visible text/caption, preserving original timestamp, native key,
secret/context, media descriptors, reply metadata, read state and destination mappings.
Empty media captions are valid; unavailable text or changed file authority refuses.
The existing privileged Chatwoot edit endpoint retains `skip_native: true`, updates
Edited attributes/realtime, and performs no WhatsApp send. No dependency, schema,
history marker or scheduler change is required.

Reapply the helper, update/upsert dispatch and edit-specific ACK handling together.
Run `tests/whatsapp-normalized-edit.test.ts`, `tests/chatwoot-provider-edit.test.ts`
and `tests/whatsapp-edit-restrictions.test.ts`, plus the pinned build/lint. Tests use
the literal SDK registration and callbacks with synthetic persistence/receiver
failures, exact aliases, 64-bit file sizes and original metadata preservation.
Rollback restores the previous handler implementation without changing retained
native rows or files; already persisted edit timestamps remain contextual metadata.

### 2026-10-13 — Confirm a cached document through the original live receipt

An older live document may remain pending after silent cached recovery because
cached ingress hashes the native-derived PN/LID history projection. Existing-owner
confirmation may accept that exact stock projection, without another message POST,
only after proving the queued and current document differ solely in valid typed
protobuf byte encoding and an added native HTTPS media locator. All other source
fields, including unknown nodes, remain in the comparison and hash. Unsupported
content, edited/changed sources and malformed bytes retain pending status.

The fallback additionally proves the current receiver binding, native source ID,
author, direction, epoch, visible content and reply references; requires the existing
stock authenticated full-storage SHA and measured-length proof; then independently
rereads the unchanged owner. Reported native length is retained, and never substitutes
for actual physical bytes. Native source CAS, retry/lease loss and atomic queue
`finish` remain the existing delivery path. There is no manual ledger/processed
update, dependency/schema change, provider send or history-recovery replay.

Reapply the document projection helper and asynchronous existing-owner confirmation
together. Focused inbound service/queue/cached-media tests cover exact aliases and
byte encodings, semantic/receiver/source/time/reply conflicts, physical failure,
owner rotation and lost finish lease. Rollback removes this fallback; retained
native content, files and original live payloads remain available, and unresolved
receipts resume the prior fail-closed behavior.

### 2026-10-13 — Repair proven dangling history contact-inbox mappings

History reconciliation can recover a missing LID/PN alternative only from bounded,
same-instance stored native key pairs. It rejects contradictory alternatives and
rereads the exact evidence under the canonical owner lock. A retained native
contact-inbox source pointer may be replaced only when its former scoped Chatwoot
ContactInbox is absent and its message, inbox and conversation pointers already
match the unique current canonical owner. Existing conflicting owners remain
errors. Native pointer preimages are fenced and updated through the existing
transactional repair path; native keys, source bodies and processed ledgers remain
unchanged. The native peer lookup requires its verified expression index before
production acceptance. Focused tests include missing/ambiguous evidence, existing
wrong owners, pointer/source races and dry-run behavior. Rollback removes the
helper fallback while retaining the repaired correct mapping and original history.

### 2026-10-13 — Preserve retained templates with mixed visible buttons

Retained hydrated JPEG templates may contain zero-based quick-reply buttons, and
plaintext hydrated templates may mix quick-reply and URL buttons. Accept only
closed typed button unions, unique bounded indexes, nonempty native IDs/labels,
HTTP(S) URLs without credentials and the existing complete JPEG descriptor.
Retain title, body, footer, a distinct image caption and all visible button labels
and URLs. Preserve the complete native template metadata; never execute buttons.
Native-flow text/JPEG templates may have one to three individually validated URL
CTAs. Unknown actions/fields, malformed later buttons and foreign media refuse.

The existing stock history renderer, original quiet multipart and cached-media
proof paths perform delivery. No native key, author, epoch, secret/context, file
payload or processed marker is rewritten by the decoder. Focused tests exercise
literal source selection, SQL projection and silent media service persistence,
full byte SHA, scoped ownership, immutable original metadata, repeat dedup and
stale/foreign/malformed refusals. Rollback restores the previous decoder; retained
native payloads and already imported messages/files remain available.

Mixed album headers remain unsupported in this change. Declared counts and
matching association IDs alone do not establish nested parent peer authority or
normalize sender-relative direction. Container accounting must remain separate
from independently proven child bytes and from any complete-album claim.
### Direct incoming mixed-album container preservation

The observed native 3-image/1-video direct album may preserve its container through
stock selected-history bookkeeping only after the current authenticated receiving
instance proves the nested sender-relative parent peer is its own LID. The local
parent and all four children retain their original incoming peer/direction, exact
parent ID, native versions and unique scoped Chatwoot destinations. Group parents,
foreign owners, incomplete sets, caption/file-link changes and final-read rotation
refuse. No native key normalization, content write, file upload or provider action
occurs. Version4 binds complete native and protected destination snapshots, while
explicitly making no new physical-byte completion claim; independent byte receipts
remain separate. H40 requires the paired version4 validator before acknowledging it.

### Exact empty-caption NULL presentation in mixed bookkeeping

Existing PostgreSQL NULL message content is accepted only for an absent or exact
empty native caption, without changing the raw row or file. Missing content
fields, malformed native captions and nonempty mismatches still refuse. Literal
PostgreSQL-shaped fixtures retain JSON-string attributes and raw NULL content.

### 2026-10-20 — Bound derived Signal caches without transaction timers

The pinned controlled Baileys release is unchanged. An integrity-bound npm
postinstall repairs only the LID mapping and migrated-session LRU declarations:
10,000 entries each, existing three-day sliding TTL, lazy expiration without
per-entry timers. Those timers retained AsyncLocalStorage Signal transactions.
Eviction falls back to persistent Signal keys; no identity/group recovery,
session storage, transport, or message semantics change. The script verifies
both original SHA-256 values before writing, accepts its exact prior result,
and refuses dependency drift. Production Docker copies it before npm ci; its
Docker/scripts location is covered by the immutable runtime input hash.
Rollback is the preceding immutable EVO image; no data rollback is needed.

## 2026-10-22 — Clean future WhatsApp group message bodies

Remove obsolete phone/name text prefixes from new inbound group text and media captions; the native v2 participant sender is already displayed by Chatwoot. Source IDs, native identity, ingress attributes, mentions, replies, attachment bytes, queues and outgoing delivery are unchanged. Native retry reconciliation compares the same undecorated projection. No history update/backfill/job is run; previously stored messages are untouched. Legacy formatter retained ONLY for read-only reconciliation of a pre-upgrade interrupted delivery; never used for a new write. Upstream conflicts: keep clean content in live text/media and durable reconciliation paths. Rollback requires reverting all three projections together. Focused checks: chatwoot-group-display, chatwoot-inbound-service, native ingress/reply/mentions contracts and ESLint; shared Linux lab and immutable release readback.

Release dispatch binds receiver_revision=2bfeb71cc529a4b21ded6dd85ec13dfb05997dac; native receiver validation rejects changed/missing/non-main revision before the Environment-bound deployment. Closed packaging manifest updated; no host or provider configuration changes.


## 2026-10-26: lightweight instance inventory

`GET /instance/fetchInstances?includeCounts=false` skips the Message/Contact/Chat
relation aggregates. Omitted or `true` preserves the existing full response and
exact counters. All other instance fields and integration settings remain unchanged;
connection state is read fresh on each request, never cached. Only `_count` is
absent in the opt-in response. The same global/instance-key authorization and
name/ID/number paths apply. Invalid values, including repeated/structured query
parameters, are rejected with the existing BadRequestException contract.

Owner: infrastructure optimization request, 2026-10-26. No schema, provider,
Baileys, message delivery, history, or queue retention change. Existing Manager
UI callers require counters and are deliberately unchanged. Health-only callers
may opt in after this server release; deploy server before consumers. Rollback
consumers first if their acceptance requires the no-count guarantee (older servers
ignore this parameter and return the larger full response). Reapply the small
router/controller/monitor delta during upstream merges.

Focused regression: `npx tsx --test tests/instance-inventory.test.ts`; local real
Prisma synthetic comparison must demonstrate equal fields and zero count SQL in
lightweight mode before release.

**2026-11-25: cached counters.** The full response keeps `_count`, but it no
longer comes from Prisma's `_count` include, which joined a COUNT over every
Message row of every instance on each call (prod 11-17..11-25: 2,827 calls,
1.08 s mean, 72 s max). `InstanceCountCache` (`src/api/services/instance-count-cache.ts`)
serves counts up to 5 min old from memory. Between 5 and 60 min old, it serves the
cached counts and starts one background refresh. Older or missing counts are
recounted before the answer, and concurrent callers share that recount. A
refresh is three `groupBy instanceId` counts restricted to the listed ids.
Connection state and integration fields are still read fresh on every request.
Reapply: keep `instanceInfo` free of the `_count` include and merge counts from
the cache.

### Single production bundle (same optimization release)

`tsup.config.ts` now builds only `src/main.ts` as CommonJS. `package.json` and
Docker have always executed `dist/main.js`; no internal `dist/api/...` or ESM
entrypoint is consumed by the application. Keep minification, source maps,
translation copying, typechecking and all runtime dependencies unchanged.
The old 1,007-file / 564,558,034-byte `dist` becomes five files / 3,605,241
bytes. The complete old and new `main.js`, `main.js.map` and all three runtime
translation JSON files have identical SHA-256 hashes on the same source.
This is a build-output reduction, not a claimed runtime memory improvement or
compressed image-size measurement. Upstream reapply must preserve the single
entrypoint and repeat artifact comparison plus an isolated built-API boot test
if build settings or dynamic imports change. Rollback restores the old config;
there is no data/schema migration or Baileys change.

### 2026-10-26 security-release qualification

Owner explicitly added the latest Node CVE check to this optimization PR.
[Node 24.22.1, released 2026-10-21](https://nodejs.org/en/blog/release/v24.22.1)
fixes CVE-2026-106069, CVE-2026-106072, CVE-2026-105482, CVE-2026-105483,
CVE-2026-111497, CVE-2026-105481, CVE-2026-106074 and CVE-2026-106073.
It includes OpenSSL 3.5.9 and built-in Undici 7.30.1. Read-only production
preflight already observed those three patched versions; this is not a claim
that production still runs vulnerable Node. Its separate npm Undici was 7.16.0.

Production builder/final images now pin the official Node 24.22.1 Alpine
multi-architecture digest; lab pins its official Bookworm-slim counterpart,
and `.nvmrc` documents the same version. `verify-node-runtime.cjs` rejects any
other Node/OpenSSL/built-in Undici/npm Undici combination at image build time.
The direct npm Undici dependency is pinned to 7.30.1 with registry integrity;
only the root dependency entry and that package's lock entry change. Controlled
Baileys/libsignal source and integrity are unchanged. Existing native HTTP/media
boundary tests, full local EVO regression, a production-platform image build,
isolated built-API smoke and actual image/process version readback are required.

This qualification covers the named Node release and direct HTTP client; it
is not an assertion that the whole dependency graph or Alpine image has zero
other CVEs. Full npm audit is retained separately, including remaining inherited
findings; no audit suppression or major-version blanket upgrade is introduced.


## 2026-10-26 holistic hot-path follow-up

Independent diagnostic review of deployed main132c3882 identified five ranked
items. This follow-up fixes bounded, independently testable behavior:

- unread Chat selection uses the existing `(instanceId, remoteJid)` unique key;
  another instance's counter is never overwritten for a shared peer;
- live and polled inbound deliveries share two active receiver slots, after
  durable enqueue; overflow holds neither a lease nor an extra in-memory queue;
- one long-lived PostgreSQL pool survives idle-client errors and lets pg-pool
  replace failed clients, preserving existing clients' shared pool identity;
- disabled diagnostic formatting is lazy; INFO message receipts contain bounded
  metadata instead of serializing the complete native media/message envelope.

No schema/index migration, retention, source payload deletion, Baileys upgrade,
retry policy or provider transport change. Additional read-state indexes remain
unselected: production plan/write-overhead qualification is still required.

The dominant inventory consumer is the separate bbc-automation sender. Its
companion PR removes idle polling, uses `includeCounts=false` only when needed,
and retains two fresh open observations before transport. The default EVO
inventory API and exact counters remain unchanged for other consumers.

Focused tests: `tests/hot-path-performance.test.ts` and
`tests/chatwoot-inbound-queue.test.ts`. Optional real PostgreSQL fixtures are
restricted to an isolated synthetic database; they kill one idle test connection,
verify replacement in the same pool, and exercise direct/group read-state
boundaries across two instances. No production/provider messages are tests.


## 2026-10-29 — WhatsApp peer names, not outbound sender labels

EVO owns names in live ingress, imported contacts and stored/cached history.
`utils/whatsapp-contact-name.ts` rejects exact Você/Voce placeholders, separates
incoming sender names from outgoing office names, and prefers Baileys `notify`
(the self-set profile name) before saved address-book/verified fallbacks. Group
subjects and message display pushName remain unchanged. History metadata donors
now require explicit incoming direction; existing source locks/fingerprints remain.
Live provider conversations can fill a placeholder/number when a real incoming
name arrives. Contact imports/enrichment preserve existing non-placeholder names.
No schema, feature flag, dependency, PN/LID routing, or provider send changes.

Focused checks: `npx tsx --test tests/chatwoot-contact-names.test.ts
tests/chatwoot-contact-sync.test.ts tests/chatwoot-history-sync.test.ts
tests/history-memory-budget.test.ts`, `npx tsc --noEmit`, affected-source ESLint.
Reapply at profile extraction, live peer creation/update and both history donor
paths when upgrading upstream; remove only when upstream enforces sender direction
and preserves real/manual names at these boundaries. Rollback restores prior source;
historical placeholder repair is a separately reviewed, reversible one-off operation.


## 2026-10-30 — Native history ingress without periodic full scans

Baileys history packets (including syncType 0/2/3/6) and append arrivals persist
native source plus delivery intent atomically in batches of 50. Existing source
rows can acquire missing intents; exact live/confirmed receipts are never reset.
The existing indexed inbound ledger adds a `history_pending` lane: at most seven
live and one historical row per poll, still two shared receiver writers. History
uses the destination-aware v2 importer with source/destination proofs, physical
media verification and silent historical writes, never live callbacks. Route
import window, ignored JIDs (including resolved aliases) and groupsIgnore remain
enforced at admission and the importer write boundary. Native source identity
includes peer and direction, not only WAID. Append retains the configured native
S3 capture without running live automation. Receiver ACK requires content/time
and actual stored attachment SHA-256 proof, including legacy untagged attachments
through the existing bounded trusted proxy. No schema, new daemon or cron.

Keep CHATWOOT_MANAGED_HISTORY_RECONCILIATION_ENABLED=true: it suppresses legacy
startup/full-history/30-second scans, but no longer suppresses received history
packets. Full reconciliation remains an explicit local on-demand operation.
Only MESSAGE_EDIT protocol records enter edit handling; per-message failures
no longer discard the remainder of an upsert batch.

Tests: history-ingress (including isolated real PostgreSQL rollback/restart/ACK),
inbound queue/service, normalized edits, memory budget and cached media. Synthetic
fixtures do not establish production latency or completeness of provider history.
Reapply these ingress and ledger changes only while upstream lacks atomic native
history delivery. Rollback to the previous immutable image leaves history_pending
rows durable but undrained; retain them for forward recovery, never rewrite them
as live pending jobs or clear confirmed receipts.

## 2026-10-31 — incoming image sender-key transport copies

The local two-account WhatsApp → Chatwoot acceptance found two persisted native rows for one incoming image/peer/stanza: the exact provider-original image and a sender-key retransmission with a later transport timestamp. The prior source check treated this as conflicting content and left delivery pending.

`resolveInboundNativeBody` now accepts that pair only for ordinary incoming images, with an exact original anchor after canonical protobuf-byte representation and identical image/context/sender/peer identity in every source. Only the sender-key envelope and retransmission timestamp differ; the frozen original timestamp/payload are delivered. Changed caption, file hash, media key, participant, edited/outgoing events, missing original anchor and a third source remain fenced. Native row CAS, source-roster rotation, receiver attachment verification, authentication and the two-receiver lease limit remain unchanged.

The existing bounded native lookup (`take: 3`) and hash comparison are retained; no additional query, persistent cache or retry/send path is added. Focused tests cover the literal consumer, immutable financial-independent ingress and negative media cases. Synthetic local receiving-account attachment readback is separate from production delivery/latency evidence. Reapply this helper delta only while upstream lacks equivalent native transport reconciliation; rollback removes it without data migration and leaves uncertain deliveries pending.

### 2026-11-01 release regression fixture

The native LID-alias lock test now supplies the existing contact name used by
its confirmed-contact path. It does not accidentally invoke the independent
Prisma missing-name lookup through an incomplete fake. Production alias,
identity, name lookup and message delivery behavior are unchanged. Verify the
full unit suite and TypeScript/build before releasing the transport-copy change.

### 2026-11-10 inbound ledger convergence (stage 1)

Production held 2,457 undelivered rows (1,938 group messages) with retry counts
up to 9,275. Causes and changes:

- One source, two byte encodings. The native `Message` row keeps protobuf bytes
  as base64; the frozen ledger payload keeps JSON of a `Uint8Array`
  (numeric-key objects). The old normalizer knew only eight field names, so
  `thumbnailSha256`, `streamingSidecar`, `scansSidecar`, `waveform`, ... and the
  history path (raw hash `find`) compared different encodings of the same
  source. `canonicalInboundBody` converts every byte shape; source identity
  (`inboundSourceIdentityHash`) additionally ignores download locators
  (`mediaUrl`, media `url`/`directPath`/`mediaKeyTimestamp`). Delivered bodies
  use base64 bytes, which Baileys can decrypt (numeric `mediaKey` gave
  `bad decrypt`). Receiver stamps written from either encoding of the same
  source are accepted; any other stamp still refuses.
- Sender-key-only blank copies are transport, not messages: not enqueued, and
  existing rows close as `ignored` (`InboundTransportOnly`). Different content
  under the same key reopens an `ignored` row.
- Reaction rows stored under the content key are not content candidates.
- A native row that was never written (the upsert handler threw after the
  ledger commit) leaves the frozen payload as the only source; the handler now
  persists the row even when Chatwoot forwarding fails. A row under the same
  WhatsApp id with another peer/direction still refuses.
- The importer-stamp projection covers image/video/audio/sticker, not only
  documents; full stored-byte SHA/length verification is unchanged.
- Queue: bounded backoff 2 s, 5 s, 15 s, 30 s, 60 s, then 5 min; after
  `CHATWOOT_INBOUND_FAIL_AFTER_MS` (24 h) the row becomes `failed` with its
  `lastErrorClass` and a `chatwoot_inbound_failed` error log. Concurrency
  `CHATWOOT_INBOUND_CONCURRENCY` (10), one in-flight delivery per
  instance+peer, history one per instance (importer writer) and at most half
  the slots. Never-attempted live rows are fetched before live retries, history
  only fills what live leaves. `chatwoot_inbound_latency` reports p50/p95 of
  WhatsApp timestamp to confirmed and ledger-commit to confirmed per lane every
  minute. Exactly-once is unchanged: every attempt still reads receiver owners
  before any POST.

### 2026-11-20 fair history lane, attempt cap, paced LID reconcile

- **Already-present history rows confirm by identity.** A history row whose
  source the importer finds already in the inbox (outcome `existing`, written
  earlier by live delivery) is confirmed when source, inbox, conversation,
  binding peer, direction, non-private and non-deleted match. Its `created_at`
  is the live arrival time (seconds to hours after the WhatsApp timestamp) and
  its content uses the live format, so neither is compared. Imported rows keep
  the exact timestamp/content check. Before this, 4,488 p-katya rows that were
  all in Chatwoot already retried every 5 min for two days
  (`InboundHistoryDestinationUnconfirmed`).
- **Fair history selection.** `due()` groups due history rows by instance
  (oldest first) and takes up to 2 rows of each, interleaved. One large or
  failing backlog no longer holds the lane for the other numbers.
- **History attempt cap.** A history row is `failed` after
  `CHATWOOT_INBOUND_HISTORY_MAX_ATTEMPTS` (12) attempts; receiver outages
  (`AxiosError`) do not count. The row keeps its real `lastErrorClass`, and
  `result.reason = attempts_exhausted` (age cap: `age_exceeded`). The
  `chatwoot_inbound_failed` event carries `reason`, and
  `chatwoot_inbound_latency` reports `exhausted` per lane. History retries back
  off 5, 10, 20, 40, then 60 min.
- **LID reconcile.** `lid-mapping.update` no longer runs inline on the
  per-instance event queue. Mappings go to one process-wide scheduler:
  coalesced per instance+LID, one at a time, ≤2/s. A 429 pauses the whole drain
  (Retry-After, else 5 s doubling to 2 min) and requeues the mapping (5 attempts).
  Contacts are looked up in the Chatwoot database first (identifier, then
  phone), so a mapping without a provisional `@lid` contact costs no API call;
  the REST search/filter is only the fallback. Logs name the HTTP status and
  endpoint shape (`chatwoot_lid_reconcile_throttled|failed|drained`) instead of
  `ApiError: Generic Error`.

### 2026-11-10 idempotent receiver fast path (stage 3)

With `CHATWOOT_INBOUND_RECEIVER_IDEMPOTENCY=true`, live delivery skips the
pre-POST receiver owner read when the inbox capability
(`GET provider_conversations?inbox_id=`) advertises
`message_source_idempotency_contract_version: 2026-11-10`. Chatwoot then
returns the existing message for a replayed `(inbox_id, source_id)` or
answers 409 for a different owner. The capability is cached for a minute per
inbox; an error or a missing version means the verified path. The post-POST
owner confirmation, ack/id match and native pointer CAS are unchanged, and a
row whose previous attempt ended with an `InboundReceiver*` class always takes
the verified path. Per-chat ordering comes from the queue. The ledger ack
records `receiver_path`.

### 2026-11-10 inbound recovery tool (stage 4)

`node dist/chatwoot-inbound-recovery.js` (inside the evo-api container) reads
`pending`, `history_pending` and `failed` ledger rows and their native
`Message` rows and predicts, with the delivery rules, whether each row will
deliver, confirm an existing Chatwoot owner, deliver from its frozen payload,
close as transport, or stay blocked. The default is a read-only report of
aggregates (masked instance hashes, no ids, peers, names or text) with a plan
hash. `--apply --confirm=<planHash>` requeues exactly that plan: each row
returns to its own lane (`history_pending` stays history and goes through the
silent importer), `nextAttemptAt` is spaced oldest WhatsApp timestamp first,
and the update is a CAS on state, attempts and an expired lease. Requeued rows
carry `InboundReceiverRecoveryRequeued`, which keeps them on the verified
receiver path (owner read before any POST), so a message Chatwoot already has
is confirmed, not created again. Filters: `--states=`, `--instances=`,
`--exclude-instances=`, `--errors=`. Terminal failures now keep their lane in
`result`; rows closed before that infer it from the WhatsApp-to-commit gap.

### 2026-11-10 media no longer available

A durable live delivery whose media bytes cannot be obtained definitively
(expired/undecryptable, refresh impossible or unqualified, re-upload refused,
bytes not matching the native SHA) is delivered as text: the caption, if any,
then `[Photo|Video|Audio|Voice message|Sticker — file no longer available]` or
`[Document “name” — file no longer available]`. Clearly transient errors
(network, 429/5xx, refresh CAS race) retry normally and fall back after 12
attempts; unclassified errors after 3. The text goes through the same
source-id POST, receiver confirmation and native pointer CAS. A later attempt
confirms an existing owner with no attachment and exactly that text, without
another POST. The ack and `chatwoot_inbound_confirmed` carry
`media_unavailable`. History deliveries keep the importer contract.

Media key bytes are passed to Baileys as raw bytes from any stored encoding;
the previous object conversion turned Buffer JSON (`{type, data}`) into two
zero bytes, a wrong HKDF key and "bad decrypt".

### 2026-11-10 receiver POST credential and present owners

Durable live POSTs (text and multipart) now carry the native bridge credential
and use the trusted receiver URL. Without it Chatwoot never applied its
create-or-return-existing contract: a replay hit the new unique index and was
answered 422 (`RecordNotUnique`), and an owner older than the index threshold
could be duplicated. The idempotent fast path is taken only on a row's first
attempt; every retry reads receiver owners before any POST. Receiver HTTP
outcomes become ledger classes (`InboundReceiverSourceConflict`, `…Rejected`,
`…Unavailable`, `…Refused`, `…Throttled`, `…Unreachable`), and
`chatwoot_ingress_failed` logs `status`, the Chatwoot `code` (identifier-shaped
values only) and a network code; never response bodies. An owner already in
the same inbox with the right identity whose content or payload stamp cannot
be proven closes as `already_present` (`InboundReceiverPresentUnverified`)
instead of retrying; identity mismatches still refuse.

## Inbound recovery: native-store gaps and the history-lane override (2026-11-11)

`dist/chatwoot-inbound-recovery.js` has a second mode, `--native-since=<ISO> [--native-until=<ISO>] --instances=<name>`.
It finds native `Message` rows in the window that are not linked to Chatwoot and have no ledger row (album photos
dropped before #181, messages lost around restarts), and plans one `history_pending` ledger row per WhatsApp key.
The silent history lane then delivers each one: it reads the Chatwoot owner first (an existing message is only linked),
keeps the WhatsApp timestamp and sends no notification or webhook. Messages younger than 15 minutes, Chatwoot-sent
outbound keys, ignored peers, transport stubs, controls, keys stored more often than the resolver accepts (identical
copies up to 4 resolve to one message since #184) and the unsupported types are reported but never planned. Dry run by default; `--apply --confirm=<planHash>` writes exactly the plan with `createMany
skipDuplicates`.

The ledger mode takes `--history-older-than-hours=<n>`: a live row whose WhatsApp message is older than that and that
still has its native source is requeued into the history lane, so an old message is not replayed through the live API
(notifications, automations, reopened conversations). `associatedChildMessage` is no longer predicted unsupported.

Unsupported types (owner decision 2026-11-11): lottie stickers, templates, buttons, interactive/list messages, polls,
product, order and event messages are not delivered to Chatwoot. The inbound queue closes such a row at once as
`ignored` with `InboundUnsupportedTypeSkipped`, before any receiver call, instead of retrying it for a day and ending
`failed`. Both recovery modes take `--skip-unsupported`: the ledger mode closes its `likely_unsupported` rows the same
way (CAS on state and attempts), and the native mode records them as `ignored` ledger rows so they stop showing up as
gaps. Both are part of the plan hash.

## HEIC/HEIF inbound photos become JPEG (C74)

Owner decision 2026-11-16: Chatwoot cannot preview iPhone HEIC photos, so inbound
HEIC/HEIF media is converted to JPEG before it reaches Chatwoot over HTTP or the
bus. `chatwoot-heic-jpeg.ts` detects HEIC locally (mimetype `image/heic|heif`,
`.heic/.heif/.hif` name, or ISO BMFF `ftyp` brand) and posts only those bytes to
the shared converter `POST $MEDIA_CONVERTER_URL/v1/media/jpeg` (the recognizer,
also used by the Telegram listener) with `Authorization: Bearer
$MEDIA_CONVERTER_API_KEY`, 20 s timeout (`MEDIA_CONVERTER_TIMEOUT_MS`). The JPEG
replaces the bytes and the file name gets `.jpg`, so the bus media ref and the
Chatwoot upload carry `image/jpeg`. The durable native byte proof runs on the
original bytes before conversion. Unset URL or key disables it; any converter
error keeps the original and logs only the error class. Cached-media recovery
imports (`recovery` uploads) are unchanged. Removal: drop the call in
`processWhatsappEvent` media branch and the util.

## 2026-11-16 — Chatwoot outgoing photos as one WhatsApp album (C84)

Behind `CHATWOOT_OUTBOUND_ALBUMS_ENABLED` (default off; off = the exact
pre-album plan and planned ids). One public Chatwoot message with two or more
photos/videos (Chatwoot `file_type` image/video, or a jpg/png/webp/mp4/3gp/mov/m4v
name when the type is absent; gif/svg/tiff/dxf/dwg stay documents) and at most
30 of them is planned by `buildChatwootOutboundParts` in upload order
(attachment id): the album container part (identity `album:<sorted ids>`) and all
its media stand where the first photo/video stands; every other attachment keeps
its place. The text is the caption of the first attachment in upload order (a
document, or the first album photo). Example: [PDF, photo, photo] → PDF with the
caption, album header, two photos.

The container is sent by Baileys `albumContainerMessage` under the same fence
and planned WAID. Its image/video counts come from the sender's own type
decision (`chatwootAttachmentSendType`: served content type, gif/svg/... as
documents) over its member parts; with fewer than two it sends nothing and ends
as `AlbumNotNeeded` (terminal, no retry). Members go through `mediaMessage` with
Baileys `albumParentKey` (remoteJid = resolved recipient) only when the header
row is sent (`callback_pending`/`completed` with its planned WAID) and the
member's own type is image/video; otherwise they go out as plain single media.
The container is never a Chatwoot delivery part: `messageStatus` drops it from
callback parts and reports `expectedCallbackParts`; a sent container with no
sent media is a failure, a failed container with sent media is partial success.
A loaded non-Baileys channel opts out. The legacy synchronous path
(`CHATWOOT_OUTBOUND_ASYNC_ENABLED=false`) still sends one message per
attachment. Removal: turn the flag off, drain retained album rows, then drop
the album planning block and the `payload.album` send branch.

## 2026-12-16 — A phone read covers the messages it names

When staff read a chat on the phone, WhatsApp sends a receipt that names message
ids. EVO resolves them to its own rows and tells Chatwoot the newest named message.
The read covers that message and older ones, never another one; when it is unclear
which message was read, the chat stays unread.

- Receipts (`messages.update` for direct chats, `message-receipt.update` for
  groups): one row update and at most one Chatwoot call per chat and event. The
  time of the read goes into the cursor only (one exception, last paragraph).
- The receipt and the row can call one client by LID or by phone id. A row counts
  when its chat id, its stored `remoteJidAlt` or the LID-phone mapping matches.
- A reply typed on the phone names nothing, so it covers messages of earlier
  seconds. Its cursor keeps the reply's own time: Chatwoot's
  `AutomatedReplyReadFilter` uses it to ignore automatic replies.
- A receipt is forwarded even if EVO's row is already `READ`: an automatic reply
  sets that status, while Chatwoot ignores the read.
- `<instance>_<chat>_<second>_<fromMe>` (5 minutes) now only saves repeated unread
  recounts and the same-second repeat of an own reply. Deadlocks of overlapping
  multi-row updates (40P01) are prevented by `ownerReadRunner`, one update at a
  time per chat. `tests/whatsapp-owner-read-postgres.test.ts` shows both.

Not covered: a read that arrives before the message row or its Chatwoot ids are
stored. Without the row nothing is sent; without the ids the newest older message
that has them is sent. A group read that names only messages EVO never stored (for
example undecryptable ones) still covers everything up to the time of the read, the
old rule; `whatsapp_group_read_unstored` counts receipts with such names (`stored: 0`
is that case), to decide whether it can be tightened. Polls and reactions are stored, so a read of them covers
the older messages.
