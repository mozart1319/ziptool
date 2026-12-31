using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace DownloadProbe
{
    internal static class Program
    {
        [STAThread]
        private static int Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            var form = new ProbeForm();
            Application.Run(form);
            return form.ExitCode;
        }
    }

    internal sealed class ProbeForm : Form
    {
        private const string StartUrl = "https://mozart1319.github.io/ziptool/";
        private readonly WebView2 _webView = new WebView2();
        private readonly string _outDir;
        private readonly Timer _timer;
        private int _completed;
        private int _started;
        private bool _finished;
        private bool _scriptStarted;
        private readonly List<string> _permLog = new List<string>();
        public int ExitCode { get; private set; }

        public ProbeForm()
        {
            Text = "DownloadProbe";
            Width = 900;
            Height = 640;
            _outDir = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "probe-downloads");
            Directory.CreateDirectory(_outDir);
            _webView.Dock = DockStyle.Fill;
            _webView.CoreWebView2InitializationCompleted += OnInitCompleted;
            Controls.Add(_webView);
            _timer = new Timer { Interval = 60000 };
            _timer.Tick += (s, e) => Finish(false, "timeout started=" + _started + " completed=" + _completed);
            Shown += async (s, e) =>
            {
                _timer.Start();
                try { await _webView.EnsureCoreWebView2Async(); }
                catch (Exception ex) { Finish(false, "webview2 unavailable: " + ex.Message); }
            };
        }

        private void OnInitCompleted(object sender, CoreWebView2InitializationCompletedEventArgs e)
        {
            if (!e.IsSuccess)
            {
                Finish(false, "webview2 init failed");
                return;
            }
            _webView.CoreWebView2.PermissionRequested += OnPermissionRequested;
            _webView.CoreWebView2.DownloadStarting += OnDownloadStarting;
            _webView.CoreWebView2.NavigationCompleted += OnNavigationCompleted;
            _webView.CoreWebView2.Navigate(StartUrl);
        }

        private void OnPermissionRequested(object sender, CoreWebView2PermissionRequestedEventArgs args)
        {
            _permLog.Add(args.PermissionKind + ":" + args.Uri + ":user=" + args.IsUserInitiated);
            if (args.PermissionKind == CoreWebView2PermissionKind.MultipleAutomaticDownloads)
            {
                args.State = CoreWebView2PermissionState.Allow;
                try { args.SavesInProfile = false; } catch (Exception) { }
            }
        }

        private void OnDownloadStarting(object sender, CoreWebView2DownloadStartingEventArgs args)
        {
            _started++;
            try
            {
                // This WebView2 SDK has no SuggestedFileName, so name downloads
                // by download order: probe1.txt ... probe4.txt (matches Finish).
                var name = "probe" + _started + ".txt";
                args.ResultFilePath = Path.Combine(_outDir, name);
            }
            catch (Exception) { }
            args.DownloadOperation.StateChanged += (s, ev) =>
            {
                var op = (CoreWebView2DownloadOperation)s;
                if (op.State == CoreWebView2DownloadState.Completed ||
                    op.State == CoreWebView2DownloadState.Interrupted)
                {
                    _completed++;
                    if (_completed >= 4) Finish(true, "started=" + _started + " completed=" + _completed);
                }
            };
        }

        private async void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (_scriptStarted) return;
            _scriptStarted = true;
            if (!e.IsSuccess)
            {
                Finish(false, "navigation failed");
                return;
            }
            // Trigger one download per ExecuteScriptAsync call, sequentially from
            // C# (awaiting each script and a pause between), instead of one async
            // page script: WebView2 serializes a returned Promise as {} and the
            // in-page loop stopped after the first download
            // (PROBE FAIL timeout started=1 present=1/4, script-result {}).
            var log = new List<string>();
            try
            {
                string env = await _webView.CoreWebView2.ExecuteScriptAsync(
                    "'href=' + location.href + ' ds=' + (typeof DecompressionStream !== 'undefined' ? 'yes' : 'no')");
                log.Add("env=" + env);
                for (int i = 1; i <= 4; i++)
                {
                    string one =
                        "(function(){"
                        + " var b = new Blob(['probe-" + i + "'], { type: 'text/plain' });"
                        + " var u = URL.createObjectURL(b);"
                        + " var a = document.createElement('a');"
                        + " a.href = u; a.download = 'probe" + i + ".txt';"
                        + " document.body.appendChild(a); a.click(); a.remove();"
                        + " return 'clicked" + i + "'; })()";
                    string r = await _webView.CoreWebView2.ExecuteScriptAsync(one);
                    log.Add("download" + i + "=" + r);
                    await Task.Delay(400);
                }
            }
            catch (Exception ex) { log.Add("script-error:" + ex.Message); }
            try
            {
                File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "probe-script-result.txt"), string.Join("\n", log));
            }
            catch (Exception) { }
        }

        private void Finish(bool ok, string message)
        {
            if (_finished) return;
            _finished = true;
            _timer.Stop();
            var files = new List<string>();
            int present = 0;
            for (int i = 1; i <= 4; i++)
            {
                var p = Path.Combine(_outDir, "probe" + i + ".txt");
                bool exists = File.Exists(p) && new FileInfo(p).Length > 0;
                if (exists) present++;
                files.Add("probe" + i + ".txt=" + (exists ? "ok" : "missing"));
            }
            bool pass = ok && present == 4;
            ExitCode = pass ? 0 : 1;
            var text = "PROBE " + (pass ? "PASS" : "FAIL") + " " + message
                + " present=" + present + "/4 " + string.Join(" ", files)
                + " perms=[" + string.Join(";", _permLog) + "]";
            try
            {
                File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "probe-result.txt"), text);
                Console.WriteLine(text);
            }
            catch (Exception) { }
            Application.Exit();
        }
    }
}
