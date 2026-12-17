// The Windows accessibility layer, as C# that PowerShell compiles once (and
// caches as a DLL in the temp folder): UI Automation for controls whose UIA
// provider is real (WPF, WinUI, Chromium, …), and MSAA (IAccessible, oleacc)
// for classic Win32 controls when UIA can only see them as bare panes.
//
// Why both: the managed UIA client gives Win32 controls their real types and
// patterns through its "client-side providers". On Windows Server 2025 /
// Windows 11 24H2 (build 26100) loading them fails inside the framework
// (ProxyManager.LoadDefaultProxies throws NullReferenceException), and
// Notepad's edit box, its menus and a WinForms button all read as Pane with
// no patterns. MSAA is what those controls speak natively: role, name, value,
// state (including "protected", i.e. a password field), the default action,
// and the menu bar (OBJID_MENU).
//
// MorseWin.Tree(pid, maxDepth, maxKids) → the tree as JSON in parseWinUia's
// shape. MorseWin.Act(pid, path, kind, value, expectRole, expectName) → "ok"
// or why not. Paths are positions in the same Kids() lists, so a path read
// from the tree reaches the same control. Password fields: no value is ever
// read, and setValue refuses them.
//
// C# 5 only (Windows PowerShell 5.1's Add-Type compiler).

export const WIN_UIA_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Automation;
using Accessibility;

public abstract class MorseNode {
  public abstract string Role { get; }
  public abstract string Name { get; }
  public virtual string AutomationId { get { return null; } }
  public abstract string Value { get; }
  public abstract double[] Rect { get; }
  public abstract string[] Patterns { get; }
  public abstract List<string> States { get; }
  public abstract bool Secret { get; }
  public abstract List<MorseNode> Kids(int max);
  public abstract string Press();
  public abstract string SetValue(string v);
  public abstract string Focus();
}

public static class MorseWin {
  [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint id, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out object acc);
  [DllImport("oleacc.dll")] static extern int AccessibleChildren(IAccessible parent, int start, int count, [Out] object[] kids, out int got);
  [DllImport("oleacc.dll")] static extern int WindowFromAccessibleObject(IAccessible acc, out IntPtr hwnd);
  [DllImport("user32.dll")] static extern IntPtr GetMenu(IntPtr hwnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr hwnd, int index);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr w, string l);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("oleacc.dll")] static extern int AccessibleObjectFromPoint(POINT pt, [MarshalAs(UnmanagedType.Interface)] out IAccessible acc, out object child);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x, y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int l, t, r, b; }
  [StructLayout(LayoutKind.Sequential)] public struct GUITHREADINFO {
    public int cbSize, flags; public IntPtr active, focus, capture, menuOwner, moveSize, caret; public RECT caretRect;
  }
  static Guid IID_IAccessible = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71");
  const uint OBJID_CLIENT = 0xFFFFFFFC, OBJID_MENU = 0xFFFFFFFD;
  const int ES_PASSWORD = 0x20, GWL_STYLE = -16;

  public static string ClassOf(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  public static bool PasswordEdit(IntPtr h) { return h != IntPtr.Zero && ClassOf(h).IndexOf("edit", StringComparison.OrdinalIgnoreCase) >= 0 && (GetWindowLong(h, GWL_STYLE) & ES_PASSWORD) != 0; }
  public static void SetText(IntPtr h, string v) { SendMessage(h, 0x000C, IntPtr.Zero, v); }

  public static IAccessible Msaa(IntPtr h, uint id) {
    object o; Guid g = IID_IAccessible;
    return AccessibleObjectFromWindow(h, id, ref g, out o) == 0 ? o as IAccessible : null;
  }
  public static object[] MsaaKids(IAccessible a, int max) {
    int n = 0; try { n = a.accChildCount; } catch { }
    if (n <= 0) return new object[0];
    n = Math.Min(n, max);
    var arr = new object[n]; int got = 0;
    try { AccessibleChildren(a, 0, n, arr, out got); } catch { got = 0; }
    var o = new object[got]; Array.Copy(arr, o, got); return o;
  }
  // The MSAA object at a point on screen, when it has this name: the way to
  // press a Win32 control whose UIA pattern refuses (a menu bar item whose
  // ExpandCollapse throws "Operation cannot be performed").
  public static string PressAt(double x, double y, string name) {
    IAccessible a; object child; var pt = new POINT(); pt.x = (int)x; pt.y = (int)y;
    if (AccessibleObjectFromPoint(pt, out a, out child) != 0 || a == null) return null;
    try {
      if ((a.get_accName(child) ?? "") != (name ?? "")) return null;
      if (string.IsNullOrEmpty(a.get_accDefaultAction(child))) return null;
      a.accDoDefaultAction(child); return "ok";
    } catch { return null; }
  }

  public static IntPtr HwndOf(IAccessible a) { IntPtr h = IntPtr.Zero; try { WindowFromAccessibleObject(a, out h); } catch { } return h; }

  // A UIA element, or the MSAA object for its window when UIA sees only a bare Win32 pane.
  public static MorseNode Wrap(AutomationElement e) {
    try {
      var c = e.Current;
      if (c.FrameworkId == "Win32" && c.ControlType == ControlType.Pane && c.NativeWindowHandle != 0 && e.GetSupportedPatterns().Length == 0) {
        var a = Msaa(new IntPtr(c.NativeWindowHandle), OBJID_CLIENT);
        if (a != null) return new MsaaNode(a, 0, new IntPtr(c.NativeWindowHandle));
      }
    } catch { }
    return new UiaNode(e);
  }

  public static MorseNode Root(int pid, out IntPtr hwnd) {
    var p = System.Diagnostics.Process.GetProcessById(pid);
    hwnd = p.MainWindowHandle;
    if (hwnd == IntPtr.Zero) return null;
    return new UiaNode(AutomationElement.FromHandle(hwnd), hwnd);
  }

  public static string Tree(int pid, int maxDepth, int maxKids) {
    IntPtr h; var root = Root(pid, out h);
    if (root == null) return "";
    var sb = new StringBuilder();
    Write(sb, root, 0, maxDepth, maxKids);
    return sb.ToString();
  }

  static void Write(StringBuilder sb, MorseNode n, int d, int maxDepth, int maxKids) {
    sb.Append("{\"ControlType\":").Append(J("ControlType." + n.Role));
    sb.Append(",\"Name\":").Append(J(n.Name));
    if (!string.IsNullOrEmpty(n.AutomationId)) sb.Append(",\"AutomationId\":").Append(J(n.AutomationId));
    bool secret = n.Secret;
    sb.Append(",\"Value\":").Append(secret ? "null" : J(n.Value));
    sb.Append(",\"IsPassword\":").Append(secret ? "true" : "false");
    var r = n.Rect;
    sb.Append(",\"BoundingRectangle\":").Append(r == null ? "null" : "[" + N(r[0]) + "," + N(r[1]) + "," + N(r[2]) + "," + N(r[3]) + "]");
    sb.Append(",\"Patterns\":[").Append(string.Join(",", Array.ConvertAll(n.Patterns, J))).Append("]");
    sb.Append(",\"States\":[").Append(string.Join(",", n.States.ConvertAll(J).ToArray())).Append("]");
    sb.Append(",\"Children\":[");
    if (d < maxDepth) {
      var kids = n.Kids(maxKids);
      for (int i = 0; i < kids.Count; i++) { if (i > 0) sb.Append(","); Write(sb, kids[i], d + 1, maxDepth, maxKids); }
    }
    sb.Append("]}");
  }

  // Numbers in JSON's own format, whatever the machine's culture (a comma decimal would break it).
  static string N(double v) { return double.IsInfinity(v) || double.IsNaN(v) ? "0" : v.ToString("R", System.Globalization.CultureInfo.InvariantCulture); }

  public static string J(string s) {
    if (s == null) return "null";
    var b = new StringBuilder("\"");
    foreach (char ch in s) {
      if (ch == '"') b.Append("\\\""); else if (ch == '\\') b.Append("\\\\");
      else if (ch < 0x20) b.Append("\\u").Append(((int)ch).ToString("x4"));
      else b.Append(ch);
    }
    return b.Append("\"").ToString();
  }

  public static MorseNode At(int pid, int[] path, int maxKids, out IntPtr hwnd) {
    var n = Root(pid, out hwnd);
    if (n == null) return null;
    foreach (int i in path) {
      var k = n.Kids(maxKids);
      if (i < 0 || i >= k.Count) return null;
      n = k[i];
    }
    return n;
  }

  // Is the control that has the keyboard focus a password field?
  public static bool FocusSecret(IntPtr hwnd) {
    uint pid; uint tid = GetWindowThreadProcessId(hwnd, out pid);
    var gi = new GUITHREADINFO(); gi.cbSize = Marshal.SizeOf(gi);
    if (!GetGUIThreadInfo(tid, ref gi) || gi.focus == IntPtr.Zero) return false;
    if (PasswordEdit(gi.focus)) return true;
    var a = Msaa(gi.focus, OBJID_CLIENT);
    try { return a != null && (((int)a.get_accState(0)) & 0x20000000) != 0; } catch { return false; }
  }

  public static string Act(int pid, int[] path, string kind, string value, string expectRole, string expectName, int maxKids) {
    try { return ActOn(pid, path, kind, value, expectRole, expectName, maxKids); }
    catch (Exception ex) { var e = ex.InnerException ?? ex; return "the app refused the " + kind + " action: " + e.GetType().Name + ": " + e.Message; }
  }

  static string ActOn(int pid, int[] path, string kind, string value, string expectRole, string expectName, int maxKids) {
    IntPtr hwnd;
    var n = At(pid, path, maxKids, out hwnd);
    if (n == null) return "no such element; read the tree again";
    if (expectName != null && n.Name != expectName) return "the control at that path changed (" + n.Name + "); read the tree again";
    if (expectRole != null && n.Role != expectRole) return "the control at that path changed; read the tree again";
    if (kind == "press") return n.Press();
    if (kind == "setValue") return n.Secret ? "refused: Morse does not fill password fields" : n.SetValue(value);
    if (kind == "focus") return n.Focus();
    if (kind == "type" || kind == "key") return n.Secret ? "refused: Morse does not type into password fields" : n.Focus();
    return "unknown action";
  }
}

public class UiaNode : MorseNode {
  readonly AutomationElement e; readonly IntPtr win;
  public UiaNode(AutomationElement e) { this.e = e; }
  public UiaNode(AutomationElement e, IntPtr win) { this.e = e; this.win = win; }
  object Pat(AutomationPattern p) { object o; return e.TryGetCurrentPattern(p, out o) ? o : null; }
  public override string Role { get { return e.Current.ControlType.ProgrammaticName.Replace("ControlType.", ""); } }
  public override string Name { get { return e.Current.Name; } }
  public override string AutomationId { get { try { return e.Current.AutomationId; } catch { return null; } } }
  public override bool Secret { get { return e.Current.IsPassword; } }
  public override string Value { get {
    if (e.Current.IsPassword) return null;
    var v = Pat(ValuePattern.Pattern) as ValuePattern; if (v != null) return v.Current.Value;
    // A document (Notepad's text area on Windows 11 / Server 2025) offers its text, not a value.
    var t = Pat(TextPattern.Pattern) as TextPattern; if (t != null) { try { return t.DocumentRange.GetText(4000); } catch { } }
    return null; } }
  IntPtr EditHwnd { get { var h = new IntPtr(e.Current.NativeWindowHandle); return h != IntPtr.Zero && MorseWin.ClassOf(h).IndexOf("edit", StringComparison.OrdinalIgnoreCase) >= 0 ? h : IntPtr.Zero; } }
  public override double[] Rect { get { var r = e.Current.BoundingRectangle; return r.IsEmpty ? null : new double[] { r.X, r.Y, r.Width, r.Height }; } }
  public override string[] Patterns { get {
    var p = new List<string>(Array.ConvertAll(e.GetSupportedPatterns(), x => x.ProgrammaticName.Replace("PatternIdentifiers.Pattern", "")));
    // A classic edit box can take a value even when UIA shows it as a text document.
    if (!p.Contains("Value") && EditHwnd != IntPtr.Zero && !e.Current.IsPassword) p.Add("Value");
    return p.ToArray(); } }
  public override List<string> States { get {
    var c = e.Current; var s = new List<string>();
    if (c.HasKeyboardFocus) s.Add("focused"); if (c.IsKeyboardFocusable) s.Add("focusable");
    if (!c.IsOffscreen) s.Add("showing"); if (!c.IsEnabled) s.Add("disabled");
    var x = Pat(ExpandCollapsePattern.Pattern) as ExpandCollapsePattern;
    if (x != null && x.Current.ExpandCollapseState != ExpandCollapseState.Collapsed && x.Current.ExpandCollapseState != ExpandCollapseState.LeafNode) s.Add("expanded");
    var t = Pat(TogglePattern.Pattern) as TogglePattern; if (t != null && t.Current.ToggleState == ToggleState.On) s.Add("checked");
    var si = Pat(SelectionItemPattern.Pattern) as SelectionItemPattern; if (si != null && si.Current.IsSelected) s.Add("selected");
    return s; } }
  public override List<MorseNode> Kids(int max) {
    var o = new List<MorseNode>();
    var w = TreeWalker.ControlViewWalker;
    var c = w.GetFirstChild(e);
    while (c != null && o.Count < max) { o.Add(MorseWin.Wrap(c)); c = w.GetNextSibling(c); }
    // The window's own menu bar, which UIA doesn't show without the proxies.
    if (win != IntPtr.Zero && o.Count < max && !o.Exists(k => k.Role == "MenuBar")) {
      var m = MorseWin.Msaa(win, 0xFFFFFFFD);
      if (m != null && MorseWin.MsaaKids(m, 1).Length > 0) o.Add(new MsaaNode(m, 0, win));
    }
    return o;
  }
  public override string Press() {
    try { return PressUia(); }
    catch (Exception) {
      var r = Rect;
      var alt = r == null ? null : MorseWin.PressAt(r[0] + r[2] / 2, r[1] + r[3] / 2, Name);
      if (alt != null) return alt;
      throw;
    }
  }
  string PressUia() {
    var inv = Pat(InvokePattern.Pattern) as InvokePattern; if (inv != null) { inv.Invoke(); return "ok"; }
    var x = Pat(ExpandCollapsePattern.Pattern) as ExpandCollapsePattern;
    if (x != null) { if (x.Current.ExpandCollapseState == ExpandCollapseState.Expanded) x.Collapse(); else x.Expand(); return "ok"; }
    var t = Pat(TogglePattern.Pattern) as TogglePattern; if (t != null) { t.Toggle(); return "ok"; }
    var si = Pat(SelectionItemPattern.Pattern) as SelectionItemPattern; if (si != null) { si.Select(); return "ok"; }
    return "not pressable: the control offers no invoke, expand, toggle or select";
  }
  public override string SetValue(string v) {
    if (e.Current.IsPassword) return "refused: Morse does not fill password fields";
    var h = EditHwnd;
    var p = Pat(ValuePattern.Pattern) as ValuePattern;
    if (p == null && h == IntPtr.Zero) return "this control has no value to set";
    if (p != null) {
      try { p.SetValue(v); return "ok"; }
      catch (Exception) { if (h == IntPtr.Zero) throw; }
    }
    // A classic edit box UIA shows as a document, or whose UIA value is read-only: set its text the Win32 way.
    if (MorseWin.PasswordEdit(h)) return "refused: Morse does not fill password fields";
    MorseWin.SetText(h, v); return "ok";
  }
  public override string Focus() { e.SetFocus(); return "ok"; }
}

public class MsaaNode : MorseNode {
  readonly IAccessible a; readonly int id; readonly IntPtr hwnd;
  public MsaaNode(IAccessible a, int id, IntPtr hwnd) { this.a = a; this.id = id; this.hwnd = hwnd; }
  int StateBits { get { try { return (int)a.get_accState(id); } catch { return 0; } } }
  int RoleId { get { try { object r = a.get_accRole(id); return r is int ? (int)r : 0; } catch { return 0; } } }
  static readonly Dictionary<int, string> Roles = new Dictionary<int, string> {
    {1,"TitleBar"},{2,"MenuBar"},{3,"ScrollBar"},{4,"Thumb"},{9,"Window"},{10,"Pane"},{11,"Menu"},{12,"MenuItem"},{13,"ToolTip"},
    {16,"Pane"},{18,"Window"},{20,"Group"},{21,"Separator"},{22,"ToolBar"},{23,"StatusBar"},{24,"Table"},{25,"Header"},{28,"DataItem"},
    {29,"Hyperlink"},{33,"List"},{34,"ListItem"},{35,"Tree"},{36,"TreeItem"},{37,"TabItem"},{41,"Text"},{42,"Edit"},{43,"Button"},
    {44,"CheckBox"},{45,"RadioButton"},{46,"ComboBox"},{48,"ProgressBar"},{51,"Slider"},{52,"Spinner"},{56,"Button"},{57,"Button"},
    {60,"Tab"},{62,"SplitButton"} };
  public override string Role { get { string s; return Roles.TryGetValue(RoleId, out s) ? s : "Custom"; } }
  public override string Name { get { try { return a.get_accName(id) ?? ""; } catch { return ""; } } }
  public override bool Secret { get { return (StateBits & 0x20000000) != 0 || (id == 0 && MorseWin.PasswordEdit(hwnd)); } }
  public override string Value { get { if (Secret) return null; try { return a.get_accValue(id); } catch { return null; } } }
  public override double[] Rect { get {
    try { int l, t, w, h; a.accLocation(out l, out t, out w, out h, id); return w > 0 && h > 0 ? new double[] { l, t, w, h } : null; } catch { return null; } } }
  string DefaultAction { get { try { return a.get_accDefaultAction(id); } catch { return null; } } }
  bool Editable { get { return RoleId == 42 && (StateBits & 0x40) == 0; } }
  public override string[] Patterns { get {
    var p = new List<string>();
    if (!string.IsNullOrEmpty(DefaultAction)) p.Add("Invoke");
    if (Editable) p.Add("Value");
    return p.ToArray(); } }
  public override List<string> States { get {
    int s = StateBits; var o = new List<string>();
    if ((s & 0x4) != 0) o.Add("focused"); if ((s & 0x100000) != 0) o.Add("focusable");
    if ((s & 0x8000) == 0 && (s & 0x10000) == 0) o.Add("showing"); if ((s & 0x1) != 0) o.Add("disabled");
    if ((s & 0x10) != 0) o.Add("checked"); if ((s & 0x200) != 0) o.Add("expanded"); if ((s & 0x2) != 0) o.Add("selected");
    return o; } }
  public override List<MorseNode> Kids(int max) {
    var o = new List<MorseNode>();
    if (id != 0) return o;
    foreach (var k in MorseWin.MsaaKids(a, max)) {
      if (k is int) o.Add(new MsaaNode(a, (int)k, hwnd));
      else { var ka = k as IAccessible; if (ka != null) o.Add(new MsaaNode(ka, 0, MorseWin.HwndOf(ka))); }
    }
    return o;
  }
  public override string Press() {
    if (string.IsNullOrEmpty(DefaultAction)) return "not pressable: the control has no default action";
    a.accDoDefaultAction(id); return "ok";
  }
  public override string SetValue(string v) {
    if (!Editable) return "this control has no value to set";
    try { a.set_accValue(id, v); if (a.get_accValue(id) == v) return "ok"; } catch { }
    if (id == 0 && hwnd != IntPtr.Zero) { MorseWin.SetText(hwnd, v); return "ok"; }
    return "the app wouldn't take the value";
  }
  public override string Focus() { try { a.accSelect(1, id); return "ok"; } catch (Exception ex) { return "the app wouldn't give that control focus: " + ex.Message; } }
}
`;
