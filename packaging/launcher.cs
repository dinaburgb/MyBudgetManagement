// MyBudget.exe - small Windows launcher for the packaged app.
//
// Starts the bundled Node server without a console window, opens the app window,
// and shows a tray icon (open / exit) for as long as the server is running.
// Compiled by build-release.ps1 with the C# 5 compiler that ships with Windows,
// so newer C# syntax is not available here.
//
// Layout next to the exe:  node\node.exe   app\server\index.js
// User data lives in %LOCALAPPDATA%\MyBudget, so replacing the program folder
// with a newer version never touches it.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Threading;
using System.Windows.Forms;

static class Launcher
{
    const int FirstPort = 3000, LastPort = 3010;
    static readonly Queue<string> Tail = new Queue<string>();
    static Process server;
    static int port;

    [STAThread]
    static int Main()
    {
        Application.EnableVisualStyles();
        bool first;
        using (var mutex = new Mutex(true, "Local\\MyBudgetLauncher", out first))
        {
            // Already running: just bring up another window on the same server.
            // A first launch may still be starting up, so give it some time.
            int running = FindRunning();
            for (int i = 0; !first && running == 0 && i < 40; i++) { Thread.Sleep(500); running = FindRunning(); }
            if (running != 0) { OpenWindow(running); return 0; }
            if (!first) { Error("התוכנה כבר פועלת, אבל אינה מגיבה. סגרו אותה מהסמל שליד השעון ונסו שוב."); return 1; }
            return Run();
        }
    }

    static int Run()
    {
        string root = AppDomain.CurrentDomain.BaseDirectory;
        string node = Path.Combine(root, "node", "node.exe");
        string script = Path.Combine(root, "app", "server", "index.js");
        if (!File.Exists(node) || !File.Exists(script))
        {
            Error("חסרים קבצים של התוכנה.\nיש לחלץ קודם את כל קובץ ה-ZIP לתיקייה, ואז להפעיל את MyBudget.exe מתוכה.");
            return 1;
        }
        port = FreePort();
        if (port == 0) { Error("לא נמצאה כתובת פנויה להפעלת התוכנה (פורטים 3000-3010)."); return 1; }

        // MYBUDGET_HOME overrides the data location (used for testing).
        string home = Environment.GetEnvironmentVariable("MYBUDGET_HOME");
        if (string.IsNullOrEmpty(home))
            home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "MyBudget");
        string data = Path.Combine(home, "data"), logs = Path.Combine(home, "logs");
        Directory.CreateDirectory(data);
        Directory.CreateDirectory(logs);

        var psi = new ProcessStartInfo(node, "\"" + script + "\"");
        psi.WorkingDirectory = Path.Combine(root, "app");
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        psi.RedirectStandardOutput = true;
        psi.RedirectStandardError = true;
        psi.StandardOutputEncoding = System.Text.Encoding.UTF8;
        psi.StandardErrorEncoding = System.Text.Encoding.UTF8;
        psi.EnvironmentVariables["PORT"] = port.ToString();
        psi.EnvironmentVariables["NO_OPEN"] = "1";
        psi.EnvironmentVariables["MYFINANCE_DATA_DIR"] = data;
        psi.EnvironmentVariables["MYFINANCE_CRYPTO_DIR"] = data;
        psi.EnvironmentVariables["MYFINANCE_LOGS_DIR"] = logs;

        server = new Process();
        server.StartInfo = psi;
        // Kept in memory only (for the error box): server output is never written
        // to disk here, because it can mention accounts.
        server.OutputDataReceived += Remember;
        server.ErrorDataReceived += Remember;
        server.Start();
        server.BeginOutputReadLine();
        server.BeginErrorReadLine();

        for (int i = 0; i < 120 && !server.HasExited && !IsOurs(port); i++) Thread.Sleep(250);
        if (server.HasExited || !IsOurs(port))
        {
            if (!server.HasExited) server.Kill();
            string tail;
            lock (Tail) tail = string.Join("\n", Tail.ToArray());
            Error("התוכנה לא הצליחה לעלות.\n\n" + tail);
            return 1;
        }

        OpenWindow(port);
        RunTray();
        return 0;
    }

    static void RunTray()
    {
        var menu = new ContextMenuStrip();
        menu.RightToLeft = RightToLeft.Yes;
        menu.Items.Add("פתיחת התוכנה", null, delegate { OpenWindow(port); });
        menu.Items.Add("יציאה", null, delegate { StopServer(); });

        var tray = new NotifyIcon();
        tray.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        tray.Text = "MyBudget";
        tray.ContextMenuStrip = menu;
        tray.DoubleClick += delegate { OpenWindow(port); };
        tray.Visible = true;

        // The close button inside the app stops the server; follow it.
        var timer = new System.Windows.Forms.Timer();
        timer.Interval = 500;
        timer.Tick += delegate { if (server.HasExited) { timer.Stop(); Application.Exit(); } };
        timer.Start();

        Application.Run();
        tray.Visible = false;
        tray.Dispose();
    }

    static void StopServer()
    {
        try
        {
            var req = Request("/api/app/shutdown", port);
            req.Method = "POST";
            req.ContentLength = 0;
            using (req.GetResponse()) { }
        }
        catch (WebException) { }
        // The server also closes leftover bank windows, which can take seconds.
        if (!server.WaitForExit(12000)) server.Kill();
    }

    static void Remember(object sender, DataReceivedEventArgs e)
    {
        if (e.Data == null) return;
        lock (Tail) { Tail.Enqueue(e.Data); if (Tail.Count > 12) Tail.Dequeue(); }
    }

    static HttpWebRequest Request(string path, int p)
    {
        var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + p + path);
        req.Proxy = null;
        req.Timeout = 1500;
        return req;
    }

    // Is the program answering on this port MyBudget (and not something else)?
    static bool IsOurs(int p)
    {
        try
        {
            using (var res = Request("/api/auth/status", p).GetResponse())
            using (var reader = new StreamReader(res.GetResponseStream()))
                return reader.ReadToEnd().Contains("\"passwordSet\"");
        }
        catch (Exception) { return false; }
    }

    static HashSet<int> UsedPorts()
    {
        var used = new HashSet<int>();
        foreach (var ep in IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners()) used.Add(ep.Port);
        return used;
    }

    static int FindRunning()
    {
        var used = UsedPorts();
        for (int p = FirstPort; p <= LastPort; p++) if (used.Contains(p) && IsOurs(p)) return p;
        return 0;
    }

    static int FreePort()
    {
        var used = UsedPorts();
        for (int p = FirstPort; p <= LastPort; p++) if (!used.Contains(p)) return p;
        return 0;
    }

    // A Chrome/Edge "app" window can be closed by the in-app close button.
    static void OpenWindow(int p)
    {
        string url = "http://localhost:" + p;
        if (Environment.GetEnvironmentVariable("NO_OPEN") == "1") return;
        string pf = Environment.GetEnvironmentVariable("ProgramFiles");
        string pf86 = Environment.GetEnvironmentVariable("ProgramFiles(x86)");
        string local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        const string chrome = @"\Google\Chrome\Application\chrome.exe", edge = @"\Microsoft\Edge\Application\msedge.exe";
        foreach (string exe in new[] { pf + chrome, pf86 + chrome, local + chrome, pf86 + edge, pf + edge })
            if (File.Exists(exe)) { Process.Start(exe, "--app=" + url); return; }
        Process.Start(url);
    }

    static void Error(string text)
    {
        MessageBox.Show(text, "MyBudget", MessageBoxButtons.OK, MessageBoxIcon.Error, MessageBoxDefaultButton.Button1,
            MessageBoxOptions.RtlReading | MessageBoxOptions.RightAlign);
    }
}
