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

    // `review` is a manual review. It names a basis, which fact promotion derives from the facts,
    // and can write notes about project files, which fact promotion can't look at.
    private static string Answer(bool review) =>
        $$$"""
            {{{AnswerStart}}} and nothing after it:
            {"proposals":[{"kind":"memory|skill|note","target":{...},{{{(
                review ? "\"basis\":\"repeated|stated|wrong\",\"quote\":\"...\",\"lasting\":\"from now on\"," : ""
            )}}}"rule":"...","reason":"one line","edits":[{"oldText":"...","newText":"..."}],"evidence":["..."]}],"none":"one line, when proposals is empty"}
            Targets: memory {"agent":"<Agent>","file":"MEMORY.md"}; skill {"agent":"<Agent>","skill":"<name>","path":"SKILL.md"}; note {"agent":"<Agent whose Sessions should do it>",{{{(
                review ? "\"file\":\"<path of the project file>\"} or {\"agent\":\"...\"," : ""
            )}}}"component":"<Foxwarm tool, command or bundled skill>"}, with the proposed text in "details" and no edits. For a new skill file use "create": true and "content" instead of edits.
            Write proposals in the language of the target file.
            """;

    // Most Agents keep all memory in top-level files; subdirectories are mentioned only to one
    // that sorts its memory into them.
    private static string Placement(bool nested, bool review) =>
        $"""
            Where it goes (one place)
            - Agent memory: its files load into every Session. When the Agent works on one project, that project's lasting rules belong there. When it works on several things, a rule for one of them doesn't; only what Sessions doing unrelated work need too. A rule for all Agents that inherit a shared file goes in that file.{(
                nested ? Nested : ""
            )}
            - A skill: how to do a class of task. Prefer the skill loaded for the work, then one that covers the task; a new skill only for a whole class of task, not for one rule or incident. Quirks of a build or test environment belong in the skill for working there.
            - A note: a change you can't make here. Accepting it creates a Task for a Session of target.agent; it changes no file by itself. It is {(
                review ? "either about one project file that exists and that nobody is editing, moving or deleting, or " : ""
            )}about a defect in Foxwarm: a tool, command or bundled skill that should be fixed instead of worked around in memory.
            - A rule for one project that has no place in memory {(
                review ? "can be a note about that project's own document or check, if a fitting file exists. Never put it in a memory file that every Session loads. If nothing fits, leave it out." : "is left out. Never put it in a memory file that every Session loads."
            )}
            Write a rule as who acts, when it applies and what to do, readable without the original conversation. Replace a wrong sentence where it stands instead of adding a correction.

            Leave out
            - The state of one piece of work: progress, its decisions, branches, reviews, who does what.
            - Failures of the current setup, errors that went away, problems never solved, and claims that a tool or feature doesn't work. A stable fix can be a step in the skill that covers the task.
            - What is already written in your instructions, a skill or a document that Sessions of the target Agent can read, and what was proposed before (listed below). A written rule that wasn't followed needs no second or stronger version. When unsure, read the likely file.
            """;

    private const string Nested =
        "\n- This Agent also sorts memory into subdirectories, listed below. Those files are read when needed. A rule for one project or one kind of work goes in the existing file for it; if there is none, it has no place in memory.";

    private static void AppendNested(StringBuilder text, string files)
    {
        if (files.Length > 0)
            text.Append("Memory files in subdirectories:\n").Append(files).Append("\n\n");
    }

    private static string Tools(bool review) =>
        $"""
        How to work
        - You can only read: read, memory read, skill list/load, history recall and task get/list. Other tools are refused.
        - Read the current text of a memory or skill file before you change it (memory read, skill load){(
            review ? ", and a project file before you write a note about it" : ""
        )}. Every oldText must match the current file exactly once.
        - One rule per proposal, a few lines at most.
        """;

    // Fact promotion over an Agent family's compaction facts.
    internal static string Facts(
        string agent,
        IReadOnlyList<string> family,
        string relations,
        string memory,
        string skills,
        string nestedMemory,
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
            3. Drop a group that is already stated somewhere (see "Leave out"), and groups of work state, environment-dependent failures, negative tool claims, transient errors or one-off narratives.
            4. Choose one place for each remaining group, and write the lesson as one rule with the working command or condition, not the story of the failure.
            5. Account for each [pending] fact in this batch: cite it in a proposal, mark it covered (already stated), or mark it dropped with a reason. When all proposal slots are used (or the limit is 0), leave facts that deserve a proposal out of all three lists; they stay pending for the next run. Still list the covered and dropped ones.
            6. Group hashes with the same disposition. Reference facts are only for recurrence. Copy the exact fact:<hash> IDs. Prioritize the strongest groups before checking files; do not explore unrelated documents.


            """
        );
        text.Append(Placement(nestedMemory.Length > 0, review: false))
            .Append("\n\n")
            .Append(Tools(review: false))
            .Append("\n\n");
        text.Append($"{AgentsStart}{agent} and the Agents it inherits from.\n");
        text.Append("Agents in the family:\n").Append(relations).Append("\n\n");
        if (memory.Length > 0)
            text.Append("Memory of family Agents that is not in your instructions:\n")
                .Append(memory)
                .Append("\n\n");
        if (skills.Length > 0)
            text.Append("Agent-local skills of family Agents:\n").Append(skills).Append("\n\n");
        AppendNested(text, nestedMemory);
        text.Append(ProposalsStart)
            .Append(proposals.Length == 0 ? "(none)" : proposals)
            .Append("\n\n");
        text.Append(FactsStart).Append(facts).Append("\n\n");
        text.Append(Answer(review: false))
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
        string nestedMemory,
        string proposals
    )
    {
        var text = new StringBuilder();
        text.Append(
            """
            Review for lasting lessons. Look back at your own work in this Session and decide whether later Sessions need a change to memory or skills. A person reads every proposal, and nothing is applied before they accept it. Most reviews find nothing, and an empty result is then the right answer. When unsure, leave it out.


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
            What is worth a proposal
            Each proposal has one basis:
            - "repeated": the same mistake, detour or correction happened at least twice here, and a fresh Session doing similar work would very likely repeat it. Cite each time separately.
            - "stated": the user said that it holds beyond the work at hand ("from now on", "in every project"). Copy the exact passage into quote and cite that message; copy the few words in it that say it lasts into lasting. They name later work or other projects; "always", "never" or "don't ever" alone usually mean the task at hand. Without such words it is an instruction for the current work: leave it out.
            - "wrong": a sentence in a memory or skill file is wrong and misled this work. Copy that sentence into quote and replace it.
            Then name the situation in which a later Session would use it. If there is hardly one, leave it out.


            """
        );
        text.Append(Placement(nestedMemory.Length > 0, review: true))
            .Append("\n\n")
            .Append(Tools(review: true))
            .Append('\n');
        text.Append(
            $"- You can edit memory and skills of these Agents: {string.Join(", ", agents)}. For a skill shared by every Agent, set target.agent to \"@skills\" (check with skill load that its source is shared).\n"
        );
        text.Append(
            "- Ground every proposal in this conversation: cite msg#<seq>, msg#<first>-<last> or B#<id> of this Session as evidence.\n\n"
        );
        AppendNested(text, nestedMemory);
        text.Append(ProposalsStart)
            .Append(proposals.Length == 0 ? "(none)" : proposals)
            .Append("\n\n");
        text.Append(Answer(review: true)).Append("\nAt most 3 proposals.");
        return text.ToString();
    }

    internal static string Repair(IReadOnlyList<string> errors) =>
        "Your answer was not accepted:\n- "
        + string.Join("\n- ", errors)
        + "\nAnswer again with the complete corrected json block.";
}
