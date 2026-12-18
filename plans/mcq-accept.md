# mcq-accept

A brief, not a deliberated plan. 2026-12-18.

**What.** Let a multiple-choice item carry `accept`, a list of further 0-based choice indices that
also earn full credit, and have `settleMcq` in `workflows/quiz/tools/lib/grade.mjs` honor it.

**Why now.** Some MCQ credit lines already accept a second choice ("full for 3 or 2"), but the
code settles an MCQ on the one keyed answer, so every pick of the accepted second choice is marked
wrong and has to be corrected by hand.

**Decided.** `answer` stays a single index: it is the best answer, and the review page and tutor
notes show it as such. `accept` only adds credit, never replaces the key. An item without `accept`
settles exactly as before. Applies to plain MCQ items and MCQ parts of a compound alike, since
both go through `settleMcq`.

**Out of scope.** Parsing `accept` from a rubric in `bank.mjs`. Until that exists, `accept` is
set on a baked quiz file by hand.

**Done.** `settleMcq` honors `accept`, with tests in `workflows/quiz/tools/test/grade.test.mjs`
for an accepted pick, the key, an unaccepted pick and a blank; the quiz test suite passes.
