// The mechanical halves of grading, shared by both front ends.
//
// SHARED FOR THE SAME REASON bank.mjs IS. The instructor's batch runner and a student's
// practice quiz have to settle a multiple choice the same way and score a script the same way,
// or "you practise against the real grader" quietly stops being true. The judging is not here
// at all: that is workflows/quiz/skills/quiz/grade/SKILL.md, followed by an agent, and keeping
// it out of code is what lets one skill serve both.
//
// WHAT THE BATCH RUNNER CAN RELY ON. On a question naming one goal or none, a verdict merges
// byte-identically to how it always has, key order included. Every `buildQueue` item carries
// `goals` (`[goal]`, `[]`, or several), passed through to the grade skill as it is; only a
// question naming several goals gets `per_goal` back, and `mergeGrades` requires it there.
// Anything that turns a credit into points must read `value` first, since `partial` has no
// entry in CREDIT_VALUE.
//
// A COMPOUND IS ONE QUESTION WHOSE PARTS ARE RULED ON THEIR OWN AND AVERAGED. It is the
// multi-goal shape over parts instead of goals: `credit` is the parts' shared credit or
// `partial`, and `value` is their mean. Each part has its own answer key, `<item id>#<letter>`,
// so a short-answer part is queued, ruled and corrected exactly as a short-answer question is,
// and a multiple-choice part is settled as one is. A blank part earns `none` and still counts
// in the mean, because the question was worth one mark whether or not every part was tried,
// and leaving it out would score half an answer as a whole one. `gradedParts` is the one place
// that turns an item into its graded units; everything that works part by part walks it.
//
// NOTHING HERE READS A FILE OR A NETWORK. Each front end brings its own already-parsed draw
// and submissions, which is what makes all of this testable without a database or a cluster.

/** What each credit is worth. Exported because both front ends score with it, and two
 *  copies of this object is how a practice quiz and a real one start to disagree. */
export const CREDIT_VALUE = { full: 1, half: 0.5, none: 0 };

/** The answer key of one part of a compound. An item id never contains `#`, so this is
 *  unambiguous. */
export const partKey = (itemId, label) => `${itemId}#${label}`;

/** An answer key split back into its item id and part label; a plain item's key has no label. */
export function parsePartKey(key) {
  const at = key.lastIndexOf("#");
  return at < 0 ? { id: key, label: null } : { id: key.slice(0, at), label: key.slice(at + 1) };
}

/** What one part asks, read on its own: the stem, a blank line, then the part. This is what the
 *  judge rules on and what a comment or a review quotes, so the stem is never lost from a part. */
export const partPrompt = (item, part) => (item.prompt?.trim() ? `${item.prompt}\n\n${part.prompt}` : part.prompt);

const UNIT_FIELDS = ["type", "prompt", "choices", "answer", "accept", "rubric", "expected"];
const pickUnit = (src, key, label, prompt) => {
  const unit = { key, label };
  for (const f of UNIT_FIELDS) if (src[f] !== undefined) unit[f] = f === "prompt" ? prompt : src[f];
  return unit;
};

/** An item as the units it is graded in: itself, keyed by its id, for a plain item, and one per
 *  part, keyed by its part key and asking its `partPrompt`, for a compound. */
export function gradedParts(item) {
  if (item.type !== "compound") return [pickUnit(item, item.id, null, item.prompt)];
  return item.parts.map((p) => pickUnit(p, partKey(item.id, p.label), p.label, partPrompt(item, p)));
}

/** One row per (student, item) for every student who was assigned a draw.
 *
 *  `source` says where the text came from, and it is the honest distinction the export
 *  went to trouble to preserve: a submission, a draft that was never sent, or nothing at
 *  all because they never opened it. */
export function collectAnswers(drawFile, submissionsFile) {
  const submitted = new Map(submissionsFile.submissions.map((s) => [s.uniqname, s]));
  const drafted = new Map(submissionsFile.drafts.map((d) => [d.uniqname, d]));

  const rows = [];
  for (const draw of drawFile.draws) {
    const sub = submitted.get(draw.uniqname);
    const draft = drafted.get(draw.uniqname);
    const source = sub ? "submission" : draft ? "draft" : "absent";
    const byItem = new Map((sub ?? draft)?.answers?.map((a) => [a.item_id, a.text]) ?? []);

    for (const item of draw.items) {
      const row = {
        uniqname: draw.uniqname,
        canvas_id: draw.canvas_id ?? sub?.canvas_id ?? draft?.canvas_id ?? null,
        source,
        item,
        text: item.type === "compound" ? null : byItem.get(item.id) ?? null,
      };
      // A COMPOUND IS ONE ROW, its answers stored one per part, because it is one question and
      // is scored as one. Nothing is answered to its bare id, so `text` stays null.
      if (item.type === "compound") {
        row.parts = Object.fromEntries(item.parts.map((p) => [p.label, byItem.get(partKey(item.id, p.label)) ?? null]));
      }
      rows.push(row);
    }
  }
  return rows;
}

/** An mcq is right when the stored text equals the recorded answer index, or one of the
 *  indices in its optional `accept`: choices the credit line also gives full credit, while
 *  `answer` stays the one best answer the review page and tutor notes show. Nothing else
 *  counts: an empty answer, a stray space, or a value from an older render of the page is
 *  not the answer, and guessing at intent here would be a silent regrade. */
export function settleMcq(item, text) {
  if (text === null) return "none";
  const right = [item.answer, ...(item.accept ?? [])].map(String);
  return right.includes(text.trim()) ? "full" : "none";
}

/** The goals an item names: its `goals` when it carries them, else its one `goal`, else none. */
export const itemGoals = (item) => item.goals ?? (item.goal ? [item.goal] : []);

/** The free answers, grouped by the question they answer. An item with no answers at all
 *  is left out: there is nothing to rule on, and an empty group in the queue reads as work
 *  to do. */
export function buildQueue(rows) {
  const groups = new Map();
  const add = (key, r, prompt, rubric, text) => {
    if (!groups.has(key)) {
      groups.set(key, {
        item: key,
        bank: r.item.bank ?? null,
        goal: r.item.goal ?? null,
        // EVERY GOAL THE QUESTION NAMES, ALWAYS AN ARRAY. A folder question may name several,
        // and then `goal` above is null and this is the only place the grader learns what it
        // is ruling on per goal. A single-file item names one or none, and gets `[goal]` or `[]`.
        goals: itemGoals(r.item),
        prompt,
        rubric,
        answers: [],
      });
    }
    groups.get(key).answers.push({ uniqname: r.uniqname, answer: text });
  };
  for (const r of rows) {
    if (r.item.type === "mcq") continue;
    // EACH SHORT-ANSWER PART IS ITS OWN QUESTION TO THE JUDGE, asked with the stem in front of
    // it and ruled against its own rubric. A blank part is not queued, for the reason a blank
    // answer is not, and a compound of multiple-choice parts queues nothing at all.
    if (r.item.type === "compound") {
      for (const p of r.item.parts) {
        const text = r.parts?.[p.label] ?? null;
        if (p.type === "mcq" || text === null || text.trim() === "") continue;
        add(partKey(r.item.id, p.label), r, partPrompt(r.item, p), p.rubric, text);
      }
      continue;
    }
    if (r.text === null || r.text.trim() === "") continue;
    add(r.item.id, r, r.item.prompt, r.item.rubric, r.text);
  }
  return [...groups.values()];
}

/** A per-goal verdict settled into one mark, or a string saying why it cannot be.
 *
 *  IT MUST NAME EXACTLY THE QUESTION'S GOALS. A goal left out is not a goal the student got
 *  nothing on, and averaging over the rest would quietly score a two-goal question as if it had
 *  one: that is a claim about the grading run, so it is a problem, as a missing verdict is.
 *
 *  The value is the mean of the per-goal credits. The credit is the one they share when they all
 *  agree and `partial` when they do not; `partial` has no entry in CREDIT_VALUE on purpose, so
 *  anything that scores a multi-goal item has to read its `value`. Each goal gets its own axes,
 *  because each is recorded against its own goal: half credit on a goal is `not met` for it. */
function settlePerGoal(item, perGoal, unaided) {
  const want = itemGoals(item);
  const missing = want.filter((g) => !Object.hasOwn(perGoal, g));
  if (missing.length) return `per_goal is missing ${missing.join(", ")}`;
  const extra = Object.keys(perGoal).filter((g) => !want.includes(g));
  if (extra.length) return `per_goal names ${extra.join(", ")}, which the question does not`;
  if (!want.length) return "per_goal given, but the question names no goal";

  const settled = {};
  for (const g of want) {
    const p = perGoal[g] ?? {};
    if (!Object.hasOwn(CREDIT_VALUE, p.credit)) return `per_goal ${g}: credit "${p.credit}" is not full, half or none`;
    const own = p.axes?.unaided === "no" || p.axes?.unaided === "unclear" ? p.axes.unaided : unaided;
    settled[g] = {
      credit: p.credit,
      missed: p.missed ?? "",
      axes: { unaided: own, criterion: p.axes?.criterion === "unchecked" ? "unchecked" : p.credit === "full" ? "met" : "not met" },
    };
  }
  const credits = want.map((g) => settled[g].credit);
  return {
    credit: credits.every((c) => c === credits[0]) ? credits[0] : "partial",
    value: credits.reduce((t, c) => t + CREDIT_VALUE[c], 0) / credits.length,
    perGoal: settled,
  };
}

/** Fold the verdicts back onto the rows and score each student.
 *
 *  A free answer with no verdict is a PROBLEM rather than a zero. The difference matters:
 *  a zero is a claim about the student, and a missing verdict is a claim about the grading
 *  run, and quietly turning the second into the first is how a grading bug reaches a
 *  gradebook looking like a result. */
export function mergeGrades(rows, verdicts, { date, session, corrections = [] }) {
  const problems = [];
  // Last correction wins, so re-reviewing an answer is just appending another line.
  const fixes = new Map();
  for (const c of corrections) fixes.set(`${c.uniqname}\u0000${c.item}`, c);
  const fixesUsed = new Set();
  const verdictTimes = new Map();
  for (const v of verdicts) if (v.at) verdictTimes.set(`${v.uniqname}\u0000${v.item}`, String(v.at));
  const byKey = new Map(verdicts.map((v) => [`${v.uniqname}\u0000${v.item}`, v]));
  const used = new Set();
  // A CORRECTION APPLIES ONLY IF IT IS NEWER THAN THE VERDICT IT CORRECTS. That one rule is
  // what lets a regrade supersede an earlier hand correction without anything rewriting an
  // append-only file: the regrade appends fresher verdicts, and corrections made against the
  // old criteria simply stop being the latest word. A verdict with no timestamp predates the
  // rule and a correction always wins over it, which is the behaviour everything graded so
  // far already has.
  const fixFor = (key, verdictAt) => {
    const raw = fixes.get(key);
    return raw && String(raw.at ?? "") >= verdictAt ? raw : null;
  };

  // ONE ANSWER'S VERDICT AND ONE ANSWER'S CORRECTION, read the same way for a question and for a
  // part of one, so the two cannot drift. `id` is the answer key: an item id or a part key.
  const verdictFor = (uniqname, id) => {
    const key = `${uniqname}\u0000${id}`;
    const v = byKey.get(key);
    if (v) used.add(key);
    return v ?? null;
  };
  const noVerdict = (uniqname, id) => `${uniqname} ${id}: answered, but no verdict came back`;
  const notACredit = (uniqname, id, credit) => `${uniqname} ${id}: credit "${credit}" is not full, half or none`;
  // WHY IT IS FLAGGED IS NOT WHAT THE STUDENT IS TOLD. `missed` is written to the student and is
  // empty on full credit, so a flag on a correct answer had nowhere to put its reason and three
  // of them came out silent: flagged, with nobody able to reconstruct what for. `flagReason` is
  // the reviewer's.
  const verdictNotes = (v) => ({ missed: v.missed ?? "", flag: Boolean(v.flag), flagReason: v.flag_reason ?? "" });
  // The correction that applies to an answer, or null. One whose credit is not a credit is a
  // problem and is not applied.
  const correctionFor = (uniqname, id, verdictAt) => {
    const key = `${uniqname}\u0000${id}`;
    const fix = fixFor(key, verdictAt);
    if (!fix) return null;
    if (!Object.hasOwn(CREDIT_VALUE, fix.credit)) {
      problems.push(`correction for ${uniqname} ${id}: credit "${fix.credit}" is not full, half or none`);
      return null;
    }
    fixesUsed.add(key);
    return fix;
  };

  // EACH PART SETTLED AS A QUESTION OF ITS TYPE IS SETTLED, its correction applied by the same
  // rule, and the parts then averaged. An answered part with no verdict, a verdict that is not
  // a credit, or a verdict that gives a part a per_goal, leaves the whole compound unscored, as
  // it would a question: averaging over the parts that were ruled would score the question as if
  // the missing part had not been asked.
  // Every part's verdict is marked used either way, so one part's problem is not also reported
  // as another part's stray verdict.
  const settleCompound = (r) => {
    const parts = [];
    const why = [];
    let unaided = "yes";
    let unchecked = false;
    let latest = "";
    for (const u of gradedParts(r.item)) {
      const key = `${r.uniqname}\u0000${u.key}`;
      const text = r.parts?.[u.label] ?? null;
      let credit;
      let missed = "";
      let flag = false;
      let flagReason = "";
      if (u.type === "mcq") {
        credit = settleMcq(u, text);
      } else if (text === null || text.trim() === "") {
        credit = "none";
      } else {
        const v = verdictFor(r.uniqname, u.key);
        if (!v) {
          why.push(noVerdict(r.uniqname, u.key));
          continue;
        }
        // A PART IS RULED AS ONE MARK. A compound credits exactly one goal, so a per-goal
        // ruling of a part is a grading run that misread the question, not a mark to drop.
        if (v.per_goal) {
          why.push(`${r.uniqname} ${u.key}: per_goal given for a part; a compound credits exactly one goal`);
          continue;
        }
        if (!Object.hasOwn(CREDIT_VALUE, v.credit)) {
          why.push(notACredit(r.uniqname, u.key, v.credit));
          continue;
        }
        credit = v.credit;
        ({ missed, flag, flagReason } = verdictNotes(v));
        // THE WORST ANY PART REPORTS, because an answer talked through for one part was not
        // written unaided as a whole.
        if (v.axes?.unaided === "no" || (v.axes?.unaided === "unclear" && unaided === "yes")) unaided = v.axes.unaided;
        if (v.axes?.criterion === "unchecked") unchecked = true;
        if (verdictTimes.has(key) && verdictTimes.get(key) > latest) latest = verdictTimes.get(key);
      }
      const fix = correctionFor(r.uniqname, u.key, verdictTimes.get(key) ?? "");
      let corrected = false;
      let graderCredit = null;
      if (fix) {
        corrected = true;
        graderCredit = credit;
        credit = fix.credit;
        if (typeof fix.comment === "string") missed = fix.comment;
      }
      parts.push({ label: u.label, type: u.type, credit, missed, flag, flag_reason: flagReason, corrected, grader_credit: graderCredit });
    }
    if (why.length) return why;
    const credits = parts.map((p) => p.credit);
    return {
      credit: credits.every((c) => c === credits[0]) ? credits[0] : "partial",
      value: credits.reduce((t, c) => t + CREDIT_VALUE[c], 0) / credits.length,
      // MET ONLY WHEN EVERY PART IS FULLY RIGHT, by the rule that half credit is `not met`.
      criterion: unchecked ? "unchecked" : credits.every((c) => c === "full") ? "met" : "not met",
      unaided,
      flag: parts.some((p) => p.flag),
      flagReason: parts.filter((p) => p.flag_reason).map((p) => `${p.label}: ${p.flag_reason}`).join("; "),
      parts,
      latest,
    };
  };

  const students = new Map();
  for (const r of rows) {
    if (!students.has(r.uniqname)) {
      students.set(r.uniqname, {
        uniqname: r.uniqname,
        canvas_id: r.canvas_id,
        status: r.source,
        items: [],
      });
    }
    const student = students.get(r.uniqname);

    let credit;
    let missed = "";
    let flag = false;
    let flagReason = "";
    let criterion;
    // `yes` UNLESS A VERDICT SAYS OTHERWISE. In class it is true by construction: the quiz is
    // sat in the room with nothing else open. In practice the page is answered cold too, but
    // the agent is in the room afterwards, and an answer the student went back and talked
    // through before submitting is not an unaided one. The grade skill is the only thing that
    // can see the difference, so where it reports one, that is what gets recorded.
    let unaided = "yes";
    // SET ONLY BY A PER-GOAL VERDICT, and absent from the output otherwise, which is what keeps
    // a verdict without `per_goal` merging to exactly the object it always has.
    let value = null;
    let perGoal = null;
    // SET ONLY FOR A COMPOUND, likewise absent from every other item's output.
    let parts = null;
    let compoundAt = "";

    if (r.item.type === "compound") {
      const settled = settleCompound(r);
      if (Array.isArray(settled)) {
        problems.push(...settled);
        continue;
      }
      ({ credit, value, criterion, unaided, flag, flagReason, parts, latest: compoundAt } = settled);
    } else if (r.item.type === "mcq") {
      credit = settleMcq(r.item, r.text);
      criterion = credit === "full" ? "met" : "not met";
    } else if (r.text === null || r.text.trim() === "") {
      // Nothing written is not a partial, and it needs no adjudicator to say so.
      credit = "none";
      criterion = "not met";
    } else {
      const v = verdictFor(r.uniqname, r.item.id);
      if (!v) {
        problems.push(noVerdict(r.uniqname, r.item.id));
        continue;
      }
      ({ missed, flag, flagReason } = verdictNotes(v));
      if (v.axes?.unaided === "no" || v.axes?.unaided === "unclear") unaided = v.axes.unaided;
      if (v.per_goal) {
        const settled = settlePerGoal(r.item, v.per_goal, unaided);
        if (typeof settled === "string") {
          problems.push(`${r.uniqname} ${r.item.id}: ${settled}`);
          continue;
        }
        ({ credit, value, perGoal } = settled);
      } else if (itemGoals(r.item).length > 1) {
        // A MULTI-GOAL QUESTION RULED AS ONE MARK would be recorded as if it examined one goal,
        // so it is left unscored, as a per_goal missing a goal is. Single-goal and goal-less
        // items never reach this branch, so their verdicts merge exactly as they always did.
        problems.push(`${r.uniqname} ${r.item.id}: names goals ${itemGoals(r.item).join(", ")} but the verdict has no per_goal`);
        continue;
      } else {
        credit = v.credit;
      }
      criterion = credit === "full" ? "met" : "not met";
      // A CAPABILITY ITEM IS MARKED AND ESTABLISHES NOTHING, and those two are not in tension:
      // one is a mark, the other is evidence. The student answered the question that was asked,
      // so the credit stands; nobody watched them do the thing, so the criterion is `unchecked`
      // and no review date moves on it.
      if (v.axes?.criterion === "unchecked") criterion = "unchecked";
      if (!perGoal && !Object.hasOwn(CREDIT_VALUE, credit)) {
        problems.push(notACredit(r.uniqname, r.item.id, credit));
        continue;
      }
    }

    // A CORRECTION OVERRIDES, IT DOES NOT ERASE. The grader's own verdict stays beside it as
    // `grader_credit`, because comparing the grader's flags against what the instructor actually
    // overrode is how anyone learns whether the flag is catching what it should. Overwriting the
    // original would destroy the only evidence that comparison runs on.
    //
    // A correction on a compound's bare id is one mark on the whole question, made knowing the
    // parts' rulings, so it is weighed against the newest of them: a regrade of any part
    // supersedes it, as a regrade of a question supersedes a correction on that question.
    const verdictAt = parts ? compoundAt : verdictTimes.get(`${r.uniqname}\u0000${r.item.id}`) ?? "";
    const fix = correctionFor(r.uniqname, r.item.id, verdictAt);
    let corrected = false;
    let graderCredit = null;
    if (fix) {
      corrected = true;
      graderCredit = credit;
      credit = fix.credit;
      // A CORRECTION REPLACES THE AVERAGE, because it is one mark on the whole question and
      // the instructor gave it knowing what the per-goal rulings were. Those stay beside it
      // in `per_goal`, as the grader's, for the same reason `grader_credit` does.
      value = null;
      if (typeof fix.comment === "string") missed = fix.comment;
      // A CORRECTION CHANGES THE MARK, NOT WHETHER ANYBODY WATCHED. `unchecked` on a
      // capability item says nobody established the capability, and a second opinion on how
      // well the question was answered does not establish it either.
      if (criterion !== "unchecked") criterion = credit === "full" ? "met" : "not met";
    }

    student.items.push({
      item: r.item.id,
      type: r.item.type,
      goal: r.item.goal ?? null,
      credit,
      missed,
      flag,
      flag_reason: flagReason,
      corrected,
      grader_credit: graderCredit,
      axes: { unaided, criterion },
      ...(value !== null ? { value } : {}),
      ...(perGoal ? { per_goal: perGoal } : {}),
      ...(parts ? { parts } : {}),
    });
  }

  for (const v of verdicts) {
    if (!used.has(`${v.uniqname}\u0000${v.item}`)) {
      problems.push(`verdict for ${v.uniqname} ${v.item} matches no answered item`);
    }
  }
  // A compound is graded under its bare id and under each of its part keys.
  const graded = new Set(rows.flatMap((r) =>
    [r.item.id, ...(r.item.type === "compound" ? gradedParts(r.item).map((u) => u.key) : [])].map((k) => `${r.uniqname}\u0000${k}`)));
  for (const c of corrections) {
    const key = `${c.uniqname}\u0000${c.item}`;
    if (!fixesUsed.has(key) && !graded.has(key)) {
      problems.push(`correction for ${c.uniqname} ${c.item} matches no graded item`);
    }
  }

  const list = [...students.values()].map((s) => ({
    ...s,
    score: Number(s.items.reduce((t, i) => t + (i.value ?? CREDIT_VALUE[i.credit]), 0).toFixed(2)),
    out_of: s.items.length,
  }));
  list.sort((a, b) => a.uniqname.localeCompare(b.uniqname));

  return { date, session, graded: new Date().toISOString(), students: list, problems };
}
