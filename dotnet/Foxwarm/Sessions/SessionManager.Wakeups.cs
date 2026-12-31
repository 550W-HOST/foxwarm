namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    private Foxwarm.Timers.IProducerAdmission? producers;
    internal Foxwarm.Terminal.TerminalRegistry? LocalTerminals { get; set; }

    internal Foxwarm.Timers.IProducerAdmission? ScheduledProducers => producers;

    internal void EnableScheduledProducers(Foxwarm.Timers.RuntimeSchedule schedule)
    {
        producers = schedule.Admission;
        timers.EnableWakeups(schedule.Occurrence, producers);
    }

    // Evaluated under the generation admission gate. Never read a database or wait for a
    // producer here: this decision is followed by an ordered stop, settle and persisted scan.
    internal bool MayUnload
    {
        get
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (!accepting || LocalTerminals?.HasLiveShells == true || !deferredRecovery.IsCompleted || ManagedChannels?.HasLiveTransport == true
                || Nodes.HasConnections || ToolScript.HasActiveRuns || executor.TrackedCount != 0
                || waitTimeouts.DueWithin(now + (long)Foxwarm.Timers.MainTimers.WakeLead.TotalMilliseconds)
                || NextScriptDue() <= DateTimeOffset.UtcNow + Foxwarm.Timers.MainTimers.WakeLead
                || timers.NeedsActiveRuntime(now))
                return false;
            lock (copyGate)
                if (copies.Count != 0) return false;
            return !sessions.Values.Any(owner => owner.Processing || owner.Entry.HasProcessor || owner.Compactor.Active
                || owner.HasSubscribers || HasNotify(owner) || owner.Entry.WithState(state => state.Busy));
        }
    }

    internal bool HasDrainWork => !deferredRecovery.IsCompleted || ToolScript.HasActiveRuns || executor.TrackedCount != 0
        || sessions.Values.Any(owner => owner.Processing || owner.Entry.HasProcessor || owner.Compactor.Active || HasNotify(owner) || owner.Entry.WithState(state => state.Busy));

    // Preserve ordinary durable ingress, including channel receipts and message
    // timers. Only their consumers pause. Successful retirement leaves the queues
    // for normal owner recovery, while a withdrawn hand-off wakes them in place.
    private volatile bool turnsPaused;

    internal void PauseForImport()
    {
        turnsPaused = true;
        timers.HoldScriptClocks();
    }

    internal bool SettlingForImport => HasDrainWork || timers.HasScriptDelivery;

    internal void ResumeAfterImport()
    {
        if (!turnsPaused || !Accepting) return;
        turnsPaused = false;
        timers.ResumeScriptClocks();
        foreach (var owner in sessions.Values)
        {
            using var use = TryUseOwner(owner);
            if (use is not null && owner.Registry.HasRunnableWork(owner.Entry))
                owner.Registry.Trigger(owner.Id);
        }
    }

    internal async Task StopWakeupProducersAsync()
    {
        Proposals.CancelRuns();
        timers.StopFuture();
        waitTimeouts.Stop();
        waitLiveness.Stop();
        if (ManagedChannels is { } channels)
        {
            if (!await channels.SettleHostedPollersAsync().ConfigureAwait(false)) BeginShutdown();
            await channels.StopIngressAsync().ConfigureAwait(false);
        }
    }

    internal async Task SettleWakeupProducersAsync()
    {
        await timers.DisposeAsync();
        await waitTimeouts.DrainAsync();
        await waitLiveness.DrainAsync();
    }
}
