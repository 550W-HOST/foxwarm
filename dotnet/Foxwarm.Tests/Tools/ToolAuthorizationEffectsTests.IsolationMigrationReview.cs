using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// Regressions for the independent review of the R1 isolation migration.
public sealed partial class ToolAuthorizationEffectsTests
{

    private static JsonArray LayerFor(string isolation) =>
        IsolationMigrationRules
            .Generate("alpha", IsolatedToolCompatibility.Metadata(Obj(isolation)), false)
            .Rules;

}
