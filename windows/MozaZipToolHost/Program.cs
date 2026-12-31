using System;
using System.Drawing;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace MozaZipToolHost
{
    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm());
        }
    }

    internal sealed class MainForm : Form
    {
        private const string StartUrl = "https://mozart1319.github.io/ziptool/";
        private readonly WebView2 _webView = new WebView2();

        public MainForm()
        {
            Text = "Moza ZipExtract";
            Width = 1100;
            Height = 800;
            MinimumSize = new Size(360, 520);
            _webView.Dock = DockStyle.Fill;
            _webView.CoreWebView2InitializationCompleted += OnInitializationCompleted;
            Controls.Add(_webView);
            Shown += async (sender, args) =>
            {
                try
                {
                    await _webView.EnsureCoreWebView2Async();
                }
                catch (Exception)
                {
                    Text = "Moza ZipExtract - WebView2 unavailable";
                }
            };
        }

        private void OnInitializationCompleted(object sender, CoreWebView2InitializationCompletedEventArgs e)
        {
            if (e.IsSuccess)
            {
                // Extract all triggers several downloads in quick succession.
                // WebView2 blocks those by default unless the host allows the
                // MultipleAutomaticDownloads permission for our own origin.
                _webView.CoreWebView2.PermissionRequested += OnPermissionRequested;
                _webView.CoreWebView2.Navigate(StartUrl);
            }
            else
            {
                Text = "Moza ZipExtract - WebView2 unavailable";
            }
        }

        private void OnPermissionRequested(object sender, CoreWebView2PermissionRequestedEventArgs args)
        {
            if (args.PermissionKind != CoreWebView2PermissionKind.MultipleAutomaticDownloads)
            {
                return;
            }
            Uri uri;
            if (Uri.TryCreate(args.Uri, UriKind.Absolute, out uri)
                && string.Equals(uri.Host, "mozart1319.github.io", StringComparison.OrdinalIgnoreCase))
            {
                args.State = CoreWebView2PermissionState.Allow;
                try { args.SavesInProfile = false; } catch (Exception) { }
            }
        }

    }
}