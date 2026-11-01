# Bounded public reconciliation, epoch protocol 4

Source contexts still review exact source and metadata parts. A source context
boundary now persists only a verified receipt manifest. Its CHECKPOINT_ACK is
transport acknowledgement with zero source coverage. It does not construct or
transfer a cumulative report capsule and cannot approve findings.

Final reconciliation first measures the complete capsule, requirements framing,
required output and reserve. A fitting direct call keeps the existing contract.
Otherwise the coordinator partitions **complete immutable public reports** into
ordered JSON pages. Each page is at most 72,000 characters and must also fit the
100,000-character whole-prompt envelope with requirements, response and reserve.
No original report, finding, coverage observation, limitation, dissent, scope or
acceptance obligation is shortened. At most 16 pages are supported; an atomic
report that cannot fit fails closed before any page call.

All pages and the final call use **one fresh native reviewer conversation**.
Every page must independently reconcile its observations with all earlier pages,
including higher-order scope interactions. There is no supplied successful page
candidate to echo. A successful page report has a substantive summary (at most
2,000 characters), scopeComplete:true for that public page only,
acceptanceComplete:false for the still-pending whole scope, no new issues or bug
closures, and an exact typed receipt. A rejected page, new concern, missing source,
supplement request, dissent or uncertain native outcome blocks the epoch. An
APPROVED page neither approves original child reports nor changes their verdicts.
Original unresolved findings remain unresolved in the final conservative result.

The final reviewer must continue that same native identity, recall all complete
public pages, and justify all interactions together. Page summaries are navigation
aids, not replacement facts. If earlier obligations or native context are missing,
the reviewer must reject; matching hashes do not prove understanding. The final
receipt binds the ordered page proofs and unchanged full aggregate. The existing
strict final contract rejects any new concern or altered finding, verification,
acceptance observation or receipt. Such responses remain immutable failed
artifacts for independent investigation; they are never corrected into success.

Page and prompt artifacts, response digests, source receipts, provider/model/effort,
native IDs and ledger attempts are rechecked before continuation and final
acceptance. Native structured SUCCESS, exit 0 and both EOFs remain enforced by
the unchanged adapter and public-proof gate. Correction is limited to malformed
transport receipts after known native completion, in the same conversation and
under the original per-call deadline. Cancellation, pending calls, exhausted
corrections, whole-run budgets and epoch deadlines retain their existing meaning.

For a new epoch the maximum allowance reserves source calls, source checkpoint
calls, at most min(sourceParts,16) page calls, and one final call, multiplied by
the existing correction allowance. Actual calls remain independently charged by
the global run budget. Explicit restart allowances are never enlarged; insufficient
remaining allowance fails closed. This bounds invocations and material sizes,
not the model's unobservable quality of reasoning or memory. Invisible provider
context compaction remains a risk requiring actual independent review.

## Resume and recovery

An accepted page has a durable exact ordinal, part-ID list, page digest, prior-page
proof digest, response and prompt hashes, native identity and completed attempt.
A safe pause between pages resumes the same identity and skips accepted pages.
Missing, duplicate, changed, foreign or uncertain page proofs cannot be adopted.
Neither resume nor correction replenishes call counters, correction allowances,
deadlines or time budgets. An interrupted page call cannot be replayed automatically.

Protocol 3 partial epochs, including the failed 72/79 epoch, cannot resume under
protocol 4. There is no 72-receipt migration. The existing explicit whole-review
restart supports an additional `expectedProtocolVersion:3` (or 2 for the already
supported older version), requires the original exact binding, unchanged source,
reproducible material and valid gate, and records all old receipts, counters,
failures, sessions and deadlines in epoch history. It discards partial evidence
for acceptance and reads all source again using fresh native IDs. Original total
run budgets and failure artifacts remain. A changed binding or exhausted global
budget requires a separately authorized fresh full run. Do not edit old run JSON
or blindly restart a review that already exceeded its material envelope.

The development task performs no live restart, server/DB write or AGY call. The
controller must prepare protocol-4-aware audit materials and provenance checks.
The existing controller verification helper assumes protocol-3 single-call final
reconciliation and must not certify paged evidence unchanged. Two independent
full reviews on the same frozen server source remain required. Passing fixtures
and this implementation are not actual AGY acceptance or bug closure.
