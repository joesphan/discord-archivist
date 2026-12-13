using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace DiscordArchivistTray
{
    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            bool created;
            using (Mutex mutex = new Mutex(true, "Local\\DiscordArchivistTray", out created))
            {
                if (!created) return;
                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Application.Run(new TrayContext());
            }
        }
    }

    internal sealed class TrayContext : ApplicationContext
    {
        private const string TaskName = "discord-archivist";
        private const string HealthUrl = "http://127.0.0.1:8787/health";
        private const string RepoDir = @"C:\Users\joesp\Documents\GitHub\discord-archivist";

        private readonly string _logPath;
        private readonly NotifyIcon _icon;
        private readonly ContextMenuStrip _menu;
        private readonly ToolStripMenuItem _statusItem;
        private readonly ToolStripMenuItem _autoItem;
        private readonly Control _invoker;
        private readonly System.Threading.Timer _timer;
        private readonly Icon _upIcon;
        private readonly Icon _downIcon;
        private readonly IntPtr _upHandle;
        private readonly IntPtr _downHandle;

        private bool _lastUp;
        private bool _haveState;
        private int _downStreak;
        private bool _restarting;
        private DateTime _lastRestart = DateTime.MinValue;
        private bool _autoRestart = true;

        public TrayContext()
        {
            Directory.CreateDirectory(Path.Combine(RepoDir, "data"));
            _logPath = Path.Combine(RepoDir, "data", "tray.log");

            _invoker = new Control();
            if (_invoker.Handle == IntPtr.Zero) throw new InvalidOperationException("no UI handle");

            _upIcon = MakeIcon(true, out _upHandle);
            _downIcon = MakeIcon(false, out _downHandle);

            _statusItem = new ToolStripMenuItem("Archivist: starting");
            _statusItem.Enabled = false;

            ToolStripMenuItem healthItem = new ToolStripMenuItem("Open health page", null, delegate { OpenUrl(HealthUrl); });
            ToolStripMenuItem dataItem = new ToolStripMenuItem("Open data folder", null, delegate { OpenPath(Path.Combine(RepoDir, "data")); });
            ToolStripMenuItem restartItem = new ToolStripMenuItem("Restart archivist", null, delegate { Restart("manual"); });
            _autoItem = new ToolStripMenuItem("Auto-restart when down");
            _autoItem.CheckOnClick = true;
            _autoItem.Checked = true;
            _autoItem.CheckedChanged += delegate
            {
                _autoRestart = _autoItem.Checked;
                Log("auto-restart " + (_autoRestart ? "on" : "off"));
            };
            ToolStripMenuItem logItem = new ToolStripMenuItem("Open tray log", null, delegate { OpenPath(_logPath); });
            ToolStripMenuItem exitItem = new ToolStripMenuItem("Exit tray (service keeps running)", null, delegate { ExitTray(); });

            _menu = new ContextMenuStrip();
            _menu.Items.Add(_statusItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(healthItem);
            _menu.Items.Add(dataItem);
            _menu.Items.Add(restartItem);
            _menu.Items.Add(_autoItem);
            _menu.Items.Add(logItem);
            _menu.Items.Add(new ToolStripSeparator());
            _menu.Items.Add(exitItem);

            _icon = new NotifyIcon();
            _icon.Icon = _downIcon;
            _icon.Text = "discord-archivist: starting";
            _icon.ContextMenuStrip = _menu;
            _icon.Visible = true;
            _icon.DoubleClick += delegate { OpenUrl(HealthUrl); };

            Log("tray started");
            _timer = new System.Threading.Timer(Poll, null, 0, 4000);
        }

        private static Icon MakeIcon(bool up, out IntPtr handle)
        {
            Bitmap bmp = new Bitmap(32, 32);
            using (Graphics g = Graphics.FromImage(bmp))
            {
                g.SmoothingMode = SmoothingMode.AntiAlias;
                g.Clear(Color.Transparent);
                using (SolidBrush bg = new SolidBrush(Color.FromArgb(32, 34, 37)))
                    g.FillEllipse(bg, 1, 1, 30, 30);
                using (Font f = new Font("Segoe UI", 16, FontStyle.Bold, GraphicsUnit.Pixel))
                using (SolidBrush fg = new SolidBrush(Color.White))
                    g.DrawString("A", f, fg, 9, 4);
                using (SolidBrush dot = new SolidBrush(up ? Color.FromArgb(67, 181, 129) : Color.FromArgb(220, 70, 70)))
                    g.FillEllipse(dot, 21, 21, 9, 9);
                using (Pen ring = new Pen(Color.FromArgb(32, 34, 37), 2))
                    g.DrawEllipse(ring, 21, 21, 9, 9);
            }
            handle = bmp.GetHicon();
            return Icon.FromHandle(handle);
        }

        private void Poll(object state)
        {
            bool up;
            string detail;
            try
            {
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(HealthUrl);
                req.Proxy = null;
                req.Timeout = 1500;
                req.ReadWriteTimeout = 1500;
                req.KeepAlive = false;
                using (HttpWebResponse res = (HttpWebResponse)req.GetResponse())
                using (StreamReader reader = new StreamReader(res.GetResponseStream()))
                {
                    string body = reader.ReadToEnd();
                    up = body.IndexOf("\"ok\": true", StringComparison.Ordinal) >= 0
                        || body.IndexOf("\"ok\":true", StringComparison.Ordinal) >= 0;
                    Match mode = Regex.Match(body, "\"mode\"\\s*:\\s*\"([^\"]+)\"");
                    Match uptime = Regex.Match(body, "\"uptime_s\"\\s*:\\s*(\\d+)");
                    detail = mode.Success ? mode.Groups[1].Value : "unknown";
                    if (uptime.Success) detail += ", " + FormatUptime(long.Parse(uptime.Groups[1].Value));
                }
            }
            catch
            {
                up = false;
                detail = "down";
            }

            try
            {
                _invoker.BeginInvoke((MethodInvoker)delegate { Apply(up, detail); });
            }
            catch
            {
                // The tray is shutting down.
            }
        }

        private void Apply(bool up, string detail)
        {
            _icon.Icon = up ? _upIcon : _downIcon;
            string text = "discord-archivist: " + (up ? "UP" : "DOWN") + " (" + detail + ")";
            if (text.Length > 63) text = text.Substring(0, 63);
            _icon.Text = text;
            _statusItem.Text = "Archivist: " + (up ? "UP" : "DOWN") + " - " + detail;

            if (!_haveState || up != _lastUp)
            {
                Log(up ? "health UP (" + detail + ")" : "health DOWN");
                if (_haveState)
                {
                    _icon.ShowBalloonTip(4000, "discord-archivist",
                        up ? "Archivist is up." : "Archivist is down; restarting if enabled.",
                        up ? ToolTipIcon.Info : ToolTipIcon.Warning);
                }
                _haveState = true;
                _lastUp = up;
            }

            if (up)
            {
                _downStreak = 0;
                return;
            }

            _downStreak++;
            if (_autoRestart && !_restarting && _downStreak >= 2
                && (DateTime.UtcNow - _lastRestart).TotalSeconds >= 30)
            {
                Restart("auto");
            }
        }

        private void Restart(string reason)
        {
            if (_restarting) return;
            _restarting = true;
            _lastRestart = DateTime.UtcNow;
            Log("restart (" + reason + ")");
            ThreadPool.QueueUserWorkItem(delegate(object unused)
            {
                try
                {
                    RunTask("/end");
                    Thread.Sleep(700);
                    RunTask("/run");
                }
                catch (Exception ex)
                {
                    Log("restart failed: " + ex.Message);
                }
                finally
                {
                    _restarting = false;
                }
            });
        }

        private void RunTask(string verb)
        {
            ProcessStartInfo psi = new ProcessStartInfo("schtasks.exe", verb + " /tn \"" + TaskName + "\"");
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            using (Process p = Process.Start(psi))
            {
                string output = p.StandardOutput.ReadToEnd();
                string error = p.StandardError.ReadToEnd();
                p.WaitForExit(5000);
                if (p.ExitCode != 0)
                    Log("schtasks " + verb + " exit " + p.ExitCode + ": " + (error + output).Trim());
            }
        }

        private static string FormatUptime(long seconds)
        {
            if (seconds < 120) return seconds + "s";
            if (seconds < 7200) return (seconds / 60) + "m";
            if (seconds < 172800) return (seconds / 3600) + "h";
            return (seconds / 86400) + "d";
        }

        private void OpenUrl(string url)
        {
            try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
            catch (Exception ex) { Log("open url failed: " + ex.Message); }
        }

        private void OpenPath(string path)
        {
            try
            {
                if (File.Exists(path)) Process.Start("notepad.exe", "\"" + path + "\"");
                else Process.Start("explorer.exe", "\"" + path + "\"");
            }
            catch (Exception ex) { Log("open path failed: " + ex.Message); }
        }

        private void ExitTray()
        {
            Log("tray exit");
            _timer.Dispose();
            _icon.Visible = false;
            _icon.Dispose();
            DestroyIcon(_upHandle);
            DestroyIcon(_downHandle);
            _invoker.Dispose();
            ExitThread();
        }

        private void Log(string message)
        {
            try
            {
                string line = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + " " + message + Environment.NewLine;
                lock (typeof(TrayContext)) File.AppendAllText(_logPath, line);
            }
            catch
            {
                // Logging is best-effort.
            }
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool DestroyIcon(IntPtr hIcon);
    }
}
