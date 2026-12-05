using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Automation;
using System.Windows.Forms;

// 通常はEdgeのみ、--desktopで現在のログオンセッションのアプリを扱う。外部待受は持たない。
class EdgeNative
{
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct Pt { public int X, Y; public Pt(int x, int y) { X = x; Y = y; } }
    [StructLayout(LayoutKind.Sequential)] struct Mouse { public int dx, dy; public uint data, flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Sequential)] struct Keyboard { public ushort vk, scan; public uint flags, time; public UIntPtr extra; }
    [StructLayout(LayoutKind.Explicit)] struct InputUnion { [FieldOffset(0)] public Mouse mouse; [FieldOffset(0)] public Keyboard keyboard; }
    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public InputUnion data; }
    delegate bool EnumWindow(IntPtr hwnd, IntPtr parameter);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindow callback, IntPtr parameter);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int count);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint thread, uint otherThread, bool attach);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(Pt point);
    [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] input, int size);
    [DllImport("user32.dll")] static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr context);

    static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 32 * 1024 * 1024 };
    static string snapshotId, snapshotTitle, snapshotFocus;
    static IntPtr snapshotWindow;
    static uint snapshotProcess;
    static long snapshotProcessStart;
    static Rectangle snapshotBounds;
    static DateTime snapshotTime;
    static bool desktopMode;
    static readonly int ownSession = Process.GetCurrentProcess().SessionId;
    // 再利用するのは要素の所在だけ。名前・位置・有効状態や画像は毎回読み直す。
    static AutomationElement treeRoot;
    static IntPtr treeWindow;
    static long treeProcessStart, treeVersion, savedTreeVersion;
    static int treeMaxNodes;
    static List<AutomationElement> treeElements;
    static bool treeTruncated;
    static DateTime treeExpires;
    static readonly StructureChangedEventHandler structureChanged = delegate { Interlocked.Increment(ref treeVersion); };
    static readonly AutomationPropertyChangedEventHandler geometryChanged = delegate { Interlocked.Increment(ref treeVersion); };

    static void PrepareTree(IntPtr hwnd, long processStart) {
        if (treeRoot == null || treeWindow != hwnd || treeProcessStart != processStart) {
            // この専用ワーカーが登録した監視だけを外す。途中で登録に失敗した場合も次回は再構築する。
            Automation.RemoveAllEventHandlers();
            treeRoot = null; treeElements = null;
            var root = AutomationElement.FromHandle(hwnd);
            Automation.AddStructureChangedEventHandler(root, TreeScope.Subtree, structureChanged);
            Automation.AddAutomationPropertyChangedEventHandler(root, TreeScope.Subtree, geometryChanged,
                AutomationElement.BoundingRectangleProperty, AutomationElement.IsOffscreenProperty);
            treeRoot = root;
            treeWindow = hwnd; treeProcessStart = processStart;
            Interlocked.Increment(ref treeVersion);
        }
    }

    // 1行を1要求として処理する。エラーを成功に見せず、次の要求には応答できるようにする。
    [MTAThread] static void Main(string[] args)
    {
        desktopMode = args.Length == 1 && args[0] == "--desktop";
        SetProcessDpiAwarenessContext(new IntPtr(-4));
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        string line;
        while ((line = Console.ReadLine()) != null) {
            try {
                var request = Json.Deserialize<Dictionary<string, object>>(line);
                Console.WriteLine(Json.Serialize(new { ok = true, result = Execute(request) }));
            } catch (Exception error) {
                Console.WriteLine(Json.Serialize(new { ok = false, error = error.Message }));
            }
        }
    }
    static object Execute(Dictionary<string, object> request)
    {
        string action = (string)request["action"];
        if (action == "list") return List();
        if (action == "inspect") return Inspect(request);
        return Act(request);
    }
    static uint Pid(IntPtr hwnd) { uint pid; GetWindowThreadProcessId(hwnd, out pid); return pid; }
    static bool IsEdge(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero) return false;
        try {
            var process = Process.GetProcessById((int)Pid(hwnd));
            return process.SessionId == ownSession && (desktopMode || process.ProcessName.Equals("msedge", StringComparison.OrdinalIgnoreCase));
        }
        catch (ArgumentException) { return false; }
    }
    static string Title(IntPtr hwnd) { var text = new StringBuilder(4096); GetWindowText(hwnd, text, text.Capacity); return text.ToString(); }
    static Rectangle Bounds(IntPtr hwnd)
    {
        Rect rect;
        if (!GetWindowRect(hwnd, out rect)) throw new Exception("WINDOW_GONE: Window is no longer available.");
        return Rectangle.Intersect(Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom), SystemInformation.VirtualScreen);
    }
    static object List()
    {
        var windows = new List<object>();
        EnumWindows(delegate(IntPtr hwnd, IntPtr unused) {
            if (IsWindowVisible(hwnd) && IsEdge(hwnd) && Title(hwnd).Length > 0)
                windows.Add(new { windowId = hwnd.ToInt64().ToString(), title = Title(hwnd), processName = Process.GetProcessById((int)Pid(hwnd)).ProcessName, minimized = IsIconic(hwnd), foreground = GetForegroundWindow() == hwnd });
            return true;
        }, IntPtr.Zero);
        return new { windows = windows };
    }
    static string FocusIdentity()
    {
        var element = AutomationElement.FocusedElement;
        return element == null ? "" : string.Join(".", element.GetRuntimeId());
    }
    static void RequireForeground(IntPtr hwnd, uint pid)
    {
        if (!IsEdge(hwnd) || Pid(hwnd) != pid || Pid(GetForegroundWindow()) != pid)
            throw new Exception("FOCUS_CHANGED: The target app must remain in the foreground. Inspect again before acting.");
    }

    // 画面と要素を同じ観測IDに結び付ける。値・パスワードは列挙しない。
    static object Inspect(Dictionary<string, object> request)
    {
        snapshotId = null;
        IntPtr hwnd = new IntPtr(long.Parse((string)request["windowId"]));
        if (!IsEdge(hwnd) || !IsWindowVisible(hwnd)) throw new Exception("INVALID_WINDOW: Choose a current window from the corresponding window-list tool.");
        uint pid = Pid(hwnd);
        // 既に前面のウィンドウでは再前面化と固定待機を省く。
        if (request.ContainsKey("activate") && (bool)request["activate"] && (IsIconic(hwnd) || GetForegroundWindow() != hwnd)) {
            // 同じデスクトップの入力キューを一時接続し、バックグラウンドのワーカーから前面化する。
            // セキュアデスクトップや接続不可の場合は失敗させ、別手段で入力しない。
            uint unused;
            uint thread = GetCurrentThreadId(), foregroundThread = GetWindowThreadProcessId(GetForegroundWindow(), out unused);
            // 常駐ワーカーから別アプリへ移る際は、対象側の入力キューも接続する。
            uint targetThread = GetWindowThreadProcessId(hwnd, out unused);
            bool targetAttached = targetThread != 0 && targetThread != thread && targetThread != foregroundThread && AttachThreadInput(thread, targetThread, true);
            bool attached = foregroundThread != 0 && foregroundThread != thread && AttachThreadInput(thread, foregroundThread, true);
            try {
                if (IsIconic(hwnd)) ShowWindow(hwnd, 9);
                SetForegroundWindow(hwnd);
            } finally {
                // 前面化の成否にかかわらず、接続した順序と逆に解除する。
                if (attached) AttachThreadInput(thread, foregroundThread, false);
                if (targetAttached) AttachThreadInput(thread, targetThread, false);
            }
            Thread.Sleep(200);
        }
        RequireForeground(hwnd, pid);
        if (IsIconic(hwnd)) throw new Exception("MINIMIZED: Restore Edge before inspection.");
        Rectangle bounds = Bounds(hwnd);
        if (bounds.Width < 1 || bounds.Height < 1) throw new Exception("OFFSCREEN: Edge is outside the visible desktop.");
        var nodes = new List<object>();
        var clock = Stopwatch.StartNew();
        int maxNodes = Convert.ToInt32(request["maxNodes"]);
        long processStart = Process.GetProcessById((int)pid).StartTime.Ticks;
        if (maxNodes > 0) PrepareTree(hwnd, processStart);
        long observedVersion = Interlocked.Read(ref treeVersion);
        bool forceTree = request.ContainsKey("refreshTree") && (bool)request["refreshTree"];
        bool reuseTree = maxNodes > 0 && !forceTree && treeElements != null && treeMaxNodes == maxNodes
            && savedTreeVersion == observedVersion && DateTime.UtcNow < treeExpires;
        var pending = new Queue<AutomationElement>();
        if (reuseTree) foreach (var element in treeElements) pending.Enqueue(element);
        else if (maxNodes > 0) pending.Enqueue(treeRoot);
        var visited = new List<AutomationElement>();
        bool vanished = false;
        // 広大なWeb本文を無制限に走査せず、続きはページ専用ツールで読む。
        while (pending.Count > 0 && nodes.Count < maxNodes && clock.ElapsedMilliseconds < 4000) {
            var element = pending.Dequeue();
            visited.Add(element);
            try {
                var current = element.Current;
                var box = current.BoundingRectangle;
                if (!current.IsOffscreen && !box.IsEmpty && box.IntersectsWith(new System.Windows.Rect(bounds.Left, bounds.Top, bounds.Width, bounds.Height))) {
                    nodes.Add(new { role = current.ControlType.ProgrammaticName, name = current.IsPassword ? "[password field]" : current.Name,
                        enabled = current.IsEnabled, focused = current.HasKeyboardFocus, password = current.IsPassword,
                        x = Math.Round(box.X - bounds.X, 1), y = Math.Round(box.Y - bounds.Y, 1), width = Math.Round(box.Width, 1), height = Math.Round(box.Height, 1) });
                }
                if (!reuseTree) for (var child = TreeWalker.ControlViewWalker.GetFirstChild(element); child != null; child = TreeWalker.ControlViewWalker.GetNextSibling(child)) {
                    pending.Enqueue(child);
                    if (pending.Count > maxNodes * 4) break;
                }
            } catch (ElementNotAvailableException) { vanished = true; }
        }
        // 再利用中に構造・位置が変わったら、入力を再送せず観測だけを一度取り直す。
        if (reuseTree && (vanished || observedVersion != Interlocked.Read(ref treeVersion))) {
            var fresh = new Dictionary<string, object>(request); fresh["refreshTree"] = true;
            return Inspect(fresh);
        }
        bool truncated = maxNodes == 0 || pending.Count > 0 || (reuseTree && treeTruncated);
        if (maxNodes > 0 && !reuseTree) {
            treeElements = vanished ? null : visited;
            treeMaxNodes = maxNodes; savedTreeVersion = observedVersion; treeTruncated = truncated;
            // イベント通知が不完全なアプリでも永続キャッシュにしない。明示的な再探索も可能。
            treeExpires = DateTime.UtcNow.AddSeconds(10);
        }
        string focus = FocusIdentity();
        RequireForeground(hwnd, pid);
        string picture;
        using (var bitmap = new Bitmap(bounds.Width, bounds.Height))
        using (var graphics = Graphics.FromImage(bitmap))
        using (var stream = new MemoryStream()) {
            graphics.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
            bitmap.Save(stream, ImageFormat.Png);
            picture = Convert.ToBase64String(stream.ToArray());
        }
        RequireForeground(hwnd, pid);
        snapshotWindow = hwnd; snapshotProcess = pid;
        snapshotProcessStart = Process.GetProcessById((int)pid).StartTime.Ticks;
        snapshotBounds = bounds; snapshotTime = DateTime.UtcNow;
        snapshotTitle = Title(hwnd); snapshotFocus = focus;
        snapshotId = Guid.NewGuid().ToString("N");
        return new { snapshotId, windowId = hwnd.ToInt64().ToString(), title = snapshotTitle, width = bounds.Width, height = bounds.Height,
            coordinateUnit = "physical pixels relative to this screenshot", nodes, truncated,
            image = picture, mimeType = "image/png" };
    }

    // 観測は一度だけ使用する。別アプリ、ウィンドウ移動、フォーカス変更、期限切れでは入力しない。
    static object Act(Dictionary<string, object> request)
    {
        // スクロール・キー操作・ドラッグは表示範囲の変化を伴いやすいため、次の探索を省略しない。
        string requestedAction = (string)request["action"];
        if (requestedAction == "scroll" || requestedAction == "key" || requestedAction == "drag") Interlocked.Increment(ref treeVersion);
        if (snapshotId == null || (string)request["snapshotId"] != snapshotId || (DateTime.UtcNow - snapshotTime).TotalSeconds > 120)
            throw new Exception("STALE_SNAPSHOT: Inspect the Edge window again before acting.");
        snapshotId = null;
        RequireForeground(snapshotWindow, snapshotProcess);
        if (Process.GetProcessById((int)snapshotProcess).StartTime.Ticks != snapshotProcessStart || Bounds(snapshotWindow) != snapshotBounds || Title(snapshotWindow) != snapshotTitle || FocusIdentity() != snapshotFocus)
            throw new Exception("STATE_CHANGED: Window or focus changed. Inspect again.");
        foreach (int key in new[] { 1, 2, 4, 16, 17, 18, 91, 92 })
            if ((GetAsyncKeyState(key) & 0x8000) != 0) throw new Exception("USER_INPUT_ACTIVE: Release held mouse buttons and modifier keys before operating.");
        string action = (string)request["action"];
        if (action == "key") Key(request);
        else if (action == "type") Type((string)request["text"]);
        else {
            int x = Convert.ToInt32(request["x"]), y = Convert.ToInt32(request["y"]);
            Point point = CheckedPoint(x, y);
            if (action == "click") {
                string button = (string)request["button"];
                uint down = button == "right" ? 8u : button == "middle" ? 32u : 2u;
                uint up = down * 2;
                int count = Convert.ToInt32(request["clickCount"]);
                // 移動と押下・解放を一回で渡す。移動直後に実マウスが動く隙間を作らない。
                Send(ClickEvents(point, down, up, count));
            } else if (action == "scroll") {
                var events = new List<Input> { MoveEvent(point) };
                int dx = Convert.ToInt32(request["deltaX"]), dy = Convert.ToInt32(request["deltaY"]);
                if (dy != 0) events.Add(MouseEvent(0x800, unchecked((uint)-dy)));
                if (dx != 0) events.Add(MouseEvent(0x1000, unchecked((uint)dx)));
                if (events.Count > 1) Send(events.ToArray());
            } else if (action == "drag") {
                Point end = CheckedPoint(Convert.ToInt32(request["toX"]), Convert.ToInt32(request["toY"]));
                Send(new[] { MoveEvent(point), MouseEvent(2) });
                try {
                    for (int i = 1; i <= 12; i++) {
                        RequireForeground(snapshotWindow, snapshotProcess);
                        Point next = CheckedPoint(x + (end.X - point.X) * i / 12, y + (end.Y - point.Y) * i / 12);
                        SetCursorPos(next.X, next.Y); Thread.Sleep(15);
                    }
                } finally { Send(new[] { MouseEvent(4) }, false); }
            } else if (action == "hover") Send(new[] { MoveEvent(point) });
            else throw new Exception("UNKNOWN_ACTION");
        }
        return new { performed = action, verifyWith = desktopMode ? "inspect_pc_window" : "inspect_edge_window", snapshotConsumed = true };
    }
    static Point CheckedPoint(int x, int y)
    {
        if (x < 0 || y < 0 || x >= snapshotBounds.Width || y >= snapshotBounds.Height) throw new Exception("OUTSIDE_WINDOW: Coordinates must be inside the inspected screenshot.");
        Point point = new Point(snapshotBounds.X + x, snapshotBounds.Y + y);
        if (Pid(WindowFromPoint(new Pt(point.X, point.Y))) != snapshotProcess) throw new Exception("WINDOW_COVERED: The target point belongs to another app.");
        return point;
    }
    static Input MouseEvent(uint flags, uint data = 0) { return new Input { type = 0, data = new InputUnion { mouse = new Mouse { flags = flags, data = data } } }; }
    // 全モニターの物理座標をピクセル中央へ正規化する。左・上に置いた画面の負座標にも対応。
    static int AbsoluteCoordinate(int position, int origin, int size) {
        if (size <= 0 || position < origin || (long)position >= (long)origin + size)
            throw new Exception("OUTSIDE_DESKTOP: Target is outside the current virtual desktop.");
        return (int)Math.Min(65535L, (((long)position - origin) * 65536L + 32768L) / size);
    }
    static Input MoveEvent(Point point) {
        Rectangle screen = SystemInformation.VirtualScreen;
        return new Input { type = 0, data = new InputUnion { mouse = new Mouse {
            dx = AbsoluteCoordinate(point.X, screen.X, screen.Width),
            dy = AbsoluteCoordinate(point.Y, screen.Y, screen.Height), flags = 0xE001
        } } };
    }
    static Input[] ClickEvents(Point point, uint down, uint up, int count) {
        var events = new List<Input> { MoveEvent(point) };
        for (int i = 0; i < count; i++) {
            Input pressed = MoveEvent(point), released = MoveEvent(point);
            pressed.data.mouse.flags |= down; released.data.mouse.flags |= up;
            events.Add(pressed); events.Add(released);
        }
        return events.ToArray();
    }
    static Input KeyEvent(ushort vk, bool up) { return new Input { type = 1, data = new InputUnion { keyboard = new Keyboard { vk = vk, flags = up ? 2u : 0u } } }; }
    static void Send(Input[] events, bool checkFocus = true)
    {
        if (checkFocus) RequireForeground(snapshotWindow, snapshotProcess);
        if (SendInput((uint)events.Length, events, Marshal.SizeOf(typeof(Input))) != events.Length) throw new Exception("INPUT_FAILED: Windows did not accept all input events. Inspect state; do not retry automatically.");
    }
    static void Type(string text)
    {
        var focus = AutomationElement.FocusedElement;
        if (focus == null || focus.Current.ProcessId != snapshotProcess || focus.Current.IsPassword)
            throw new Exception("INVALID_TEXT_TARGET: Focus a non-password editable field first.");
        if (!focus.Current.IsKeyboardFocusable || (focus.Current.ControlType != ControlType.Edit && focus.Current.ControlType != ControlType.Document && focus.Current.ControlType != ControlType.ComboBox))
            throw new Exception("INVALID_TEXT_TARGET: Focus an editable field before typing.");
        var events = new List<Input>();
        foreach (char character in text) {
            events.Add(new Input { type = 1, data = new InputUnion { keyboard = new Keyboard { scan = character, flags = 4 } } });
            events.Add(new Input { type = 1, data = new InputUnion { keyboard = new Keyboard { scan = character, flags = 6 } } });
        }
        if (events.Count > 0) Send(events.ToArray());
    }
    static void Key(Dictionary<string, object> request)
    {
        var keys = new Dictionary<string, ushort> { {"Enter",13},{"Tab",9},{"Escape",27},{"Backspace",8},{"Delete",46},{"ArrowLeft",37},{"ArrowUp",38},{"ArrowRight",39},{"ArrowDown",40},{"Home",36},{"End",35},{"PageUp",33},{"PageDown",34},{"Space",32},{"F1",112},{"F2",113},{"F3",114},{"F4",115},{"F5",116},{"F6",117},{"F7",118},{"F8",119},{"F9",120},{"F10",121},{"F11",122},{"F12",123} };
        string name = (string)request["key"];
        ushort code;
        if (!keys.TryGetValue(name, out code)) {
            if (name.Length != 1 || !char.IsLetterOrDigit(name[0]) || name[0] > 127) throw new Exception("UNSUPPORTED_KEY");
            code = (ushort)char.ToUpperInvariant(name[0]);
        }
        var modifierCodes = new Dictionary<string, ushort> { {"Control",17},{"Shift",16},{"Alt",18} };
        if (desktopMode) modifierCodes.Add("Win",91);
        var held = new List<ushort>(); var events = new List<Input>();
        if (request.ContainsKey("modifiers")) foreach (object modifier in (System.Collections.IEnumerable)request["modifiers"]) {
            ushort modifierCode = modifierCodes[(string)modifier]; held.Add(modifierCode); events.Add(KeyEvent(modifierCode, false));
        }
        events.Add(KeyEvent(code, false)); events.Add(KeyEvent(code, true));
        held.Reverse(); foreach (ushort modifier in held) events.Add(KeyEvent(modifier, true));
        Send(events.ToArray());
    }
}
