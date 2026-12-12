using System.Runtime.InteropServices;

namespace Foxwarm.ImageDecoder;

internal static partial class Sandbox
{
    // libseccomp resolves names for the current architecture and rejects alternate syscall ABIs.
    private const string Library = "libseccomp.so.2";

    [LibraryImport(Library)]
    private static partial nint seccomp_init(uint action);

    [LibraryImport(Library)]
    private static partial int seccomp_attr_set(nint context, int attribute, uint value);

    [LibraryImport(Library, StringMarshalling = StringMarshalling.Utf8)]
    private static partial int seccomp_syscall_resolve_name(string name);

    [LibraryImport(Library)]
    private static unsafe partial int seccomp_rule_add_array(
        nint context,
        uint action,
        int syscall,
        uint count,
        Comparison* args
    );

    [LibraryImport(Library)]
    private static partial int seccomp_load(nint context);

    [LibraryImport(Library)]
    private static partial void seccomp_release(nint context);

    [LibraryImport("libc")]
    private static partial int getpid();

    [LibraryImport("libc")]
    private static partial int getrlimit(int resource, out Limits limits);

    [StructLayout(LayoutKind.Sequential)]
    private struct Limits
    {
        public ulong Soft,
            Hard;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Comparison(uint argument, int op, ulong a, ulong b = 0)
    {
        public uint Argument = argument;
        public int Operator = op;
        public ulong A = a,
            B = b;
    }

    internal static unsafe bool Enter()
    {
        // NativeAOT starts its finalizer thread asynchronously. Its libc/runtime startup
        // registers thread state and names the thread. Join that initialization before TSYNC
        // rather than allowing those extra syscalls while processing media.
        GC.WaitForPendingFinalizers();
        // prlimit installs both hard and soft limits before the native runtime starts. A direct
        // invocation without these ceilings must fail before reading any media, too.
        if (!Capped(9, 1UL << 30) || !Capped(0, 10) || !Capped(4, 0))
            return false;
        var ctx = seccomp_init(0x80000000); // SCMP_ACT_KILL_PROCESS
        if (ctx == 0)
            return false;
        try
        {
            if (seccomp_attr_set(ctx, 4, 1) != 0)
                return false; // CTL_TSYNC: includes runtime threads
            bool Rule(uint action, string call, params ReadOnlySpan<Comparison> comparisons)
            {
                int number = seccomp_syscall_resolve_name(call);
                if (number == -1)
                    return false;
                fixed (Comparison* ptr = comparisons)
                    return seccomp_rule_add_array(
                            ctx,
                            action,
                            number,
                            (uint)comparisons.Length,
                            ptr
                        ) == 0;
            }
            bool Allow(string call, params ReadOnlySpan<Comparison> comparisons) =>
                Rule(0x7fff0000, call, comparisons); // SCMP_ACT_ALLOW
            // No open, socket, exec, clone, process inspection, unrestricted FD operations, or
            // file-backed mmap. The only accessible external data streams are our dedicated pipes.
            foreach (
                string call in new[]
                {
                    "brk",
                    "munmap",
                    "mprotect",
                    "madvise",
                    "futex",
                    "getpid",
                    "gettid",
                    "clock_gettime",
                    "sched_yield",
                    "rt_sigprocmask",
                    "rt_sigreturn",
                    "sigaltstack",
                    "exit",
                    "exit_group",
                    "getrandom",
                    "restart_syscall",
                }
            )
                if (!Allow(call))
                    return false;
            const int eq = 4,
                maskedEq = 7;
            // GC memory-load sampling must be able to fail without terminating the worker.
            // Deny its read-only /proc opens and fallback probes without executing them.
            const uint denied = 0x00050001; // SCMP_ACT_ERRNO(EPERM)
            return Rule(
                    denied,
                    "openat",
                    new Comparison(0, maskedEq, uint.MaxValue, unchecked((uint)-100)), // AT_FDCWD
                    new Comparison(2, eq, 0) // O_RDONLY
                )
                && Rule(denied, "sysinfo")
                && Rule(
                    denied,
                    "prlimit64",
                    new Comparison(0, eq, 0),
                    new Comparison(1, eq, 9), // RLIMIT_AS
                    new Comparison(2, eq, 0) // no new limit
                )
                && Allow("read", new Comparison(0, eq, 0))
                && Allow("write", new Comparison(0, eq, 1))
                && Allow("mmap", new Comparison(3, maskedEq, 0x23, 0x22)) // MAP_PRIVATE|MAP_ANONYMOUS
                // NativeAOT registers at startup. GC suspension only needs
                // MEMBARRIER_CMD_PRIVATE_EXPEDITED with zero flags after TSYNC.
                && Allow("membarrier", new Comparison(0, eq, 1 << 3), new Comparison(1, eq, 0))
                && Allow("sched_getaffinity", new Comparison(0, eq, 0))
                && Allow("tgkill", new Comparison(0, eq, (uint)getpid()))
                && seccomp_load(ctx) == 0;
        }
        finally
        {
            seccomp_release(ctx);
        }
    }

    private static bool Capped(int resource, ulong max) =>
        getrlimit(resource, out var r) == 0 && r.Hard <= max;
}
