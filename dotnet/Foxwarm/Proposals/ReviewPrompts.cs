using System.Text;

namespace Foxwarm.Proposals;

// Model-facing instructions of the proposal producers. The coordinator approves this copy.
internal static class ReviewPrompts
{
    // Where a sent instruction divides into the parts the run's process view shows. They open
    // lines of the text below, also in the instructions of earlier versions.
    internal const string AgentsStart = "Your instructions show the memory of ";
    internal const string ProposalsStart =
        "Open and rejected proposals for these Agents (do not propose them again; a rejection says why):\n";
    internal const string FactsStart = "Facts:\n";
    internal const string AnswerStart = "Answer with one fenced json block";

    private const string Answer = """
        Answer with one fenced json block and nothing after it:
        {"proposals":[{"kind":"memory|skill|note","target":{...},"rule":"...","reason":"one line","edits":[{"oldText":"...","newText":"..."}],"evidence":["..."],"confidence":"high|medium"}],"none":"one line, when proposals is empty"}
        Targets: memory {"agent":"<Agent>","file":"MEMORY.md"}; skill {"agent":"<Agent>","skill":"<name>","path":"SKILL.md"}; note {"agent":"<Agent whose Sessions should carry it out>","about":"<document, Code Index unit, skill or component>"} with the proposed text in "details" and no edits. For a new skill file use "create": true and "content" instead of edits.
        Write proposals in the language of the target file.
        """;

    private const string Placement = """
        Where a lesson belongs (choose one place, never two)
        - Agent memory: a lasting rule every Session of the Agent needs, even one doing unrelated work, that will still hold after the current work ends. Write it as who acts, when it applies and what to do, readable without the original conversation. Put it in the file of the Agent that owns the rule (each memory file in your instructions shows agent, ownership and path); a rule for all Agents that inherit a shared file goes in that file.
        - A skill: how to do a class of task. Prefer the skill that was loaded for this work; then an existing skill that covers the class; only then a new class-level skill (never named after an incident, error string or ticket). Steps come first; a pitfall is a rule plus one clause of why, attached to the step it affects. Fix a misleading sentence in place rather than appending a correction. Recurring quirks of a build or test environment belong in the skill for working there, not in memory.
        - A note: when the right place is a repository document, the Code Index, a global skill, the framework prompt or anything else you cannot edit. Accepting a note hands it to a Session of target.agent, which judges and carries it out.
        - A workaround for a defect in Foxwarm or one of its tools is a note for the framework (target.about names the tool or component), not a memory rule: the defect should be fixed, not worked around in every prompt.
        - Nowhere: progress, investigation notes, decisions that only shaped one piece of work, phases, approvals, branches, review outcomes and who does what.

        Do not propose
        - Environment-dependent failures (a missing binary, an unconfigured credential, a path that changed after a migration). If the fix is a stable setup step, propose that step for the skill that covers setup.
        - Negative claims about tools or features ("X doesn't work", "avoid Y"). They outlive the problem and turn into refusals.
        - Transient errors that a retry fixed; one-off task narratives; dead ends from a problem that was never solved.
        - Anything already stated in your instructions, a skill, a document the target Agent's Sessions can read, or an open or rejected proposal listed below. A document only covers a rule if Sessions of the target Agent can read it; a file in another Agent's folder or a private note does not count. Check before proposing; when unsure, read it.
        - Preferences inferred from tone or from one request.
        """;

    private const string Tools = """
        How to work
        - You may only read: read, memory read, skill list/load, history recall and task get/list. Other tools are refused here. Do not write files or memory, and do not use web search.
        - Before proposing an edit to a skill or a memory file, read its current text in this review (skill load, memory read); every oldText must match the current file exactly once.
        - Keep it small: each proposal is one rule; a memory addition stays under a few lines.
        """;

    // Fact promotion over an Agent family's compaction facts.
    internal static string Facts(
        string agent,
        IReadOnlyList<string> family,
        string relations,
        string memory,
        string skills,
        string proposals,
        string facts,
        int days,
        int maxProposals
    )
    {
        var names = string.Join(", ", family);
        var text = new StringBuilder();
        text.Append(
            $"""
            Fact promotion for the Agent family {names}. Below are memory facts that compaction recorded in Sessions of these Agents over the last {days} days. Find lessons that recur and are worth making permanent, and propose where each belongs. A person reviews every proposal; nothing is applied automatically. Most facts should not be promoted, and an empty result is normal.

            1. Group facts that state the same lesson, even in different words or languages. Facts marked [pending] are new; the others were decided in earlier runs and are listed so you can see recurrence.
            2. Keep a group only if it contains at least one pending fact and comes from at least two different Sessions, or it is a standing preference or decision the user stated.
            3. Drop a group that is already stated somewhere (see "Do not propose"), and groups of work state, environment-dependent failures, negative tool claims, transient errors or one-off narratives.
            4. Choose one place for each remaining group, and write the lesson as one rule with the working command or condition, not the story of the failure.
            5. Account for each [pending] fact in this batch: cite it in a proposal, mark it covered (already stated), or mark it dropped with a reason. When all proposal slots are used (or the limit is 0), leave facts that deserve a proposal out of all three lists; they stay pending for the next run. Still list the covered and dropped ones.
            6. Group hashes with the same disposition. Reference facts are only for recurrence. Copy the exact fact:<hash> IDs. Prioritize the strongest groups before checking files; do not explore unrelated documents.


            """
        );
        text.Append(Placement).Append("\n\n").Append(Tools).Append("\n\n");
        text.Append($"{AgentsStart}{agent} and the Agents it inherits from.\n");
        text.Append("Agents in the family:\n").Append(relations).Append("\n\n");
        if (memory.Length > 0)
            text.Append("Memory of family Agents that is not in your instructions:\n")
                .Append(memory)
                .Append("\n\n");
        if (skills.Length > 0)
            text.Append("Agent-local skills of family Agents:\n").Append(skills).Append("\n\n");
        text.Append(ProposalsStart)
            .Append(proposals.Length == 0 ? "(none)" : proposals)
            .Append("\n\n");
        text.Append(FactsStart).Append(facts).Append("\n\n");
        text.Append(Answer)
            .Append(
                $$"""

                Evidence is fact:<hash> of the facts a proposal promotes. At most {{maxProposals}} proposals. Also give "covered":[{"facts":["fact:<hash>"],"where":"what already says it"}] and "dropped":[{"facts":["fact:<hash>"],"reason":"..."}].
                """
            );
        return text.ToString();
    }

    // A manual review of a range of this Session's own history.
    internal static string Review(
        string range,
        IReadOnlyList<string> agents,
        string? archivedNote,
        string blocks,
        string skills,
        string proposals
    )
    {
        var text = new StringBuilder();
        text.Append(
            """
            Review for lasting lessons. You are reviewing your own recent work in this Session to propose improvements to Agent memory or skills. A person reads every proposal and accepts or rejects it; nothing is applied automatically. A proposal that is wrong, redundant or only about this work costs that person time and, if accepted, misleads every later Session. "Nothing to propose" is the expected and correct result for most reviews.


            """
        );
        text.Append("The range to review: ").Append(range).Append('\n');
        if (archivedNote is not null)
            text.Append(archivedNote).Append('\n');
        if (blocks.Length > 0)
            text.Append(
                    "Summary blocks in this range with their friction scores (0-100; higher means more repeated errors, corrections or rework):\n"
                )
                .Append(blocks)
                .Append('\n');
        text.Append("Skills loaded in this range: ")
            .Append(skills.Length == 0 ? "none" : skills)
            .Append("\n\n");
        text.Append(
            """
            What friction is worth a proposal
            - The same mistake, misunderstanding or detour that a fresh Session doing similar work would very likely repeat, and that one short rule or procedure step would prevent.
            - A loaded skill or a memory rule that was wrong, incomplete or misleading here. Fixing the sentence that misled you is the most valuable proposal there is.
            - A user correction that the user stated as general ("always", "from now on", "don't ever", or a standing like or dislike).


            """
        );
        text.Append(Placement).Append("\n\n").Append(Tools).Append('\n');
        text.Append(
            $"- You can edit memory and skills of these Agents: {string.Join(", ", agents)}. For a skill shared by every Agent, set target.agent to \"@skills\"; before editing an existing shared file, load it with skill load and check that its source is shared. Changes to global skills or the framework go in a note.\n"
        );
        text.Append(
            "- Ground every proposal in this conversation: cite msg#<seq>, msg#<first>-<last> or B#<id> of this Session as evidence.\n\n"
        );
        text.Append(ProposalsStart)
            .Append(proposals.Length == 0 ? "(none)" : proposals)
            .Append("\n\n");
        text.Append(Answer).Append("\nAt most 3 proposals.");
        return text.ToString();
    }

    internal static string Repair(IReadOnlyList<string> errors) =>
        "Your answer was not accepted:\n- "
        + string.Join("\n- ", errors)
        + "\nAnswer again with the complete corrected json block.";
}
