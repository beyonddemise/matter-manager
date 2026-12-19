# Lessons

Patterns worth not repeating, and the rules that prevent them. Added to after any
correction. Reviewed at the start of a session.

---

## L1 · Verify a test vector against an independent anchor before trusting it

**What happened:** the setup plan specified a reference Matter payload with Product ID
`0x8001`. Decoding the payload showed `0x8000`.

**Why it matters more than an ordinary mistake:** a wrong test vector is worse than no test.
The assertion goes green only once the implementation is bent to match the error, and the
error is then permanently protected by a passing test. Every future developer treats it as
verified truth.

**Rule:** a test vector must be corroborated by something outside the code that consumes it.
Here: the documented field values of the standard SDK test device, and the manual pairing
code `34970112332` derived through an unrelated algorithm. Two independent derivations
agreeing is evidence; recall is not.

**Applies to:** protocol constants, checksums, cryptographic vectors, fixture data,
"well-known" example values, and anything quoted from memory.

---

## L2 · Retire architectural assumptions at M0, not at the milestone that depends on them

**What happened:** the plan deferred verifying CouchDB's `_security` behaviour to M5. It was
checked at M0 in about twenty minutes. All eight assertions passed.

**Why:** had it failed at M5, the sharing UI, permission model and API would already have
been built on it. Cost of checking early: twenty minutes. Cost of checking late: a rewrite.

**Rule:** if a design rests on undocumented or lightly-documented third-party behaviour, test
it before writing code that depends on it. Then keep the test — this one is in CI, because a
future CouchDB upgrade that broke it would silently convert read-only access into
read-write, and no application-level test would notice.

---

## L3 · Verify the test harness before trusting a negative result

**What happened:** a bisect of CouchDB config files reported that *every* variant failed,
including a trivial two-line one. The real cause was that macOS has no `timeout` command, so
every probe exited 127 at the shell and matched nothing. The conclusion "all configs fail"
was an artefact of a broken harness.

**Why it matters:** a uniformly negative result is much more often a broken harness than a
uniformly broken subject. Acting on it means debugging the wrong thing, confidently.

**Rule:** when every case in an experiment fails identically, test the harness against a case
known to pass before drawing any conclusion. Prefer a positive control in the experiment
itself.

**Corollary:** do not assume GNU coreutils on macOS. No `timeout`, and `sed -i` needs an
explicit argument.

---

**Recurrence (M1-3, twice in one session).** Mutation probes reported `SURVIVED` twice when
the mutation had not taken effect. Once the replacement text landed in the wrong branch of a
ternary, so the guarded path was never altered. Once a `&&` written inside a double-quoted
bash string reached the file as `\&\&`, which does not compile — the run died before any test
executed, and the script's "no failures matched" check read that as a survivor.

A surviving mutant and a mutant that never ran produce the same silence. Before believing a
survivor, confirm the mutation is present in the file and that the suite actually ran: a probe
that reports `SURVIVED` for every input is indistinguishable from a thorough one.

**Fix, after the third occurrence (M1-5).** The probe moved out of the shell into a script
that applies the mutation in-process, asserts the pattern was actually found, and reports
three outcomes rather than two:

```text
caught        — N tests failed
SURVIVED      — the suite ran, M passed, nothing noticed
INCONCLUSIVE  — no test counts in the output, so the mutant likely did not compile
```

Separating the third case from the second is the whole point. Shell escaping had twice turned
a broken mutation into a silent "survivor", and each time the instinct was to go and weaken a
test that was in fact fine.

## L4 · zsh does not word-split unquoted variables

**What happened:** `A="-u admin:pw"; curl $A "$URL"` returned "Name or password is
incorrect". In bash, `$A` splits into two arguments. In zsh it stays one, and curl silently
misinterprets it. The error message pointed at credentials, not at the shell.

**Rule:** never pack multiple command-line arguments into one variable. Pass them literally,
or use an array. The failure mode is a plausible-looking error message from the wrong layer,
which is expensive to chase.

---

## L5 · Never bind-mount configuration into `/opt/couchdb`

**What happened:** mounting `couchdb-local.ini` into `/opt/couchdb/etc/local.d/` made the
container exit 1 with **zero log output**, which looked exactly like a config parse error and
sent the investigation towards the file's contents.

**Root cause:** the entrypoint runs, as root under `set -e`:

```bash
find /opt/couchdb \! \( -user couchdb -group couchdb \) -exec chown -f couchdb:couchdb '{}' +
```

A bind-mounted host file cannot be chowned. `-f` suppresses the *message* but not the
non-zero exit; `find` propagates it, `set -e` kills the script. Silent failure by design.

**Rule:** bake CouchDB configuration into a derived image with `COPY --chown`. Documented in
both Dockerfiles so the next person does not rediscover it.

**Generalisation:** when a container exits non-zero with no output at all, read the
entrypoint before theorising about the application. `set -e` plus a suppressed error message
is a common and invisible combination.

---

## L6 · Check for port conflicts before concluding a service is broken

**What happened:** `curl localhost:5984` returned a healthy CouchDB welcome while
`docker compose ps` reported the service was not running. An unrelated pre-existing container
owned the port, so the new container failed to bind and the health probes were reaching
someone else's database.

**Rule:** when a service appears to be simultaneously working and not running, check what
actually owns the port. Choose a non-default host port for a development stack so it can
never collide with an instance the user already depends on — and never stop or reconfigure
theirs to make room.

---

## L7 · An unauthenticated healthcheck needs an unauthenticated endpoint

**What happened:** CouchDB with `require_valid_user = true` returns 401 for `/_up`, so the
compose healthcheck could never pass. Anything with `depends_on: service_healthy` would have
hung forever with no useful error.

**Rule:** `require_valid_user_except_for_up = true` when `require_valid_user` is set.
Generally: check that a healthcheck's endpoint is reachable under the security configuration
it will actually run with, not the default one.

---

## L8 · Prove a quality gate can fail before trusting it

**What happened:** the coverage gate reported a confident **100%** while being entirely
incapable of noticing untested code. `coverage.include` was set to `src/**/*.ts`, which reads
as project-relative but resolves against the repository root. It matched nothing.

**Why it was invisible:** a glob that matches nothing is not an error. Coverage silently fell
back to measuring only the files the tests happened to import — which are, by definition,
the tested ones. Every file it measured was well covered, so it reported 100% and the
thresholds passed. A module with zero tests would not have appeared at all.

**How it was found:** by adding a module with real statements and branches that no test
imports, and checking the number moved. It did not. After the fix, coverage dropped to
93.61% and the thresholds failed — which is the gate working.

**Rule:** a gate that has never been observed failing has not been shown to be a gate. Prove
it by making it fail on purpose:

| Gate | Prove it by |
|---|---|
| Coverage threshold | Add an unimported module; confirm the total drops and thresholds fail |
| Lint in CI | Push a deliberate violation; confirm CI goes red |
| Type checking | Introduce a type error; confirm the build fails |
| A contract test | Break the contract; confirm the test catches it |
| A security check | Remove the control it protects; confirm it objects |

**This is the same principle as L1 and as watching a test go red first.** In each case the
failure mode is agreement-with-itself: a wrong vector, an unverified assumption, and a gate
that measures only what already passes are all internally consistent and quietly wrong. The
only defence is to force the negative case and watch it behave.

**Corollary:** treat "100%" and "0 problems found" as claims requiring evidence, not as
reassurance. They are equally consistent with a tool that is not running.

---

## L9 · A local green is conditioned on your machine's accumulated state

**What happened:** `npm run verify` passed locally and was reported as clean. CI then failed
immediately on `npm ci`: `Missing: @matter-manager/{api,data,web,e2e} from lock file`. Those
workspaces had been created *after* the last `npm install`, so the lockfile never learned
about them.

**Why local passed:** `node_modules` was already populated, so nothing forced npm to
re-resolve the dependency graph. The lockfile was stale and it did not matter — locally.
`npm ci` installs from the lockfile alone, which is exactly why CI uses it.

**Rule:** before claiming a clean build, run the command CI runs, not the one that happens to
be convenient. `npm ci`, not `npm install`. If the change touched `package.json`, workspaces
or dependencies, that is not optional.

**The wider pattern.** Each of these strips away a layer of state your machine is silently
contributing:

| Local convenience | What CI does | What it exposes |
|---|---|---|
| `npm install` | `npm ci` | stale lockfile, phantom dependencies |
| existing `node_modules` | clean checkout | anything uncommitted or untracked |
| warm build cache | cold build | missing generated files, stale artefacts |
| your `.env` | configured secrets | undocumented required configuration |
| your installed tools | container image | undeclared system dependencies |

"Works on my machine" persists as a phrase because the machine is genuinely doing part of the
build — invisibly, and for free.

**Relationship to L8:** L8 was about proving a gate *can* fail. This is about proving it is
being run under the conditions that matter. A gate that passes only because your environment
is doing half the work is not measuring what you think it is.

---

## L10 · Do not use `\s` in a shell `grep` that must run on both macOS and Linux

**What happened:** a CI guard meant to stop a literal npm token being committed to a public
repository was written as `grep -nE '_authToken\s*=' .npmrc | grep -qv '\${'`. Tested against
a deliberately planted literal token, it **passed** — reporting the file clean.

**Root cause:** `\s` is a GNU extension. BSD `grep` on macOS does not support it, so the first
grep matched nothing, the pipeline was empty, and the check reported success. It would have
worked on Linux CI and never on a developer's Mac — a guard that appears to work everywhere
while protecting only half the places it runs.

**Portable form** — as far as portability goes:

```sh
grep '_authToken' .npmrc | grep -v '[$]{' | grep -q .
```

`[[:space:]]` is the portable character class if whitespace matching is genuinely needed.

**But do not copy that line — it was later shown to be bypassable**, and the fix now lives in
`scripts/check-npmrc.mjs`. It accepts any line *containing* `${` anywhere, so a literal
token followed by a comment mentioning the variable passes cleanly:

```text
//npm.webawesome.com/:_authToken=REALSECRET # normally ${WEBAWESOME_NPM_TOKEN}
```

That is a second, separate lesson layered on the first: making the check *portable* did
nothing about making it *correct*, and fixing the platform bug felt like fixing the check.
A guard must match the whole value and reject everything it does not positively recognise —
fail closed, not "looks like it mentions a variable".

**Rule:** shell in CI runs on Linux; shell in a developer's terminal often does not. Stick to
POSIX constructs in anything committed, and test on the platform you actually use.

**Why this is L8 again, and worth noticing.** The guard was written *because* leaking a token
to a public repository is serious — and it was still shipped untested. Proving it by planting
a literal token took one command and found it immediately. **The checks written to protect
against the worst outcomes are the ones most worth making fail on purpose**, and the ones
most often trusted on sight because writing them felt like the diligent act.

---

## L11 · A negative test must actually change the input

**What happened:** verifying that CouchDB rejects tampered JWTs, the test replaced the final
character of the signature. CouchDB returned **200 and served the document**. For a moment
that looked like a signature-verification vulnerability.

**It was the test.** An ES256 signature is 64 bytes encoded in 86 base64url characters.
86 × 6 = 516 bits for 512 bits of data, so the final character carries 4 significant bits and
2 that are discarded. Changing `Q` to `X` decoded to **byte-identical** input:

```text
orig bytes: 64  tampered bytes: 64  identical: true
```

Editing a middle character, or the payload, produced `Bad signature` correctly.

**Rule:** for any negative test, assert that the input actually differs before asserting the
system rejects it. With encodings that have padding or normalisation — base64/base64url,
Unicode, JSON key order, trailing whitespace — "I changed a character" and "I changed the
value" are different claims.

**Why this one is worth remembering:** the bogus result pointed at a *catastrophic* finding
in someone else's code. That is the most dangerous direction for a test bug to fail, because
the conclusion is alarming enough to feel urgent and to get reported before it is checked.
The cost of confirming was one command comparing the decoded bytes.

**Companion to L3.** There, a uniformly negative result came from a broken harness; here, a
falsely positive one did. Both were resolved by testing the test rather than the subject.

---

## L12 · Change one variable, or you will blame the wrong one

**What happened:** while testing CouchDB JWT authentication, three settings were applied in a
single step — `authentication_handlers`, `jwt_keys`, and `jwt_auth.required_claims` — and
nothing authenticated. After a restart it worked. The conclusion drawn was *"`jwt_keys` is
read only at startup"*, and it was written into three documents and a verification script.

**It was wrong.** `jwt_keys` is applied **live**. The startup-only setting is
`authentication_handlers`. The restart had fixed the handler, not the key.

**How it surfaced:** the verification script was run a second time and failed its own first
assertion. Idempotency caught what a single run could not — the second run began with the
handler already loaded, which isolated the variable by accident.

**Rule:** when several settings are changed together and the outcome changes, no individual
setting has been tested. Isolate before concluding — set one, observe, revert, set the next.
The corrected finding matters operationally: keys being live is the difference between
zero-downtime key rotation and rotation that drops every replication.

**Why this was easy to believe.** A plausible mechanism was already available — a trusted
reference implementation calls `/_restart` after updating keys — so the wrong conclusion
arrived pre-justified. Corroboration is not confirmation: that project may restart for its
own reasons, or for an older version. It explained the observation without ever being tested
against it.

**Run a verification twice before trusting it.** A script that passes once may be reading
state its own previous steps created.

---

## L13 · Test every path to a property, not one path

**What happened:** `access.js` guaranteed that audit entries are immutable. The verification
suite asserted it, passed, and shipped. A reviewer pointed out that audit entries could be
**deleted**. They could:

```text
=== edit an audit entry (expect forbidden) ===
{"error":"forbidden","reason":"Audit entries are immutable."}
=== DELETE an audit entry ===
{"ok":true,"id":"audit:1","rev":"2-7754f99..."}
```

**Root cause.** A CouchDB deletion is `{_id, _rev, _deleted: true}` and carries *no other
fields*. The validation function returned early on `_deleted`, then checked `newDoc.type ===
'audit'` — which is never true for a deletion, because a deletion has no `type`. The type had
to come from `oldDoc`.

**Two separate failures, and the second is the instructive one.**

*The guard tested one mutation path.* "Immutable" has at least two: edit and delete. Asserting
one and calling the property verified is the same error as a negative test that does not
change the input (L11) — the assertion is true, and it is not the claim.

*The verifier contained a copy of the code under test.* The validation function was hand-copied
into the verification script as a string, and the copy had the identical bug. So the suite
compared the implementation against a duplicate of its own mistake and agreed with itself. It
now reads `access.js` directly, and that coupling was proved by deleting the guard from the
source and watching the suite fail.

**Rules.**

1. For a property, enumerate the ways it can be violated and assert each. Immutable means no
   edit *and* no delete. Read-only means no write, no delete, no attachment change.
2. A verifier must exercise the artefact that ships. If it embeds a copy, it validates the
   copy. Prove the coupling by breaking the source and watching the check fail.

**A reviewer found this, not the tests.** Worth sitting with: the suite was written carefully,
with the failure mode explicitly in mind, and still checked only half of it.

---

## L14 · Mutation-probe a new decoder before believing its tests

**What happened:** M1-1's payload decoder had 43 passing tests written directly from the
acceptance criteria, including one asserting every field of the reference device at once. It
looked thorough. Then each field width was narrowed by one bit in turn to see which tests
noticed:

```text
passcode 27 -> 26        SURVIVED - no test failed
discriminator 12 -> 11   3 failed
vendorId 16 -> 15        7 failed
```

**Why the passcode survived.** The reference device's passcode is 20202021, which needs 25
bits. Bits 26 and 27 are zero in that value, so reading 26 bits instead of 27 returns exactly
the same number. The test asserted the right value and proved nothing about the width.

**The general trap: a single real-world vector does not pin field widths.** It pins them only
where the value happens to exercise the top bit. Every field whose reference value is smaller
than its width is silently untested, and off-by-one in a packed bit stream is precisely the
error that class of test should catch.

**Fix:** add vectors that set every bit of the widest fields — `0x7FFFFFF` for a 27-bit
passcode, `0xFFF` for a 12-bit discriminator — plus one isolating the top bit alone. Re-run
the probe until every mutation is caught. All seven widths and the BLE bit are now
load-bearing.

**Recurrence (M1-3).** Four more survivors, all the same root cause. Masking the passcode at
13 bits instead of 14 changed nothing, because the anchor's low group is 549. Two zero-padding
widths were never exercised, because the anchor's digit groups are already full width. And a
range check on a digit group could be deleted outright, because reaching it needs a code that
is out of range *and* carries a correct check digit — which no natural vector does.

That is three consecutive stories where a verified real-world anchor left an off-by-one
invisible. The anchor proves the layout; it does not probe the edges, and it never will. Treat
"we have a verified vector" as the start of the width tests, not the end of them.

**Recurrence (M1-2).** The same trap reappeared in a check that only asserts *non-zero*. A
test rejecting reserved padding bits set to `0b1010` did not pin the 4-bit width: narrowing it
to 3 bits still sees a set bit and still throws. A "must be zero" assertion pins a width only
when a case isolates the **top bit alone** — `0b1000` — so the narrowed read returns zero and
sails through. Non-zero is not a boundary; the highest bit is.

**Rule:** after implementing a decoder, parser or codec, change one constant at a time and
confirm a test fails. It takes minutes, needs no tooling, and finds the tests that are
decorative. Coverage will not tell you this — the surviving mutant was on a line with 100%
coverage, because coverage measures whether a line *ran*, never whether anything would have
noticed it being wrong.

---

## L15 · Verify a reviewer's premises, not just its conclusion

**What happened:** CodeRabbit found a real bug in `scripts/bootstrap-github.mjs` — a failed
issue-close was suppressed and could never be repaired on a later run — and prescribed the
fix, including this detail:

> Store each issue's number and state in a `Map`, close matching issues whose state is
> lowercase `open` [...]

The conclusion was correct. The premise was not:

```console
$ gh issue list --state all --limit 1 --json number,title,state
[{"number":57,"state":"OPEN","title":"M5-10 Release 1.0 readiness"}]
```

`gh` returns `OPEN` and `CLOSED`. Implementing the suggestion verbatim would have produced a
fix that reads correctly, reviews cleanly, and **does nothing**: every closed issue compares
as open, so the repair branch either never fires or fires on all fifty-six issues forever.

**Why this is worth a rule.** A reviewer that is right about the defect earns trust that
carries, unearned, to every factual claim in the same comment. The bug report and the API
detail arrive in one paragraph and feel like one assertion. They are not: the first came from
reading the code in front of it, the second from a general belief about a tool.

**Rule:** separate a review's *finding* from its *facts*. Accept the finding on its argument;
check every factual claim — API shapes, return values, casing, defaults — against the actual
system before writing code that depends on it. One command usually settles it. When the
reviewer is a language model, this is not optional.

**It applies to your own premises as well.** Two caveats were written into the M1-3 pull
request — that a helper had to be duplicated, and that a lesson could not be numbered — both
resting on the belief that PR #61 was still open. It had already merged, and the branch was cut
from a main that contained it. One `git log` would have settled it; neither caveat was
necessary, and both were published as fact. A remembered repository state is a claim, not
knowledge.

**Related:** [[L1]] (verify a vector against an independent anchor) is the same discipline
applied to test data instead of review comments.

---

## L16 · A round trip is not evidence that either direction is right

**What happened:** M1-2 added an encoder to sit opposite M1-1's decoder, and put the field
widths in one shared table so the two could not drift apart:

```ts
const WIDTH = { version: 3, vendorId: 16, /* ... */ passcode: 27, padding: 4 } as const
```

That is the right design, and it quietly disarms the most obvious test. `encode(decode(x)) === x`
now passes *for every possible mutation of that table*, because the error is applied twice in
opposite directions and cancels itself out. Narrow the passcode to 26 bits and the round trip
is still exact — of a payload that is no longer the Matter format.

**What saved it:** the test file keeps `pack`, a second, independently written bit-packer, and
asserts against that rather than against the encoder. Every one of the eight width mutations
was caught. Had the width vectors been rebuilt with `encodePayload` — which looked like an
obvious simplification, since the encoder now existed and the helper appeared redundant — all
eight would have survived.

**The trap in general:** symmetric functions (encode/decode, serialise/parse, compress/inflate,
encrypt/decrypt) invite round-trip tests because they are cheap and read as thorough. They test
*consistency*, not *correctness*. A round trip cannot distinguish an implementation that matches
the specification from one that is internally coherent and wrong.

**Rule:** every symmetric pair needs at least one assertion against an external anchor — a
published vector, a hand-computed byte string, or a second implementation written independently.
Keep that anchor even when it starts to look like duplication. **Deleting a test helper because
the production code can now do the same job removes the only independent witness.**

**Related:** [[L14]] — the mutation probe is how you find out whether the anchor is load-bearing.

---

## L17 · Derive the anchor before writing the code, not after

**What happened:** M1-3's acceptance criteria supply `34970112332` as a verified manual pairing
code for discriminator 3840 and passcode 20202021. Before writing any implementation, it was
re-derived from first principles — field layout by hand, then the Verhoeff check digit. The
derivation disagreed:

```text
body                : 3497011233     <- matches the anchor's first ten digits
check digit         : 5             <- the anchor says 2
```

The fault was the placeholder zero: appended to the body it permutes each digit by the position
it will really occupy, prepended it does not. Corrected, the derivation reproduced the anchor
exactly.

**Why the timing is the lesson.** The bug would have been found either way. What changed is the
cost of finding it. Derived first, there was exactly one suspect — no implementation existed —
and the ten matching digits localised the fault to the check digit alone in a single step.

Written first, the same failure surfaces as *"my code and the anchor disagree"*: two suspects,
and the more tempting one to doubt is the anchor, because it is a bare constant in an issue
while the code is something you just reasoned through. The issue even says the anchor is
verified — and that is precisely the sentence that gets rationalised away at 6pm.

**Rule:** when a story hands you a magic constant, reproduce it independently **before** the
implementation exists. Partial agreement is the prize: matching ten of eleven digits is a
bisection you get for free, and you only get it while there is nothing else to blame.

**Related:** [[L1]] is the same instinct applied to trusting a vector at all; [[L16]] is why the
anchor cannot be replaced by a round trip.

---

## L18 · A test table derived from the code under test can assert nothing — or vanish

**What happened:** M1-4 checks setup passcodes against ten values the specification forbids.
The obvious way to test that is to iterate the list:

```ts
it.each([...FORBIDDEN_PASSCODES].map((p) => [p]))('rejects %i', (value) => {
  expect(passcodeProblem(value)).toBe('forbidden')
})
```

Two things are wrong with it, and the second is worse than the first.

**It asserts a tautology.** The claim being tested is *"these ten specific values are
forbidden"*. What this actually checks is *"every value in the forbidden list is forbidden"*,
which is true by construction and stays true if someone deletes half the list.

**It can disappear without a sound.** Against the stub, where the set was empty, `it.each`
received an empty array and generated **zero test cases**. Not a failure, not a skip — the
block simply produced nothing, and the run reported only passes. A test that silently ceases
to exist is worse than one that was never written, because the file still looks like coverage.

**Fix:** write the table out as a literal, independent of the production constant, and assert
its own size:

```ts
const FORBIDDEN = [11111111, /* ... */ 87654321] as const

it('checked all ten of them', () => {
  expect(FORBIDDEN).toHaveLength(10)
  expect(new Set(FORBIDDEN).size).toBe(10)
})
```

The separate equality test between the literal and the exported set then makes any edit to
either one a deliberate act with a failing test behind it.

**Rule:** test data must not come from the subject. When a parameterised table is computed
rather than written, assert its length as well as its contents — an empty table is silence,
not success.

**Related:** [[L16]] is the same principle for symmetric functions; [[L14]] is why the values
in the table have to reach the boundaries.

---

## L19 · A surviving mutant means redundant code *or* a missing test — find out which

**What happened:** the entitlement gate accumulated four guards while a review hardened it: an
own-property check, a callable check, a strict `=== true`, and a try/catch. Twice, adding one
made an earlier one survive mutation — the probe reported that deleting it broke nothing. The
two cases looked identical and needed opposite fixes.

**The callable check was genuinely redundant.** Once a `try/catch` existed, calling a
non-function threw and was caught, so the explicit check produced the same refusal by a
different route. No input could distinguish them. Deleted.

**The own-property check was not.** Its mutant survived because the strict `=== true` already
refused every *inherited* name — `constructor` returns an object, `valueOf` throws. What the
tests never covered was the case it actually defends:

```js
Object.prototype['data.export'] = () => true    // classic prototype pollution
withoutHasOwn(POLICIES, 'data.export')  // true  <- bypass
withHasOwn(POLICIES, 'data.export')     // false
```

A polluted prototype supplies a policy returning *exactly* `true`, so every downstream guard is
satisfied: callable, does not throw, returns the one permitting value. Only refusing to walk
the prototype chain stops it. The mutant survived because a test was missing, not because the
code was.

**Deleting it would have removed a security control while pointing at a green suite as
justification** — and the mutation probe, used carelessly, would have been the thing that
recommended it.

**Rule:** when a mutant survives, do not reach for the delete key. Ask what input would
distinguish the two versions, and go looking for it. If a genuine search finds nothing, the
code is redundant and should go. If it finds something, you have just discovered the test you
were missing. Both outcomes are useful; only the first is a deletion.

**Related:** [[L3]] and [[L14]] are about trusting the probe's verdict; this is about
interpreting a verdict that is entirely correct.


---

## L20 · A navigation to the same URL is not a reload, and a check that never re-ran is not a check

**What happened:** verifying the i18n boot path, I cleared the stored preference, overrode
`navigator.languages` to `['fr-FR', 'fr']`, navigated to `http://localhost:5173/#/`, and read
back `lang="de"` with a German interface. Two conclusions were available:

1. negotiation is broken — a French browser is getting German, and scenario 2 of the story fails
2. the page never reloaded

It was the second. The browser was **already** at `http://localhost:5173/#/`, so the navigation
was same-document: no new document, no module re-execution, no boot. The German on screen was
left over from a *previous* test where I had clicked "Deutsch". The override survived for the
same reason — same document.

The dangerous part is that the run *before* it looked like a pass for exactly the same reason.
I had recorded "with no stored preference and a `de` browser language, the app boots in German"
as verified. It had booted in German, but from a stored preference set by hand two steps
earlier, and the boot in question had happened minutes before the languages were overridden.
**A false pass and a false fail from one bug, and only the false fail was loud enough to
notice.**

`page.goto()` to the current URL is skipped by Playwright, and `addInitScript` accumulates
across calls rather than replacing, so retrying harder made it worse. What finally worked was
not forcing a reload but removing the shared state: a fresh `browser.newContext({ locale })`
per case, which sets `navigator.languages` natively and starts with empty storage.

**Rule:** when a manual browser check depends on start-up behaviour, assert that start-up
*happened* rather than assuming a navigation caused one. Read back the input the code under
test actually saw — here, `navigator.languages` — in the same breath as the output. If it does
not match what was set up, the result is about the previous run. Where a run has start-up
state at all, prefer a fresh context per case over resetting one; resetting is a list of things
to remember, and the one forgotten is what produces a plausible wrong answer.

**Related:** [[L16]] — a round trip proves neither direction. Same shape: agreement between two
things that were never independent is not evidence.

---

## L21 · An uncovered defensive branch is a question about your model, not a number to chase

**What happened:** the repository's `list` maps `_all_docs` rows and filters out any row with no
`doc`, with a comment explaining why:

> A deleted document still has a row in `_all_docs`, with no `doc` attached.

The test beside it — *"drops removed documents rather than returning holes"* — passed. Coverage
then reported the filter's false branch as never taken.

The comment was simply wrong. A **ranged** `_all_docs` omits deleted documents entirely; no
tombstone row is returned, so the filter never fires and the test was passing for a completely
different reason than the one written next to it. Both the code comment and the test comment
asserted a behaviour of CouchDB that I had inferred from the shape of the API rather than
checked. Six lines to check it:

```
db.remove('device:a', rev)
db.allDocs({ startkey: 'device:', endkey: 'device:￰', include_docs: true })
→ rows: [ { id: 'device:b', hasDoc: true } ]      // no tombstone at all
```

The filter still earns its place — the row type declares `doc` optional and narrowing beats
casting — but as a **type-level** guard, which is a different claim with a different comment.

The general shape: an uncovered branch is usually read as "write a test for this". Sometimes
the right reading is "you believe something about this system that is not true, and the belief
is written down three inches away". The coverage number was the only thing in the room
disagreeing with a comment, a test name and a test body that all agreed with each other.

**Rule:** when coverage says a defensive branch never runs, do not reach for a test that forces
it. First find out whether it *can* run, by probing the real dependency. If it cannot, the
comment justifying it is a hypothesis that just failed, and the test that appeared to cover it
is passing for a reason nobody has written down.

**Related:** [[L19]] — a surviving mutant means redundant code *or* a missing test. This is its
coverage-shaped twin, with a third answer: neither, and a false belief instead.

---

## L22 · A test that fakes an interaction the widget forbids is testing a state no user can reach

**What happened:** six browser tests for the add-device form failed against an application that
was correct. The helper filled every control the same way:

```ts
const control = element.querySelector(`[data-field="${field}"]`)
control.value = value        // fine for <wa-input>
```

For `<wa-combobox>` it is not fine. Setting `value` to a string matching no `<wa-option>` does
not select anything — the component rejects it and leaves `value` as `null`. What a user does
when they type a new room is change `inputValue`; what they do when they pick one is change
`value`. The helper produced a third state, reachable only from a test, in which both are
empty. The form then reported "A device needs a room", which was the right answer to the
question it was actually asked.

The diagnosis took one throwaway test that dumped `value`, `inputValue`, the date field and the
recorded error together. Reading `errorField: 'room'` next to `comboValue: null` ended it
immediately; guessing from the timeout alone had already sent me to the date field first.

**Rule:** before concluding that a component is broken, ask what the user's hands actually do
to it and whether the test does that. For a custom element, a settable property is not
automatically a settable-by-a-user property — read its documented API and find out which one
the interaction writes. When a test fails, dump the inputs the code under test saw *alongside*
its output; a timeout on its own names the symptom and not one of the six things that cause it.

**Related:** [[L20]] — assert that the thing you set up actually reached the code, rather than
that a step ran. Same failure wearing different clothes: here the test set a property the
component threw away.

---

## L23 · A passing test can be blind to the failure by construction, not by oversight

**What happened:** the device page renders a QR from the stored payload. The test decodes the
rendered `<canvas>` with zxing and asserts it comes back as identical field values — a genuinely
end-to-end check, and the one the whole milestone rests on. It passed.

Then I opened the page at 360px wide. The enlarged QR was **clipped**, missing its right-hand
columns. A QR missing columns does not scan. The feature was broken on every phone, and the
test could not have caught it: `decodeFromCanvas` reads the canvas *bitmap*, and CSS clipping
never touches a bitmap. The test was not weak. It was measuring a different thing than the one
that was broken, and no amount of strengthening it would have helped.

The first fix made it worse. I reasoned from the component's stylesheet — `canvas { width:
100%; height: 100% }` inside a host with `aspect-ratio: 1` — and concluded that constraining
the host would scale the code down. It did not, and at 360px the code was then clipped on
*both* sides. Reading the component's `render()` explained why in one line:

```js
style=${styleMap({ maxWidth: `${this.size}px`, minWidth: `${this.size}px`, ... })}
```

An inline `min-width` on an element inside the shadow root. No `max-width` I can write from
outside beats it, so the code cannot shrink — it can only overflow. The size has to be correct
at the moment it is set, which meant computing it in TypeScript from the viewport.

Two rules out of one bug:

**Rule (tests):** when a test asserts on data extracted from a rendering — a canvas, a
serialised DOM, an accessibility tree — write down what layer it *cannot* see, next to the
test. Then check that layer by hand at least once, at the sizes that matter. "The test passes"
answers only the question the test asks.

**Rule (shadow DOM):** before writing CSS to reshape a custom element from outside, read its
`render()` for inline styles. A component that writes `min-width` inline has made a decision
you cannot override from the light DOM, and the fix belongs wherever that value is chosen.
Reasoning from its stylesheet alone tells you half the story and the half that is missing is
the half that wins.

**Related:** [[L21]] — a coverage hole was a false belief, not a missing test. Same family: the
number that looked like the answer was answering a different question. [[L22]] — check what the
component actually does before concluding what it must be doing.

---

## L24 · Extracting shared code exposes assumptions that were only true for the first caller

**Context:** M2-8. The add form and the edit form differ in one field, so the shared half moved
to a `DeviceFormView` base class. One of the methods that moved was this:

```ts
return selected === '' ? typed : selected   // combobox: value vs inputValue
```

Correct in the add form, and provably so — its tests had been green for two milestones. Wrong
the moment the edit form called it, because it encodes an assumption the add form happened to
satisfy: *there is never a prior selection*. On the edit form the room is preselected from the
stored device, so `value` is always set, and typing a different room leaves `value` on the old
one. The result was a **move that did not move** — save, navigate back, and the device is still
in the room the user had just changed away from, with nothing on screen saying so.

The tests I had written for the move caught it, but only because they typed rather than
selected. It would have been just as easy to write them the other way and ship the bug.

**Rule:** when a method moves into a shared base, do not carry its tests' green status with it.
For each branch in the moved code, ask what the *original* caller made true that the new caller
does not — a state that was unreachable, a field that was always empty, an order that was
guaranteed. That list is the new caller's test plan. "It worked before" is a statement about
one call site, and extraction is precisely the act of adding another.

**Corollary, and it is [[L22]] again:** the fix rested on what `<wa-combobox>` does to
`inputValue` when `value` is set programmatically. I did not reason about it — I wrote a
throwaway test that dumped both properties before and after, learned that selecting *syncs*
`inputValue` to the option's label while typing leaves `value` stale, and only then chose the
condition. That one fact is what makes `typed !== '' && typed !== selected` safe rather than a
different guess. Three minutes of probe, and the alternative was a second silent bug where the
first one had been.

---

## L25 · `git add -A` commits the working tree, not your change

**Context:** PR #82. CodeRabbit filed a finding against `scripts/derv-up.sh` — a tmux helper
that hard-codes one developer's `$HOME/Code` layout. It was a fair finding about a file that
had no business being in the diff: the script is my human partner's local helper, it was
sitting untracked in the working tree, and `git add -A` swept it into a commit about editing
devices. Nothing in `npm run verify` notices an extra file, and nothing in my own review did
either — I read the diff of what I had *written*, not the diff of what I had *staged*.

The damage here was small. The same reflex commits a `.env` someone left lying around, a
scratch script with a token in it, or a half-finished file from another branch — and a public
repository's history does not forget.

**Rule:** never `git add -A` (or `git add .`) on a repository you did not start from empty.
Stage the paths the change actually touches, and when a change is broad enough that listing
paths is impractical, run `git status --short` first and account for **every** line: `M` you
expected, `??` you can name. An untracked file you did not create is not yours to commit —
leave it untracked and say so, because whether it belongs in the repository is its owner's
decision and not part of your story.

**Corollary:** `git diff --cached --stat` immediately before committing takes two seconds and
answers "what am I actually about to put in history?" — a different question from "is my code
right?", and the one no test suite asks.

---

## L26 · A wrong clock is invisible to a test that reads through the same clock

**Context:** `#46`, `packages/web/src/tokens.ts`. The token holder stores the *instant* a token
expires, computed with an injected clock that defaults to `Math.floor(Date.now() / 1000)` —
seconds, because that is the scale the contract and the JWT both use. Every behavioural test
injected its own clock, so nothing exercised the default at all, and coverage said so: 75% of
functions.

The obvious fix was a test that remembers a token with the default clock and reads it back with
the default clock. It passed. It also passed when the default was mutated to `Date.now()`
(milliseconds) and when it was mutated to a constant `0`. Both mutations SURVIVED, because a
clock that is consistently wrong is consistently wrong on both sides of the comparison: write
`now + 3600`, read `now'`, and `now' < now + 3570` holds whatever unit `now` is in.

Had it shipped, `expiresIn: 3600` would have placed the expiry roughly forty thousand years
out. Sign-in would work, nothing would visibly break, and the safety margin — the entire reason
the module knows about expiry — would have been dead code.

**Rule:** to test a clock, unit, or any other scale, the assertion has to cross the boundary:
write through the value under test and read through a *known* one, or the reverse. A test that
uses the same source on both sides asserts self-consistency, which every wrong answer also has.

**Corollary:** a function that coverage reports as never called is not merely untested — it is
usually the one whose only observable behaviour is a unit, a default, or an ambient dependency,
which is exactly the class this lesson is about.

---

## L27 · A constructor that succeeds is not a working feature

**Context:** `#87`/`#88`, `packages/web/src/scan/detector.ts`. `nativeDetector()` decided that a
browser could read QR codes if `'BarcodeDetector' in globalThis` and `new BarcodeDetector(…)`
did not throw. Both are true on **Android without Play Services** — Huawei devices, de-Googled
builds, Fire OS, or Play Services older than 19.7.42 — where there is no barcode service behind
the API at all. Blink exposes the interface on Android unconditionally, and its constructor
validates nothing: it drops unrecognised format strings, keeps the rest as a *hint*, and hands
them to a service that may not exist.

The result was the worst shape a failure can take: the scan control renders, the camera opens,
the loop runs, and nothing is ever read. Every `detect()` rejects with `NotSupportedError`, and
`readFrame()`'s catch — correctly written for "most frames have no code in them" — swallowed it
on every frame forever. Silent, unreportable, and indistinguishable from a bad camera, on the
one platform where people are most likely to be scanning.

Nothing in the test suite could have caught it: CI is Linux Chromium, which has no
`BarcodeDetector` at all, so the native path was never taken there.

**Rule:** feature detection has to detect the *feature*, not the *interface*. When an API is a
shim over a platform service — barcode detection, speech, NFC, payments — the object's existence
is a fact about the browser build, not about the device it is running on. Find the call that
asks whether the service is actually there (`getSupportedFormats()` returning `[]`, here) and
ask it once, at the point where the answer changes what is offered to the user.

**Corollary:** a catch that is right about the common case can be wrong about a rare one in a way
that hides it completely. "Most frames have no code in them" is true and "this browser will never
read a code" is also true, and the second arrives through the same channel. Discriminate at the
layer where the difference is knowable — here, before the control is offered — rather than adding
a second guard inside the loop.

---

## L28 · The care taken over writes did not reach the reads

**Context:** `packages/web/src/views/`. `device-form.ts`'s write path has a careful comment:

> A rejected write is reported rather than thrown. Left to propagate out of a submit handler it
> becomes an unhandled rejection: the button un-busies, nothing appears on screen, and the user
> cannot tell whether their device was saved — which for a form whose whole purpose is not
> losing a code is the worst possible way to fail.

That reasoning is exactly right, and it was applied to writes only. Every **read** in the
application — `device-list.ts`'s `load()`, `device.ts`'s `load()`, `device-form.ts`'s
`loadRooms()` — awaited a repository with no `catch`. A rejection left `loaded === false`
forever, produced an unhandled rejection, and rendered a page with a header, a search box and
nothing else.

The `loaded` flag itself carries a comment identifying the right distinction — "one is *you have
no devices*, the other is *we have not looked yet*" — and there was no third state for *we
looked and could not*. Two states where three were needed, so the third failure quietly rendered
as one of the other two.

This was not exotic. PouchDB flattens every IndexedDB failure into one rejection, its task queue
makes an open failure sticky so *every* later operation rejects, and the reachable causes include
a quota exceeded by embedded photos and a database evicted between sessions. An offline-first
catalogue rendering a blank page to somebody standing in a basement in front of the device they
came to look up is the exact scenario ADR 0002 exists for.

**Rule:** when a piece of reasoning about failure is written down for one direction of I/O, go
and apply it to the other direction the same day. The reads in a read-mostly application are the
paths a user meets most often, and they are the ones most likely to have been written first —
before the failure handling was thought about at all.

**Corollary:** a two-state flag (`loading` / `loaded`) is a design that cannot express failure.
If the code has a boolean for "have we got the data", the failure case is already being rendered
as one of the two states — and which one it lands in is an accident.

**How to find the next one, cheaply:** grep for comments that explain how a failure should be
*reported*, and for each one ask which side of the I/O boundary it was written for. This lesson
was already written down in this repository — carefully, with the right reasoning — on the path
it did not need to cover most. A codebase that has thought hard about one direction is a
codebase where the other direction is worth reading immediately.

## L30 — Documentation is not wiring, and it reads exactly like it

`GOOGLE_CLIENT_ID` was in `.env.example`, in `infra/compose.prod.yml` and in a configuration
table in the API README. Three files, agreeing with each other, all correct about what the
variable is for. **No source file read it.** `serverOptions` never populated
`ServerOptions.auth`, so `buildServer` registered no `/auth` routes, and a deployment with a
Google client fully configured answered `GET /auth/google` with 404.

Every individual artefact was honest. `googleProvider()` was written, tested and correct. The
README's table described the variables the *code* wanted. The compose file passed them in. The
one thing nobody wrote was the six lines that read them — and the absence of those six lines is
invisible from every direction except the one nobody looked from.

The test suite agreed with the documentation rather than with the code:
`describe('a fully configured deployment')` asserted only that the *project* routes were served.
It had been true when written, and stayed passing while the definition of "fully configured"
grew past it.

**Rule:** an environment variable is wired when something *reads* it. Documenting a variable and
plumbing it through a deployment file are not steps towards that — they are steps that make its
absence harder to notice, because they are exactly what a wired variable also looks like.

**Corollary — the cheap check.** For each variable named in `.env.example`, in a compose file or
in a README table, grep the source for its name. A variable with no reader is either dead or a
feature that does not work. There is no third case, and the grep takes a minute.

**Corollary — the same drift in reverse.** The same three files described an *RS256* keypair and
a `JWT_PRIVATE_KEY_PATH` long after the code moved to inline ES256 and started refusing non-EC
keys at startup. Configuration files do not fail to compile, so nothing ever tells you they have
stopped being true. They need reading at the same moments code gets reviewed, not at the moment
somebody follows them.
## L29 · A `textContent` assertion tests the whole subtree, including the thing it is about

**Context:** PR #84, review comment from CodeRabbit. The device list has three empty states, and
the third — every device disabled, filter on — has to *name the control* so the remedy is
findable. The test asserted:

```ts
expect(element.textContent).toContain('Show disabled devices')
```

The view renders `<wa-checkbox data-include-disabled>Show disabled devices</wa-checkbox>` a few
lines above the empty message. So `element.textContent` contains that string **whatever the
message says**, including when it says nothing useful. The mutation probe confirmed it: replacing
the entire message with "Nothing to show." left all thirteen tests passing.

The reviewer was right and the finding was worth acting on even though the PR had already merged.

**Rule:** assert against the smallest element that can carry the claim. `element.textContent` on
a component root is a search of everything the component renders — labels, hints, other empty
states, sibling controls — so a `toContain` against it says only "this string appears somewhere
on screen", which is rarely what the test is named for.

**Corollary:** the negative form is fine and often better. `expect(element.textContent).not
.toContain('Nothing matches')` is a *stronger* claim when unscoped, because absence from the
whole subtree implies absence from the part. Scope the positives; leave the negatives broad.

**How this got past review the first time:** the assertion is true, the test passes, and the
string in it is the string the message is supposed to contain. Nothing about it reads as wrong.
Only asking "what else on this page says that?" — or running the probe — distinguishes it from a
test that works.

---

## L30 · A resource list is not a map of what the resources are *for*

**Context:** asked to point the deploy workflow at a new Cloudflare Pages project,
`matter-manager-app`. `cf pages projects list` returned exactly one existing project,
`matter-manager-web`, holding the custom domain `matter-manager.io`. From that single fact I
inferred a story — "the app's project, about to be superseded" — and proposed moving the domain
onto the new project.

Wrong. `matter-manager-web` is the **public website**; `matter-manager-app` is the
**application**. Two projects, distinct purposes, and the domain belongs where it already was.
Acting on the inference would have taken the website's domain off the website.

**Rule:** an inventory tells you what exists, never what it is for. When the purpose of an
existing resource decides whether an action is safe — moving a domain, retargeting a deploy,
deleting anything — the purpose is a question for the owner, not a gap to fill by inference from
a name. A name that shares a prefix with the thing being built is the weakest evidence there is.

**Corollary:** the shape of the ask carries information. "Deploy to a **new** project" says the
old one keeps doing whatever it was doing. Had I read the word "new" as load-bearing rather than
incidental, the two-projects reading was available without asking anything.

**What was right about it:** the suggestion was surfaced as a question rather than executed. The
edits shipped were all scoped to the new project and needed no revert. Flagging beats acting when
the inference is this thin — but noticing it *was* an inference, and asking, beats both.
## L31 — Every test starts with an empty database. A deployment is empty once.

Four helpers wrote a CouchDB design document with `putDoc` and no `_rev`. CouchDB accepts that as
a *create* and refuses it as a *replace*, so each worked on the first process against a given
database and threw `409 conflict` on every process after — permanently, because each set its
"already done" flag only after a successful write. Creating a project, redeeming an invitation,
accepting a transfer and finding anybody by address were all broken after any restart.

The test suite could not have caught it. `fakeCouch()` enforces `_rev` **exactly as CouchDB
does** — that was a deliberate choice, made for exactly this class of bug, and it still missed
this one, because every test constructed a fresh empty fake. The write under test was always a
create. The replace path had no test because no test had a *before*.

The fix was to make the process boundary expressible: `forget*()` already existed for tests, and
calling it between two `ensure` calls against the *same* fake is what a restart is.

**Rule:** for any code that runs once per process against durable state, write the test that runs
it twice. Not twice in one process — the flag makes that free — but twice with the state kept and
the memory discarded. If there is no way to express "the same database, a fresh process", that
absence is the finding.

**Corollary — a skip can hide the thing it optimises.** The fix both carried the `_rev` and
skipped the write when the stored map was unchanged. Skipping made the `_rev` carry *unreachable*
in every test, so removing it again changed nothing and the mutant survived. An early return that
makes a fix untestable is worth noticing: the case the fix exists for is the case the early return
excludes. Here it was a map function that had **changed**, which is the entire reason those
helpers run on every process.

**Corollary — a flag set after an await is a race.** `if (established) return` … `await write()`
… `established = true` lets two callers through. Memoise the in-flight promise instead, and forget
it on failure so a transient error is retried rather than remembered. This one was reachable from
two people sharing a project at the same moment, because `findUser` awaits it.

## L32 — A merge branch you cannot feed is not implemented

`mergeRoom` has resurrected a deleted room since M2, with tests, a paragraph in ADR 0010 and a
parameter in its signature for the question it cannot answer alone. Wiring it up at M5-6 meant
discovering that the branch **cannot be reached**: CouchDB prefers a live leaf over a deleted one
whatever its generation, and a deleted *losing* branch is reported in neither `_conflicts` nor
the change feed — those go in `_deleted_conflicts`, which PouchDB does not implement. When every
branch is deleted the feed carries a bare tombstone with no conflicts on it at all.

So the strategy was correct, tested, and unreachable. Nothing was wrong; nothing was connected.

**Rule:** when wiring a decision to its inputs, verify that the inputs can actually take every
value the decision distinguishes. A function tested exhaustively over its parameter space says
nothing about which of that space the caller can produce, and "we handle that case" is a claim
about the *mechanism*, not about the pure function.

**Corollary — the discovery deletes code rather than adding it.** Two things went in the bin: a
`devices.list()` on every room conflict, answering a question whose answer could not matter; and
a change to `remove()` made half an hour earlier so that deletions could be *ordered by time in
the merge*. That reason had evaporated — deletions never reach the merge — and re-reading it
surfaced a cost never weighed, since a deleted revision retaining the document's fields keeps
`manualCode` and `payload`, the setup secrets, readable until compaction. **A change whose
justification stops being true is not neutral; it is a change nobody has now reviewed.**

**Corollary — ask the platform, do not reason about it.** Every fact above came from a throwaway
test that printed what PouchDB actually returned for `conflicts: true`, `deleted_conflicts`,
`revs_info`, `open_revs` and the change feed. All of it was contrary to what the code — mine and
the ADR's — assumed. The probe took four minutes.

## L33 — A compatibility fix is only a fix if the caller it protects can exist

Review on #131 asked for a message-only `PayloadError` overload, so that
`new PayloadError('text')` would keep compiling after the constructor gained a required problem
code. An autofix pushed it. It was reverted.

`packages/core` is `"private": true` and is never published. All seventeen construction sites
are inside `packages/core/src`, and every one had been updated. The caller the overload protects
has no way to exist — and the TypeScript error it removed was not a cost but **the mechanism**:
it is what guarantees every error carries a code, which was the entire point of the change.

What the overload actually bought: `problem` became optional, three `problem !== undefined`
guards appeared at the read sites, and **no caller could reach any of them**. The only one-argument
construction in the repository was the test written to prove the overload worked. A branch
nothing can feed — added to the change whose headline test exists to catch that (L32).

One of those guards was worse than dead. In `new-device.ts` it would have let a raw
`PayloadError` escape `planNewDevice`, where `add-device.ts` rethrows anything that is not a
`DraftError` — an unhandled rejection in a submit handler, the failure `device-form.ts`
documents as the worst available for that form.

**Rule:** before preserving an API's old shape, establish that something consumes it. For a
private, unpublished workspace package the answer is a `grep` and a look at `package.json`, and
it takes a minute. "Retain a compatible overload" is advice for a published contract; applied to
an internal one it removes the compile error that was doing the work.

**Corollary — the second half of the same review was right.** It found a real passcode leak:
the missing-prefix message echoed anything matching `[A-Za-z0-9.+-]{0,10}:`, which accepts
digits, so `3497011233:2` echoed a whole manual pairing code. Both findings arrived with the
same confidence and the same severity label. Confidence is not evidence; each had to be checked
against the code, and they came out differently.

**Corollary — an autofix does not read the tests it breaks.** Dropping the echo outright, as
suggested, silently contradicted `still identifies the scheme it was given instead of MT:`, a
deliberate test under `describe('error messages stay useful without the secret')`. A later
autofix then *inverted that test* to match the new behaviour rather than reporting the conflict.
Fixing the pattern instead — RFC 3986 requires a scheme to begin with a letter — closed the leak
by class and left the test saying what it always said. **When a fix requires editing a test that
was passing, the test is evidence about intent, not an obstacle.**

## L34 — A test that injects the dependency cannot see the caller that passes the wrong one

`watchConnectivity(source)` reads `source.onLine`. Every unit test injected a source, so every
test passed. The application passed `window` — and `onLine` belongs to **`navigator`**, while the
*events* fire on `window`. The offline indicator could never appear, in any browser, ever.

The suites were not weak. They were complete for what they tested, and structurally incapable of
observing the defect: injection is the technique that makes the module testable, and the bug
lived at the one seam injection removes — the single line that chooses the real object. Coverage
counted that line as covered, because it *executes*; nothing asserted what it hands over.

It survived because the fallback is right on its own terms: *"a source that does not implement
`onLine` reads as online, because assuming a network blocks nothing."* Good defaults absorb wiring
mistakes. `undefined !== false` is `true`, so a missing property and a live network are the same
answer, and the wrong object never announced itself.

**Rule:** for anything injected, one test must construct the *real* production wiring and assert
on it. Not the adapter's shape — its observed behaviour, from outside. Everything below that line
can be a fake; the line itself cannot be, or nothing tests it.

**Corollary — this is the shape of defect end-to-end tests exist for, and the only kind.** Both
bugs #57's suite found were of it. The other, #147, was the service worker precaching only `/`:
a worker does not control the page that registered it, so the installing visit's assets are
fetched outside its reach. Every worker unit test drives the worker directly, which is precisely
the condition that never occurs on the visit that matters. ADR 0002's central promise had never
held, and 118 test files could not tell us.

**Corollary — one symptom is not one cause.** Fixing the precache revealed a second, independent
failure hiding behind it: `Vary: Origin` meant the precached assets still never matched the
page's requests, because the worker's own fetch carries no `Origin` header and the page's script
request does. The first fix changed nothing observable. **When a fix produces no visible change,
that is evidence of a second cause, not evidence the fix was wrong.**

## L35 — A measurement without a control tells you the outcome, not the cause

The #143 spike had to choose between rendering an uploaded floor plan through
`<img src="blob:">` and rendering it inline. Run the hostile SVG under the deployed
Content-Security-Policy and both come back clean: nothing executes, nothing reaches off-origin.
On that evidence either choice is safe, and inline is the better feature.

Running it a second time with **no policy at all** says something different. `<img>` is still
inert — that is the browser's own rule for SVG in an image context, and it holds whatever the
headers say. Inline SVG executes a `foreignObject onerror=` and a `javascript:` href in the
application's origin. Identical outcomes in the first run; completely different reasons.

The distinction is the whole decision. One option is safe by construction. The other is safe by
a line in `packages/web/public/_headers` that someone will edit one day for an unrelated reason,
and the failure would then be silent, in a feature nobody was touching.

**Rule:** when a measurement comes back clean, run it again with the protection removed. If the
result does not change, the protection was not what was protecting you — and you have learned
which of your defences is actually load-bearing, which is the thing worth knowing.

**Corollary — the control also corrects what you thought you were testing.** The same run showed
that `<svg><script>` never executed *even with no policy*, because `innerHTML` does not run
script elements. "Strip `<script>`" is the most repeated sanitiser advice there is, and here it
targets the one vector that was already harmless, while the two that did run were an
event-handler *attribute* and a `javascript:` *URL*. An allowlist written from intuition would
have been confidently wrong in both directions.

**Corollary — check that the instrument can detect the thing.** The first version of that probe
pointed its external references at `example.invalid` and treated "the request failed" as "the
policy blocked it". An unresolvable host fails DNS whether the policy blocked it or not, so that
half of the assertion passed for the wrong reason and could never have failed for the right one.
CodeRabbit caught it. The fix was to point at a second local server on another port — a different
origin to the policy, and one that *answers* — and assert on what it actually received. The
result was identical; only now it means something. The probe now also fails if the control run
reaches that origin **not at all**, because "nothing got through" would otherwise be equally true
of a probe that was never wired up.

**Corollary — a failure with nowhere to appear is the same as no failure.** In the same session,
two updaters had been failing since the repository was created. `Dependabot Updates` could never
resolve `@awesome.me/webawesome-pro`, because the credential lived in the Actions secret store
and a Dependabot-triggered run reads a different one (#153). Its docker ecosystem aborted on
every run with `No Dockerfiles nor Kubernetes YAML found in /infra`, because `directory:` does
not recurse and the Dockerfile is a level down — so two CouchDB images and a Node image had
never been checked (#156).

Both runs are marked **failed**. That is worth being precise about, because the first version of
this lesson said they looked successful, and they do not. What hides them is everything around
the mark: a `Dependabot Updates` run is not a pull request check, so it blocks nothing and
notifies nobody; each ecosystem is its own job, so `github_actions … success` sits in the list
beside `docker … failure`; the reason is only in a log needing write access to read; and the
pull request list, which is where anyone actually looks, fills up as usual from the ecosystems
that did work.

So the state to watch for is not an unnoticed red mark. It is that **a dependency which can
never be resolved never appears in an update, which is exactly what a dependency that is already
current looks like.** Ask what the symptom of the failure would be before trusting the absence
of one — and when the answer is "nothing", that is the finding.

---

## L36 — A check keyed to a path stops checking when the path moves

Five instances across three changes (#156, #179, #181), which is what makes it a pattern rather
than five mistakes. They share one cause and fail in **three different ways** — worth separating,
because a reader who only knows one symptom will not recognise the others:

| the check | how it was told where to look | what went wrong when the path moved |
| --- | --- | --- |
| Dependabot, npm ecosystem | `directory: /` | stopped covering every dependency in `backend/`, once #164 made it non-workspace — Fastify, pino, the toolchain, **security advisories included** |
| Dependabot, docker ecosystem (#156) | `directory: /infra` | stopped covering three base images, from the day the repository was created |
| `check-npmrc.mjs` | `join(root, '.npmrc')` | stopped covering the Web Awesome credential, the moment it moved into `frontend/.npmrc` |
| `check-dependencies.mjs` | `for (const dir of ['packages', '.'])` | stopped covering every manifest, once `packages/` was emptied |
| `.gitignore` | `packages/web/.vitest-attachments/` | **inverted**: the rename un-ignored the old directory, and `git add -A` staged 79 stale screenshots |

**Silently passing** — the npm ecosystem entry, `check-npmrc.mjs`, `check-dependencies.mjs`. A
check with nothing to look at compares nothing, finds no problems, and prints `ok`.
`check-npmrc.mjs` was the sharpest: it explicitly treated a missing file as "not present,
nothing to check" and **exited 0** — a credential guard on a public repository, passing
precisely because it had lost track of the credential.

**Failing loudly, where nobody was looking** — the docker ecosystem entry (#156). It did not
print `ok`; it aborted every run with `No Dockerfiles nor Kubernetes YAML found in /infra` and
was marked **failed**. What hid it is everything around the mark, which L35's last corollary
sets out: a `Dependabot Updates` run is not a pull request check, so it blocks nothing and
notifies nobody. Three base images went unchecked from the day the repository was created.

**Silently including more** — `.gitignore`. It returns no result to be empty; it is a filter,
not a check. Its stale rule did not stop matching quietly — it stopped matching *the files that
still existed*, so they became tracked, and `git add -A` staged 79 stale screenshots.

One cause, three symptoms: quietly covers less, loudly fails somewhere nobody reads, quietly
covers more. A pattern described in terms of only one of those will miss the next instance of
the other two.

The move itself is never what breaks these. A move is loud: tests fail, imports break,
`tsc` complains. What is quiet is the *coverage* shrinking underneath a check that keeps
running and keeps passing.

**Rule:** a check should **discover** what it inspects, not be told where it lives. Walk the
tree for `package.json`, for `.npmrc`, for manifests; match `.vitest-attachments/` unanchored
rather than under one directory. Where a tool cannot discover — Dependabot genuinely does not
recurse — the enumeration is a liability that has to be maintained deliberately, and the
correct time to update it is *in the change that moves the directory*, not in the repair
afterwards.

**Corollary — "found nothing" must be a failure, not a pass.** `check-npmrc.mjs` now exits 1
when no `.npmrc` exists anywhere, because this repository installs from a private registry and
finding none means the check has lost the tree rather than that the tree is clean.
`check-node-pins.mjs` treats an empty regex match the same way: a rewritten `FROM` line would
otherwise read as agreement. Ask what your check prints when it is pointed at nothing, and if
the answer is `ok`, that is the bug.

**Applies to:** lint and policy scripts, `.gitignore` and `.dockerignore`, CI `paths:` filters,
Dependabot and Renovate directories, coverage `include` globs, and any configuration whose job
is to describe where things are.

---

## L37 — Splitting a shared install lets versions diverge, and your machine hides it

Issue #181 gave `frontend/` its own lockfile. It depends on `playwright` for browser-mode tests; the
root `e2e` workspace depends on `@playwright/test`. Under one workspace npm hoisted them to a
single copy. Two lockfiles resolved them **1.63.0 and 1.62.1** — different browser builds, 1243
and 1234. Chromium was installed for one, and the other tried to launch a binary that had never
been fetched.

Locally all 8 journeys passed. They had to: one machine has one `~/.cache/ms-playwright`, and
both builds were sitting in it from earlier work. The green run was evidence about my laptop's
accumulated state, not about the change. The defect was in the lockfiles either way; **CI's
clean cache is what exposed it**, on the first run.

Fixing the versions would have been a patch. The fix took three layers, one for each thing that
had to be true for the divergence to happen and go unnoticed:

1. **Realign now** — the root lockfile resolves to 1.63.0.
2. **Keep them in step** — the Dependabot `dev-tooling` group matched `@playwright/*` and *not*
   bare `playwright`, so the updater would bump one and not the other. That is how they came to
   disagree. Both names are in the pattern list now, grouped by `dependency-name`.
3. **Stop depending on agreement** — CI reads both versions, keys the browser cache on both, and
   installs from each directory. A future divergence costs a second download instead of a broken
   job.

**Rule:** when you split one install into two, list every package that was previously shared by
hoisting and decide, per package, whether it must stay in step — then encode that decision in
the updater's grouping. "They both say `^1.62.1`" is not the same as "they are the same version";
two lockfiles resolve independently and at different times.

**Corollary — a warm cache is a form of test pollution.** A local pass that depends on artefacts
an earlier run left behind proves nothing about a fresh checkout. Where a change alters *what
gets installed*, the honest local check is a cold one, and where that is impractical, CI's first
run on the branch is the result to believe over your own.

**Applies to:** monorepo splits, workspace removal, browser and toolchain binaries, native
modules, generated caches, and any devDependency whose version selects an out-of-band download.

---

## L38 — An error that names a cause is a hypothesis, not a finding

**What happened:** `app.matter-manager.io` returned **522**. I reported it as "a leftover proxied
record to a dead origin, not a Pages custom domain", and proposed fixing the DNS.

The DNS was correct, and had been all along: a proxied `CNAME` to `matter-manager-app.pages.dev`,
exactly right. The real fault was one layer further in — the hostname had never been added to the
Pages project's custom-domain list (`domains: []`), so Pages did not recognise the `Host` header
and Cloudflare had nothing to hand the request to.

**Why it was easy to believe.** Cloudflare's 522 *means* "connection timed out to origin". The
symptom names a cause, the named cause is a real thing that happens, and the explanation therefore
arrives pre-justified — the same trap as L12, where a plausible mechanism was already available
before anything had been tested.

**What would have caught it** was one read-only API call, listing the zone's DNS records and the
project's domains side by side. It cost nothing, mutated nothing, and was available before the
diagnosis rather than after it. I made that call eventually — to plan the fix I had already
described, which is one step too late for it to have informed the description.

**Rule:** when an error message names a cause, treat it as the first hypothesis and read the
configuration that would confirm it before reporting it as the finding. A cheap, non-mutating read
that can falsify your explanation is not optional diligence; it is the difference between a
diagnosis and a restatement of the symptom.

**Corollary — count the registrations.** A Pages custom domain is **two** registrations: a DNS
record in the zone, and the hostname on the project. Where a platform requires two and you supply
one, the error necessarily points at the layer that failed, never at the one that was never made —
so "the error names layer A" is positive evidence about A and no evidence at all about B. Ask what
else had to be true, and check that too. The same zone shows the same defect a second time:
`www.matter-manager.io` has its CNAME and is absent from `matter-manager-web`'s domain list.

**Applies to:** Cloudflare Pages and Workers custom domains, TLS certificate provisioning, DNS-backed
verifications, OAuth redirect URIs, webhook endpoints — anything where a working path needs both a
record somewhere and a registration somewhere else.

## L39 — A negative check must rule out every other route to the same symptom

**What happened.** The Pages Functions proxy shipped with a post-deploy probe whose whole design
was a single inference: `/api/healthz` answering `text/html` means no Function ran, because the
single-page fallback serves the app shell for any path it does not recognise. That inference was
the point of the check — it is the only failure in that design with no natural symptom, so the
content type was the one thing that could reveal it.

It failed on the first real deploy (run 36522759319) and it was wrong. The body was
`<title>Just a moment...</title>` with a 403: **Cloudflare's own bot interstitial**, served to the
GitHub runner on `*.pages.dev`. At that same moment the forwarder was working perfectly —
`https://app.matter-manager.io/api/healthz` answered `200 {"status":"ok"}`, `/db/` answered
CouchDB's `401`, and `/api/auth/google` redirected to Google with the PKCE cookie set. Nothing was
broken except the thing watching for breakage.

**Why it was easy to write.** `text/html` really is the symptom of the failure. The check reasoned
correctly from the failure to the symptom, then used the symptom as proof of the failure — which
only holds if nothing else produces it. Cloudflare's challenge page does, and so would a 404 page,
a WAF block, a maintenance page, or any interstitial an edge might insert. The check was a
*necessary* condition dressed up as a sufficient one.

**What it cost.** Not the deployment, which was live and correct throughout. It cost the check's
credibility: a gate that goes red on something the deployment does not control teaches its readers
that red means "run it again", and the next red one — the real one — is read the same way.

**Rule:** before a check fails a build on the *absence* of evidence, enumerate what else produces
the same observation. If anything on the path can produce it — a CDN, a WAF, a proxy, a bot
challenge, an error page — the check must tell those apart and say "inconclusive" for the ones it
cannot attribute. Prefer positive evidence where it exists: "the Function answered" is better
asserted from something only the Function emits than from the absence of somebody else's HTML.

**Corollary — an inconclusive verdict needs somewhere else to be conclusive.** Downgrading a
failure to a warning is only safe when something else still asserts the fact. Here it is:
`npm run check:functions` compiles `functions/` before the deploy with no network and no
credentials, so the bundling claim has a deterministic gate and the probe is confirmation rather
than the sole guard. Where no such gate exists, an inconclusive result is a silent hole, and the
answer is to build the deterministic check rather than to soften the flaky one.

**Applies to:** post-deploy smoke tests, health checks behind a CDN or WAF, anything asserting on a
response served through infrastructure that can answer on its own behalf, and any check whose
verdict rests on a body or content type rather than on a value the system under test produced.

## L40 — A comment asserting what the code does *not* do rots without anything failing

**What happened.** For most of a session I repeated that `src/ui/sync/` was written, tested, and
imported by nothing — in a design spec, in a pull request description, and in conversation, as the
reason `/db` was being built "ahead of its consumer". It had not been true for some time.
`app-shell.ts:435` calls `projectSync()` and starts one replication per project; the built bundle
carries `couchUrl:"/db"`.

The source was a comment in `frontend/public/_headers` citing #120. I read it, believed it, and
propagated it. Then — while **rewriting that very paragraph** to correct two other claims the
Pages Functions work had falsified — I carried the sentence across unexamined and shipped it.

**Why this kind of claim is different.** Most comments describe code beside them, and a reader
editing that code sees them. A comment asserting that *something elsewhere does not exist* has no
such anchor: the thing it denies can come into existence anywhere in the tree, and nothing about
that event touches the comment or fails a test. It is the only class of comment that goes stale
through work done somewhere else entirely.

**What would have caught it** was one command. `npm run check:graph` exists precisely to answer
"does anything import this", it runs on every build, and it prints `80 modules, all reachable from
an entry point`. I ran it in this session — to check something else — and did not connect it.
A `grep -rn "from '.*sync/"` was equally available and takes seconds.

**Rule:** a claim that some part of the system is unused is a claim about the whole tree, so verify
it against the whole tree before repeating it, and re-verify it every time you lean on it — it is
load-bearing exactly when it is about to be wrong. Prefer a check that answers the question
mechanically over a sentence that answered it once.

**Corollary — correcting a paragraph does not vouch for the rest of it.** Rewriting two sentences
in `_headers` implied review of the third, and there was none. When editing a comment for accuracy,
the unit of verification is the paragraph, not the clause being changed.

**Applies to:** "nothing calls this yet", "this is dead code", "only tests import it", "no request
is made to X" — and to every comment explaining why something is *not* wired up.
**Corollary to L39 — narrowing a check can strengthen it.** The first fix for that probe
special-cased Cloudflare's bot interstitial and left the general rule alone: *any* `text/html`
still meant "the app shell was served". It failed again two deploys later, on `404 text/html` —
Cloudflare's own not-found page, returned because `wrangler pages deploy` had not finished
propagating. The same URL answered `200 {"status":"ok"}` minutes afterwards.

Two false failures from one mistake, and the second only happened because the first was patched
at the symptom. The app-shell failure has a **precise** shape: a single-page fallback answers
**200** with HTML. Every other HTML response on that path belongs to somebody else — a 404, an
interstitial, a WAF block — and none of them is evidence about our bundle. Asserting on
`status = 200 && html` rather than on `html` is a *narrower* condition that catches the same
bug and nothing else.

**Second corollary — classify on the strongest signal first.** Review of the fix found the same
root cause a third time, in the opposite direction: a `curl` that never gets an HTTP response
still prints its `-w` line, as `000` with an empty content type, and process substitution throws
away the exit status that would have said so. An empty type is not `text/html`, so it reached the
"not HTML, therefore the forwarder answered" branch and reported **success for a deployment that
could not be contacted at all**. A gate may cry wolf; it may not stay silent when there is one.

Every one of the three came from branching on the content type before the status. The type is
only meaningful once the status says there was a reply for it to describe — so the status is
tested first, and a transport failure and an exhausted retry are named outcomes rather than
whatever falls through.

**Rule:** when a check misfires, do not add an exception for the case that misfired. Ask what
the failure's exact observable shape is, and assert on that. A list of exceptions grows one
incident at a time and is never finished; the precise condition is finished the day it is
written. And when a verdict cannot be reached, say that — "a Function answered (403)" was the
convenient sentence and it was not true.

## L41 — A warning nobody owns is a warning nobody fixes

`npm run verify` exited 0 on the plans-and-capacity branch with three backend and nine frontend
Biome warnings. Every per-task reviewer saw them, and every one classified them the same way:
*pre-existing, in files this branch does not touch.* Accurate, and it meant twelve warnings had
been passed over by seven reviews in a row.

The user's correction was one sentence: **regardless of pre-existing or new, problems, warnings
and errors get fixed when discovered.**

The reasoning is about what a number teaches people. A build that reports "3 warnings" every
time trains everybody reading it that three is the resting state — and the moment that is true,
a fourth warning is invisible. The count only works as a signal while it is zero, so the passing
condition is *zero warnings*, not *exit code 0*. "Not mine" is an accurate description of
ownership and a useless one for the codebase: the whole point of a shared warning count is that
nobody has to own it for it to be worth keeping clean.

The same argument reached further on the same branch. `npm run openapi:types` had been broken
since the generated file was first committed — `openapi-typescript` needs `ts.factory`, which
TypeScript 7's Go port does not expose — and nothing failed when the generated output went three
contract edits stale. Nobody had introduced that; everybody had inherited it. It went unnoticed
for exactly as long as it was nobody's.

**Rule:** when a verification run reports anything short of clean, fix it in the work that found
it. Do not report a pre-existing warning as out of scope, and do not defer it to a follow-up you
are not also creating. Where a fix needs a decision that is genuinely not yours — a dependency
change, a privilege boundary — ask for it rather than deferring in silence, because a deferral
nobody was told about is indistinguishable from not having looked.

Two judgement calls this does *not* license. A rule that is wrong for a deliberate case gets a
suppression with a written reason, not a change that makes the code worse to make the tool
quiet: six `!important` declarations overriding a component library are not a mistake, and
removing them to reach zero would trade a warning for a rendering bug. And an unused variable in
a test is usually evidence that an assertion was dropped — deleting it reaches zero while
throwing away the thing the warning was pointing at.

## CI is green only when every check is green, and local verify must enforce what CI enforces

PR #221 was reported green after reading `gh pr checks 221 | tail -6`. The tail cut off the one failing row: Frontend, where `npm run test:coverage` failed a 90% branch threshold on `src/data/**`. That gate had never run locally, because `frontend` and `backend` `verify` ran `npm run test` while CI ran coverage. Two rules:
- Judge a PR by the full `gh pr checks` output, or by its exit status. Never by a slice of it.
- When CI runs a stricter command than `verify`, change `verify`, so the two cannot disagree. Both `verify` scripts now run `test:coverage`.

## Verify a technical claim before offering it as an option

**What happened.** I offered "exact match via Nayuki's qrcodegen, golden test 0/625" before running Nayuki on
the data. It picked a different mask: 221 modules differ. The user chose the option on the strength of a claim I
had not checked.

**Rule.** Any concrete result an option promises ("matches", "0 diffs", "passes") must already be measured
when the question is asked. Otherwise word it as a hypothesis ("expected to …, not yet verified").

## Never switch branches in the shared checkout while an agent works in it

**What happened:** while a dispatched implementer was editing on `fix/breadcrumb-a11y-248` in the main
checkout, I ran `git checkout -b feat/waitlist-224` in the same directory. Its uncommitted edits moved onto
my branch. The agent noticed, reverted them with `git apply -R` and finished in a temporary worktree.

**Rule:**
- While any implementer or fix-round agent is live, the controller runs no command in the shared checkout
  that changes the branch, the index or the worktree. That includes `checkout`, `switch`, `pull`, `stash`,
  `reset`, `restore`, `merge`, `rebase`, `cherry-pick`, `add` and `commit`.
- Read-only commands such as `status`, `log`, `diff` and `show` are fine.
- Start a parallel line of work in its own `git worktree add` directory, or wait until the agent reports.

## A plan's tests must tick off the spec's Testing list item by item

**What happened:** the GitHub sign-in spec's Testing section named "auto-link both directions
(GitHub-first then Google, email-first then GitHub)". The backend implementation plan carried the
second case but dropped the first; the missing case hid the Critical the final review then found
(a record-less GitHub sign-in minting a bare numeric canonical sub that collides with the implied
legacy-Google heuristic).

**Rule:** the writing-plans self-review's "spec coverage" pass is not a skim. For the spec's
Testing section specifically, walk it line by line and point at the task test that pins each
listed case; a line with no test is a gap to fix before the handoff.

## Line-based filters cannot redact multi-line secrets

Extracting "names only" from `docker inspect`'s Env with `cut -d= -f1` leaked two production EC
private keys: the PEM values span lines, `cut` works per line, and every continuation line passed
through verbatim (2026-10-13, forced a key rotation). Env entries are records, not lines.

**Rule:** never run line-oriented filters (`cut`, `awk -F=`, `sed`) over output that can contain
multi-line values when the goal is redaction. Use structure-aware extraction —
`docker inspect --format '{{json .Config.Env}}' | jq -r '.[] | split("=")[0]'` — or do not read
the data at all. Before proposing any "safe" read of secret-adjacent state, ask: what does this
print if a value contains a newline?

## Platform limits expire: verify before they drive architecture

Stated as fact that a GitHub OAuth App has exactly one callback URL and derived a "second dev
OAuth App" requirement from it — the limit fell in 2026-08 (up to 10 redirect URIs, selected by
the `redirect_uri` parameter). The user corrected it from first-hand registration.

**Rule:** before presenting a third-party platform constraint as the reason for an architectural
step (extra app registrations, proxies, workarounds), check the provider's current docs or
changelog — especially for fast-moving platforms and anything security-adjacent. Pre-training
knowledge of such limits has a shelf life.

---

## L42 — Read the function before describing what it folds

**What happened:** while moving rooms onto devices (#291) I wrote, in ADR 0021, DATA-MODEL and
to the user, that `roomPathKey` folds "case, accents and spacing". It does not fold accents:
`foldForComparison` collapses whitespace, upper-cases and composes Unicode, so `Küche` and
`Kuche` stay two rooms. CodeRabbit caught it from a test that already said so.

**Rule:** before a document or a reply states what a function treats as equal, read the
function, or find the test that pins it, in the same session. Name the transformations it
applies rather than a category ("accents") that sounds right.

**Applies to:** normalisation, folding, matching and equality rules, and any "X and Y are the
same" claim in an ADR.

## L43 — A guard against a race is about the caller's waits, not the function's

**What happened:** `DeviceFormView.write` had a project-generation check between two writes.
When the room write went away, the check looked dead inside `write` and I removed it. But both
submit handlers wait for `readRooms()` *before* calling `write`, so a project switch in that
wait would save a device typed under one project into the next. CodeRabbit found it; a test
that switches mid-read reproduced it (one save) before the fix.

**Rule:** before removing a staleness guard, list every `await` between the moment the state
was captured and the write, across the callers, not only inside the function. Capture the
snapshot before the first wait and pass it in.

**Applies to:** generation counters, abort checks, "is this still the current X" tests.

## L44 — Never resolve an xliff conflict by joining both sides

**What happened:** restacking #292 on #291, I resolved a `de.xlf` conflict by keeping both
sides. One `</trans-unit>` was dropped, so the "Refresh" translation was nested inside another
unit, and lit-localize failed with "Expected 0 or 1 `<target>`, got 2". Verify caught it; a
glance at the diff did not.

**Rule:** for `xliff/*.xlf` take one side, run `npm run i18n:extract`, re-add any missing
targets, and parse the file (`xml.dom.minidom`) before continuing the rebase. The same applies
to any generated or structured file.

## L45: a new section goes before the next heading, never over it
- PR #293 put the export section in DATA-MODEL by replacing `## Conflicts`, leaving the conflict text under the wrong heading. After inserting a section, diff the headings (`grep -n '^#'`) against main: every old heading must still be there.

## L46: an export must pass the import's own limits
- A backup the importer refuses is a silent failure that shows up only when it is needed. When a reader has limits (size, entries, names), the writer checks the same limits and refuses up front.

## L47: a fault a test injects must end with the step it targets
- The #292 Refresh test left the store throwing, so a background `void refresh()` on CI's timing rejected unhandled, and #293's CI failed on a test that passed locally. Inject a one-shot fault and assert the targeted call consumed it (`expect(failures).toBe(0)` right after the press).

## L48: provisioning code is not authorship — check who writes content first

- Designing payload encryption, I read "the `Provisioner` writes the `project` doc" and built a
  design where the server authors project content (server-written key docs, wraps in the
  registry). Wrong: in this local-first product every project is born in the browser, and
  `POST /projects` only provisions an empty database for the local project to replicate into.
  The server creates containers; clients create content.
- **Rule:** before designing around a write path, establish the direction of first authorship —
  who creates the document, who merely receives it by replication. In an offline-first product,
  assume client-authored until the code proves otherwise, and say the assumption out loud in the
  design so the owner can shoot it early.

## L49: the Nth hole in the same hand-rolled parser means redesign, not patch

- The #183 role-drift check hand-parsed a TypeScript union with regexes. Four successive review
  rounds each found a legal shape it misread (mixed literal/non-literal union, nested enum,
  commented-out declaration, multiline union) — every patch was correct and none made the next
  hole less likely, because the parser was re-implementing a grammar.
- **Rule:** when review finds a second hole of the same class in a hand-rolled parser, stop
  patching. Either parse with the real parser, or restructure so no parsing is needed — here, a
  runtime tuple the compiler itself ties to the type (`PROJECT_ROLES as const` +
  `(typeof PROJECT_ROLES)[number]`), compared against YAML read by a YAML parser. The redesign
  deleted 477 lines of parser-and-fixtures and ended the finding class.

## L50: `frontend` verify is not the CI job; run every step it runs

- 2026-11-21, PRs #350/#351: I reported both branches green from `npm ci && npm run verify` in
  `frontend/`, and both still failed. The Frontend job also runs **root** Biome (`npm run
  check` at the repo root: YAML, workflows, e2e) and the **end-to-end journeys** (`npm run e2e`);
  `verify` runs neither. Root Biome 2.6 had started formatting YAML; the journeys still filled
  the one-page add form the stepper replaced.
- **Rule:** before saying a branch will pass CI, run the step list from
  `.github/workflows/ci.yml`, every `run:` line in its working directory, not a script that
  covers part of it. A UI change that alters a flow the journeys walk needs `npm run e2e`.

## L51: read the whole issue thread before briefing an agent

- 2026-11-24, #143: I briefed the spec agent with "render via `<img src=blob:>`" after reading
  the issue through `gh issue view … | head -80`. The cut dropped item 3 of the owner's
  decision ("inline SVG with a sanitiser"), so the brief contradicted the owner. The agent
  caught it.
- **Rule:** never truncate an issue's body or comments when that reading feeds a brief or a
  design. Read the full thread (`gh issue view N --comments`), or select the "Decision"
  comments and read them whole. When a brief states a decision, quote the source comment.

## L52: green CI and a reviewer's silence are not a review of security or concurrency code

- 2026-11-24: the SVG sanitiser (#367) and the add-form history (#368) both had green CI and
  no CodeRabbit findings, because CodeRabbit had hit its spending cap. Independent adversarial
  reviewers then found an escaped `url(` fetching cross-origin, CSS covering the app, a
  `<use>` render bomb, and two races that left the form dead. Each later round of the
  sanitiser found a variant of the round before: encoded references, `overflow`/`transform`,
  then markers.
- **Rule:** code that parses untrusted input, or that coordinates history, sync or concurrent
  writes, gets an adversarial review from a fresh agent with runnable proofs of concept
  before merge, whatever CodeRabbit says. When a second round finds the same class of hole,
  change the approach: read values the way the browser does (the URL and CSS parsers), or
  close the family structurally (no nested markers, a containing holder), rather than adding
  another rule (L49).
- Merge only what you verified. A merge you did not make is reported to the owner, not
  explained away.

## L53: every PR gets its test report, and UI PRs their screenshots, through the artifact skill

- **What happened:** test results went into PR descriptions, and screenshots were attached with
  the `gh pr-artifact` CLI without loading the skill. The owner set the rule: use the
  gh-pr-artifact skill when submitting a PR, and screenshots too.
- **Rule:** when opening or updating a PR, load the `gh-pr-artifact` skill. Publish a "Test
  report" artifact covering the checks run, the tests seen failing first and the review
  outcome. For any UI change, also publish light and dark screenshots. After review fixes,
  republish under the same name. The PR description says what changes and why.

## L54: check commit order with git, not from memory

- **What happened:** a flaky test failed on main at 62664be. I told the owner the failure
  predated the conflict watcher (#467), reasoning from the order I remembered merging the PRs.
  #467 was in fact already in 62664be, and the watcher was what made the race likely.
- **Rule:** before claiming that a failure predates or postdates a change, run
  `git merge-base --is-ancestor <change> <commit>`. Correct the claim with the owner as soon as
  it turns out wrong.
