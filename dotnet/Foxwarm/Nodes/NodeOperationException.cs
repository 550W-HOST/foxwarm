namespace Foxwarm.Nodes;

/// <summary>
/// A Node didn't do what it was asked: its client reported an error, or the Node is offline, gone or
/// can't be used for this. It says nothing about Main itself being in a wrong state.
/// </summary>
internal class NodeOperationException(string message) : InvalidOperationException(message);
