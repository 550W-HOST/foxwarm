using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Models;

internal sealed partial class ModelConfiguration
{
    /// <summary>
    /// The <c>bot.httpHost</c> Main already listens on although it started with another one;
    /// saving that value then needs no restart.
    /// </summary>
    internal string? OpenedListenAddress { get; set; }

    /// <summary>The address the next start listens on; null when the file isn't readable YAML.</summary>
    internal string? SavedListenAddress()
    {
        try
        {
            return SessionWait.Text(
                    ConfigurationYaml.Parse(ReadCurrentAppRaw(), "app config")["bot"]?["httpHost"]
                ) ?? HttpServerSettings.WildcardAddress;
        }
        catch (InvalidDataException)
        {
            return null;
        }
    }

    /// <summary>Changes only <c>bot.httpHost</c> in the config file, keeping its comments and layout.</summary>
    internal Task SaveListenAddressAsync(string address) =>
        PersistAppAsync(
            _ =>
                Task.FromResult(
                    Encoding.UTF8.GetBytes(
                        new ChannelDocument(ReadCurrentAppRaw()).SetListenAddress(address)
                    )
                ),
            CancellationToken.None
        );

    // The settings this process runs with, to tell which saved ones wait for a restart.
    private JsonObject RunningApp()
    {
        if (OpenedListenAddress is not { } address)
            return app;
        var running = (JsonObject)app.DeepClone();
        running["bot"]!["httpHost"] = address;
        return running;
    }
}
