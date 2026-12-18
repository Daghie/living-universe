// EvEJS Config Editor window.
//
// A plain Windows Forms window that hosts the editor in WebView2, the web engine
// built into Windows 10 and 11. No browser opens, so there is no browser profile,
// first-run page or sign-in prompt.
//
// It talks to the WebView2 runtime directly (EmbeddedBrowserWebView.dll from the
// installed runtime) instead of through the WebView2 SDK, so nothing has to be
// downloaded or shipped. The launcher compiles this file once and caches the DLL.

using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Win32;

namespace EvEJS
{
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT
    {
        public int Left, Top, Right, Bottom;
    }

    [ComImport, Guid("4E8A3389-C9D8-4BD2-B6B5-124FEE6CC14D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler
    {
        void Invoke(int errorCode, [MarshalAs(UnmanagedType.Interface)] ICoreWebView2Environment environment);
    }

    [ComImport, Guid("6C4819F3-C9B7-4260-8127-C9F5BDE7F68C"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2CreateCoreWebView2ControllerCompletedHandler
    {
        void Invoke(int errorCode, [MarshalAs(UnmanagedType.Interface)] ICoreWebView2Controller controller);
    }

    [ComImport, Guid("B96D755E-0319-4E92-A296-23436F46A1FC"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2Environment
    {
        void CreateCoreWebView2Controller(IntPtr parentWindow, [MarshalAs(UnmanagedType.Interface)] ICoreWebView2CreateCoreWebView2ControllerCompletedHandler handler);
    }

    // Only the members this host calls are typed; the rest hold their vtable slots.
    [ComImport, Guid("4D00C0D1-9434-4EB6-8078-8697A560334F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2Controller
    {
        void get_IsVisible(out int isVisible);
        void put_IsVisible(int isVisible);
        void get_Bounds(out RECT bounds);
        void put_Bounds(RECT bounds);
        void get_ZoomFactor(out double zoomFactor);
        void put_ZoomFactor(double zoomFactor);
        void add_ZoomFactorChanged(IntPtr handler, out long token);
        void remove_ZoomFactorChanged(long token);
        void SetBoundsAndZoomFactor(RECT bounds, double zoomFactor);
        void MoveFocus(int reason);
        void add_MoveFocusRequested(IntPtr handler, out long token);
        void remove_MoveFocusRequested(long token);
        void add_GotFocus(IntPtr handler, out long token);
        void remove_GotFocus(long token);
        void add_LostFocus(IntPtr handler, out long token);
        void remove_LostFocus(long token);
        void add_AcceleratorKeyPressed(IntPtr handler, out long token);
        void remove_AcceleratorKeyPressed(long token);
        void get_ParentWindow(out IntPtr parentWindow);
        void put_ParentWindow(IntPtr parentWindow);
        void NotifyParentWindowPositionChanged();
        void Close();
        void get_CoreWebView2([MarshalAs(UnmanagedType.Interface)] out ICoreWebView2 coreWebView2);
    }

    [ComImport, Guid("76ECEACB-0462-4D94-AC83-423A6793775E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface ICoreWebView2
    {
        void get_Settings(out IntPtr settings);
        void get_Source(out IntPtr uri);
        void Navigate([MarshalAs(UnmanagedType.LPWStr)] string uri);
    }

    public static class EditorWindow
    {
        [UnmanagedFunctionPointer(CallingConvention.StdCall)]
        private delegate int CreateEnvironmentInternal(
            [MarshalAs(UnmanagedType.U1)] bool checkRunningInstance,
            int runtimeType,
            [MarshalAs(UnmanagedType.LPWStr)] string userDataFolder,
            IntPtr environmentOptions,
            [MarshalAs(UnmanagedType.Interface)] ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler handler);

        [DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr LoadLibrary(string path);

        [DllImport("kernel32", CharSet = CharSet.Ansi, SetLastError = true)]
        private static extern IntPtr GetProcAddress(IntPtr module, string name);

        [DllImport("dwmapi")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

        // Path of EmbeddedBrowserWebView.dll in the newest installed runtime, or null.
        public static string FindRuntime()
        {
            var roots = new[]
            {
                RuntimeLocation(Registry.LocalMachine, @"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"),
                RuntimeLocation(Registry.CurrentUser, @"Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), @"Microsoft\EdgeWebView\Application"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Microsoft\EdgeWebView\Application"),
            };
            var arch = Environment.Is64BitProcess ? "x64" : "x86";
            foreach (var root in roots.Where(r => !string.IsNullOrEmpty(r) && Directory.Exists(r)))
            {
                var dll = Directory.GetDirectories(root)
                    .Select(dir => new { dir, version = ParseVersion(Path.GetFileName(dir)) })
                    .Where(entry => entry.version != null)
                    .OrderByDescending(entry => entry.version)
                    .Select(entry => Path.Combine(entry.dir, "EBWebView", arch, "EmbeddedBrowserWebView.dll"))
                    .FirstOrDefault(File.Exists);
                if (dll != null) return dll;
            }
            return null;
        }

        private static string RuntimeLocation(RegistryKey hive, string path)
        {
            using (var key = hive.OpenSubKey(path))
            {
                return key == null ? null : key.GetValue("location") as string;
            }
        }

        private static Version ParseVersion(string text)
        {
            Version version;
            return Version.TryParse(text, out version) ? version : null;
        }

        // Shows the window and returns when it closes. Returns "" on a normal
        // close, or a reason the web view could not start (the caller then
        // falls back to a browser).
        public static string Run(string url, string userDataFolder, string title)
        {
            var runtime = FindRuntime();
            if (runtime == null) return "The WebView2 runtime is not installed.";
            var module = LoadLibrary(runtime);
            if (module == IntPtr.Zero) return "Could not load the WebView2 runtime (" + Marshal.GetLastWin32Error() + ").";
            var export = GetProcAddress(module, "CreateWebViewEnvironmentWithOptionsInternal");
            if (export == IntPtr.Zero) return "This WebView2 runtime has no usable entry point.";
            var create = (CreateEnvironmentInternal)Marshal.GetDelegateForFunctionPointer(export, typeof(CreateEnvironmentInternal));

            // Paint the page background dark from the first frame (no white flash),
            // and let the backdrop video play without a click.
            Environment.SetEnvironmentVariable("WEBVIEW2_DEFAULT_BACKGROUND_COLOR", "FF06080B");
            Environment.SetEnvironmentVariable("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "--autoplay-policy=no-user-gesture-required");
            Directory.CreateDirectory(userDataFolder);

            Application.EnableVisualStyles();
            var screen = Screen.PrimaryScreen.WorkingArea;
            var form = new Form
            {
                Text = title,
                BackColor = Color.FromArgb(6, 8, 11),
                StartPosition = FormStartPosition.Manual,
                Width = Math.Min(1560, (int)(screen.Width * 0.9)),
                Height = Math.Min(1000, (int)(screen.Height * 0.9)),
                MinimumSize = new Size(1100, 700),
                Icon = MakeIcon(),
            };
            form.Left = screen.Left + (screen.Width - form.Width) / 2;
            form.Top = screen.Top + (screen.Height - form.Height) / 2;

            string failure = "";
            ICoreWebView2Controller controller = null;
            Action fit = () =>
            {
                if (controller == null) return;
                var area = form.ClientRectangle;
                controller.put_Bounds(new RECT { Left = 0, Top = 0, Right = area.Width, Bottom = area.Height });
            };
            Action<string> fail = reason =>
            {
                failure = reason;
                form.BeginInvoke((Action)form.Close);
            };

            form.HandleCreated += (sender, args) =>
            {
                var dark = 1;
                DwmSetWindowAttribute(form.Handle, 20, ref dark, 4);
            };
            form.Shown += (sender, args) =>
            {
                var environmentHandler = new EnvironmentCompleted((code, environment) =>
                {
                    if (code < 0 || environment == null)
                    {
                        fail("WebView2 could not start (0x" + code.ToString("X8") + ").");
                        return;
                    }
                    environment.CreateCoreWebView2Controller(form.Handle, new ControllerCompleted((controllerCode, created) =>
                    {
                        if (controllerCode < 0 || created == null)
                        {
                            fail("WebView2 could not create its view (0x" + controllerCode.ToString("X8") + ").");
                            return;
                        }
                        controller = created;
                        fit();
                        controller.put_IsVisible(1);
                        ICoreWebView2 webView;
                        controller.get_CoreWebView2(out webView);
                        webView.Navigate(url);
                    }));
                });
                // Runtime type 0 is the installed Evergreen runtime.
                var result = create(true, 0, userDataFolder, IntPtr.Zero, environmentHandler);
                if (result < 0) fail("WebView2 refused to start (0x" + result.ToString("X8") + ").");
            };
            form.Resize += (sender, args) => fit();
            form.Move += (sender, args) =>
            {
                if (controller != null) controller.NotifyParentWindowPositionChanged();
            };
            form.FormClosing += (sender, args) =>
            {
                if (controller != null)
                {
                    try { controller.Close(); } catch { }
                }
            };
            Application.Run(form);
            return failure;
        }

        // A small hexagon mark for the taskbar and title bar.
        private static Icon MakeIcon()
        {
            var bitmap = new Bitmap(64, 64);
            using (var graphics = Graphics.FromImage(bitmap))
            {
                graphics.SmoothingMode = SmoothingMode.AntiAlias;
                graphics.Clear(Color.Transparent);
                var points = Enumerable.Range(0, 6)
                    .Select(i => i * Math.PI / 3 - Math.PI / 2)
                    .Select(a => new PointF(32 + 28 * (float)Math.Cos(a), 32 + 28 * (float)Math.Sin(a)))
                    .ToArray();
                var inner = points.Select(p => new PointF(32 + (p.X - 32) * 0.45f, 32 + (p.Y - 32) * 0.45f)).ToArray();
                using (var fill = new SolidBrush(Color.FromArgb(6, 8, 11)))
                using (var pen = new Pen(Color.FromArgb(79, 163, 200), 5))
                using (var core = new SolidBrush(Color.FromArgb(79, 163, 200)))
                {
                    graphics.FillPolygon(fill, points);
                    graphics.DrawPolygon(pen, points);
                    graphics.FillPolygon(core, inner);
                }
            }
            return Icon.FromHandle(bitmap.GetHicon());
        }
    }

    [ComVisible(true)]
    public sealed class EnvironmentCompleted : ICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler
    {
        private readonly Action<int, ICoreWebView2Environment> callback;
        public EnvironmentCompleted(Action<int, ICoreWebView2Environment> callback) { this.callback = callback; }
        public void Invoke(int errorCode, ICoreWebView2Environment environment) { callback(errorCode, environment); }
    }

    [ComVisible(true)]
    public sealed class ControllerCompleted : ICoreWebView2CreateCoreWebView2ControllerCompletedHandler
    {
        private readonly Action<int, ICoreWebView2Controller> callback;
        public ControllerCompleted(Action<int, ICoreWebView2Controller> callback) { this.callback = callback; }
        public void Invoke(int errorCode, ICoreWebView2Controller controller) { callback(errorCode, controller); }
    }
}
