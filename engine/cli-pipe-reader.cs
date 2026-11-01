using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace DualAgentStudio {
    // One producer per pipe; only the calling runspace consumes lines. The
    // append-only character buffer is also the queue: even millions of empty
    // lines cannot allocate millions of queue nodes or stall native shutdown.
    public sealed class CliPipeReader {
        private const int TotalLimit = 4 * 1024 * 1024;
        private readonly int lineLimit;
        private readonly char[] text = new char[TotalLimit];
        private int length, consumed;
        private volatile int published;
        private volatile bool eof;
        private readonly FileStream transport;
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DuplicateHandle(IntPtr sourceProcess, SafeFileHandle source,
            IntPtr targetProcess, out SafeFileHandle target, uint access, bool inherit, uint options);
        [DllImport("kernel32.dll")]
        private static extern IntPtr GetCurrentProcess();
        public Task Completion { get; private set; }
        public bool Eof { get { return eof; } }
        public bool HasLines { get { return consumed < published; } }
        // Counts only; never expose buffered native text through diagnostics.
        public int TotalChars { get { return Volatile.Read(ref length); } }
        public int PublishedChars { get { return published; } }
        public int ConsumedChars { get { return consumed; } }
        public string Text { get { return new string(text, 0, length); } } // after Completion
        public CliPipeReader(StreamReader reader, bool lines) : this(reader, lines, false) { }
        public CliPipeReader(StreamReader reader, bool lines, bool codexJson,
                             CancellationToken cancellation = default(CancellationToken)) {
            // Preserve the decoded-character contract and provider-aware caps.
            lineLimit = codexJson ? TotalLimit : 1024 * 1024;
            // Process uses a synchronous FileStream on Windows. Its async-read
            // semaphore also gates Dispose: reading through that same instance
            // could block a runspace callback which closes StandardOutput.
            // Duplicate only this invocation's read handle (never inheritable),
            // so closing the original cannot wait on our read/handle ownership.
            // Keep the copy until cancellation/owned cleanup releases I/O.
            var original = reader.BaseStream as FileStream;
            if (original != null && RuntimeInformation.IsOSPlatform(OSPlatform.Windows)) {
                SafeFileHandle handle;
                IntPtr owner = GetCurrentProcess();
                if (!DuplicateHandle(owner, original.SafeFileHandle, owner, out handle, 0, false, 2)) throw new Win32Exception();
                try { transport = new FileStream(handle, FileAccess.Read, 1, original.IsAsync); }
                catch { handle.Dispose(); throw; }
            }
            Stream stream = transport ?? reader.BaseStream;
            // Neither synchronous pipe completions nor runspace callbacks can
            // suspend the other pipe or the initial full-duplex stdin write.
            Completion = Task.Run(() => Read(stream, lines, cancellation));
        }
        public bool TryReadLine(out string line) {
            int end = published;
            if (consumed >= end) { line = null; return false; }
            int start = consumed, next = start;
            while (next < end && text[next] != '\n') next++;
            consumed = next < end ? next + 1 : next;
            // Match historical CRLF trimming, including repeated CRs, but keep
            // an unterminated final line intact.
            if (next < end) while (next > start && text[next - 1] == '\r') next--;
            line = new string(text, start, next - start);
            return true;
        }
        // Deadline exhaustion cannot grant a new wait budget. Observe and release
        // late cancellation/read faults without returning to a disposed runspace.
        public static void ObserveCompletion(Task task) {
            task.ContinueWith(done => { var error = done.Exception; done.Dispose(); },
                CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }
        public void ReleaseWhenComplete() {
            Completion.ContinueWith(done => { var error = done.Exception; if (transport != null) transport.Dispose(); },
                CancellationToken.None, TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
        }
        private async Task Read(Stream stream, bool lines, CancellationToken cancellation) {
            var bytes = new byte[8192]; var chars = new char[8194];
            var decoder = new UTF8Encoding(false).GetDecoder();
            int pending = 0;
            for (;;) {
                cancellation.ThrowIfCancellationRequested();
                int size = await stream.ReadAsync(bytes, 0, bytes.Length, cancellation).ConfigureAwait(false);
                int n = decoder.GetChars(bytes, 0, size, chars, 0, size == 0);
                if (n > TotalLimit - length) throw new IOException("OUTPUT_LIMIT_EXCEEDED");
                Array.Copy(chars, 0, text, length, n);
                int complete = published;
                if (lines) for (int i = 0; i < n; i++) {
                    if (chars[i] == '\n') { pending = 0; complete = length + i + 1; }
                    else if (++pending > lineLimit) throw new IOException("OUTPUT_LINE_LIMIT_EXCEEDED");
                }
                length += n;
                // Release publication occurs only after complete lines are stored.
                published = complete;
                if (size == 0) break;
            }
            if (lines) published = length; // final unterminated line, once
            eof = true;
        }
    }
}
