// Keep the PrismWinInet interop in sync with src/main/services/winInet.ts.
using Microsoft.Win32;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.NetworkInformation;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class PrismWinInet {
  const int INTERNET_OPTION_PER_CONNECTION_OPTION = 75;
  const int INTERNET_PER_CONN_FLAGS = 1, INTERNET_PER_CONN_PROXY_SERVER = 2,
    INTERNET_PER_CONN_PROXY_BYPASS = 3, INTERNET_PER_CONN_AUTOCONFIG_URL = 4,
    INTERNET_PER_CONN_FLAGS_UI = 10;

  [StructLayout(LayoutKind.Explicit)]
  public struct INTERNET_PER_CONN_OPTION_UNION {
    [FieldOffset(0)] public int dwValue;
    [FieldOffset(0)] public IntPtr pszValue;
    [FieldOffset(0)] public System.Runtime.InteropServices.ComTypes.FILETIME ftValue;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INTERNET_PER_CONN_OPTION {
    public int dwOption;
    public INTERNET_PER_CONN_OPTION_UNION Value;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INTERNET_PER_CONN_OPTION_LIST {
    public int dwSize;
    public IntPtr pszConnection;
    public int dwOptionCount;
    public int dwOptionError;
    public IntPtr pOptions;
  }

  [DllImport("wininet.dll", ExactSpelling=true, SetLastError=true)]
  static extern bool InternetQueryOptionW(IntPtr handle, int option, ref INTERNET_PER_CONN_OPTION_LIST list, ref int size);
  [DllImport("wininet.dll", ExactSpelling=true, SetLastError=true)]
  static extern bool InternetSetOptionW(IntPtr handle, int option, ref INTERNET_PER_CONN_OPTION_LIST list, int size);
  [DllImport("wininet.dll", ExactSpelling=true, SetLastError=true)]
  public static extern bool InternetSetOptionW(IntPtr handle, int option, IntPtr buffer, int size);
  [DllImport("kernel32.dll", ExactSpelling=true)]
  static extern IntPtr GlobalFree(IntPtr memory);

  public sealed class Connection {
    public int Flags;
    public string ProxyServer, ProxyOverride, AutoConfigURL;
  }

  public static Connection Read() {
    try { return Transfer(INTERNET_PER_CONN_FLAGS_UI, null); }
    catch (Win32Exception) { return Transfer(INTERNET_PER_CONN_FLAGS, null); }
  }

  public static void Apply(int flags, string server, string bypass, string pac) {
    Transfer(INTERNET_PER_CONN_FLAGS, new Connection {
      Flags = flags, ProxyServer = server, ProxyOverride = bypass, AutoConfigURL = pac
    });
  }

  static IntPtr AllocString(string value) {
    return string.IsNullOrEmpty(value) ? IntPtr.Zero : Marshal.StringToHGlobalUni(value);
  }

  static Connection Transfer(int flagsOption, Connection write) {
    var options = new INTERNET_PER_CONN_OPTION[4];
    options[0].dwOption = flagsOption;
    options[1].dwOption = INTERNET_PER_CONN_PROXY_SERVER;
    options[2].dwOption = INTERNET_PER_CONN_PROXY_BYPASS;
    options[3].dwOption = INTERNET_PER_CONN_AUTOCONFIG_URL;
    var pinned = GCHandle.Alloc(options, GCHandleType.Pinned);
    try {
      int size = Marshal.SizeOf(typeof(INTERNET_PER_CONN_OPTION_LIST));
      var list = new INTERNET_PER_CONN_OPTION_LIST {
        dwSize = size, pszConnection = IntPtr.Zero,
        dwOptionCount = options.Length, pOptions = pinned.AddrOfPinnedObject()
      };
      if (write != null) {
        options[0].Value.dwValue = write.Flags;
        options[1].Value.pszValue = AllocString(write.ProxyServer);
        options[2].Value.pszValue = AllocString(write.ProxyOverride);
        options[3].Value.pszValue = AllocString(write.AutoConfigURL);
      }
      bool success = write != null
        ? InternetSetOptionW(IntPtr.Zero, INTERNET_OPTION_PER_CONNECTION_OPTION, ref list, size)
        : InternetQueryOptionW(IntPtr.Zero, INTERNET_OPTION_PER_CONNECTION_OPTION, ref list, ref size);
      if (!success) {
        int error = Marshal.GetLastWin32Error();
        throw new Win32Exception(error, string.Format(
          "{0} failed (flagsOption={1}, optionError={2}, Win32={3}): {4}",
          write != null ? "InternetSetOptionW" : "InternetQueryOptionW",
          flagsOption, list.dwOptionError, error, new Win32Exception(error).Message));
      }
      if (write != null) return null;
      return new Connection {
        Flags = options[0].Value.dwValue,
        ProxyServer = Marshal.PtrToStringUni(options[1].Value.pszValue),
        ProxyOverride = Marshal.PtrToStringUni(options[2].Value.pszValue),
        AutoConfigURL = Marshal.PtrToStringUni(options[3].Value.pszValue)
      };
    } finally {
      for (int i = 1; i < options.Length; ++i) {
        IntPtr value = options[i].Value.pszValue;
        if (value == IntPtr.Zero) continue;
        if (write == null) GlobalFree(value);
        else Marshal.FreeHGlobal(value);
      }
      pinned.Free();
    }
  }
}

internal static class WindowsNetwork {
  const int ERROR_INSUFFICIENT_BUFFER = 122;
  const RegexOptions IgnoreCase = RegexOptions.IgnoreCase | RegexOptions.CultureInvariant;

  [StructLayout(LayoutKind.Sequential)]
  struct MIB_IPFORWARDROW {
    public uint dwForwardDest, dwForwardMask, dwForwardPolicy, dwForwardNextHop,
      dwForwardIfIndex, dwForwardType, dwForwardProto, dwForwardAge, dwForwardNextHopAS,
      dwForwardMetric1, dwForwardMetric2, dwForwardMetric3, dwForwardMetric4, dwForwardMetric5;
  }

  [DllImport("iphlpapi.dll", ExactSpelling=true)]
  static extern int GetIpForwardTable(IntPtr pIpForwardTable, ref int pdwSize, bool bOrder);

  static IEnumerable<MIB_IPFORWARDROW> IPv4Routes() {
    int size = 0;
    int error = GetIpForwardTable(IntPtr.Zero, ref size, false);
    // The table can grow between the size query and the read.
    for (int attempt = 0; error == ERROR_INSUFFICIENT_BUFFER && attempt < 3; ++attempt) {
      int capacity = size;
      if (capacity < sizeof(uint)) yield break;
      IntPtr buffer = Marshal.AllocHGlobal(capacity);
      try {
        error = GetIpForwardTable(buffer, ref size, false);
        if (error == ERROR_INSUFFICIENT_BUFFER) continue;
        if (error != 0) yield break;
        int count = Marshal.ReadInt32(buffer);
        int rowSize = Marshal.SizeOf(typeof(MIB_IPFORWARDROW));
        if (count > (capacity - sizeof(uint)) / rowSize) yield break;
        for (int i = 0; i < count; ++i) {
          IntPtr row = IntPtr.Add(buffer, sizeof(uint) + i * rowSize);
          yield return (MIB_IPFORWARDROW)Marshal.PtrToStructure(row, typeof(MIB_IPFORWARDROW));
        }
      } finally { Marshal.FreeHGlobal(buffer); }
    }
  }

  static int TypeRank(NetworkInterfaceType type) {
    switch (type) {
      case NetworkInterfaceType.Ethernet:
      case NetworkInterfaceType.GigabitEthernet:
      case NetworkInterfaceType.FastEthernetT:
      case NetworkInterfaceType.FastEthernetFx: return 0;
      case NetworkInterfaceType.Wireless80211: return 1;
      default: return 2;
    }
  }

  static bool IsTunAddress(UnicastIPAddressInformation unicast) {
    string ip = unicast.Address.ToString();
    return ip.StartsWith("172.19.0.", StringComparison.OrdinalIgnoreCase)
      || ip.StartsWith("fdfe:dcba:9876:", StringComparison.OrdinalIgnoreCase);
  }

  sealed class Candidate {
    public string Name;
    public uint? IPv4Index;
    public bool IsVirtual, HasGateway;
    public int Rank;
  }

  static Candidate GetCandidate(NetworkInterface adapter) {
    var type = adapter.NetworkInterfaceType;
    if (adapter.OperationalStatus != OperationalStatus.Up || type == NetworkInterfaceType.Loopback
        || type == NetworkInterfaceType.Tunnel || type == NetworkInterfaceType.Ppp
        || Regex.IsMatch(adapter.Name, @"^(tun|wintun|sing-box|utun|tap|ppp)", IgnoreCase)
        || Regex.IsMatch(adapter.Description,
          @"\b(wintun|sing-box|wireguard|openvpn|tap-windows|tailscale|zerotier|clash|mihomo|nekobox|v2ray)\b",
          IgnoreCase)) return null;

    IPInterfaceProperties properties;
    try { properties = adapter.GetIPProperties(); }
    catch (NetworkInformationException) { return null; }
    if (properties.UnicastAddresses.Any(IsTunAddress)) return null;

    const string virtualPattern = @"\b(vmware|vmnet\d*|virtualbox|vboxnet\d*|vethernet|wsl|hyper-v|docker|npcap)\b";
    var candidate = new Candidate {
      Name = adapter.Name, Rank = TypeRank(type),
      IsVirtual = Regex.IsMatch(adapter.Name, virtualPattern, IgnoreCase)
        || Regex.IsMatch(adapter.Description, virtualPattern, IgnoreCase),
      HasGateway = properties.GatewayAddresses.Any(g =>
        !g.Address.Equals(IPAddress.Any) && !g.Address.Equals(IPAddress.IPv6Any))
    };
    try {
      var ipv4 = properties.GetIPv4Properties();
      if (ipv4 != null) candidate.IPv4Index = (uint)ipv4.Index;
    } catch (NetworkInformationException) {
      // An IPv6-only adapter can still be selected by its gateway.
    }
    return candidate;
  }

  internal static string DefaultInterface() {
    var candidates = NetworkInterface.GetAllNetworkInterfaces().Select(GetCandidate)
      .Where(c => c != null).ToList();
    var primary = from route in IPv4Routes()
                  where route.dwForwardDest == 0 && route.dwForwardMask == 0 && route.dwForwardType != 2
                  join c in candidates on (uint?)route.dwForwardIfIndex equals c.IPv4Index
                  orderby c.IsVirtual, route.dwForwardMetric1, c.Rank
                  select c.Name;
    return primary.FirstOrDefault() ?? candidates.Where(c => c.HasGateway)
      .OrderBy(c => c.IsVirtual).ThenBy(c => c.Rank).Select(c => c.Name).FirstOrDefault();
  }
}

internal static class Program {
  const string Settings = @"Software\Microsoft\Windows\CurrentVersion\Internet Settings";
  static readonly string[] FlatKeys = { "ProxyEnable", "ProxyServer", "ProxyOverride", "AutoConfigURL" };
  static readonly Encoding Utf8 = new UTF8Encoding(false, true);

  static int Main(string[] args) {
    Console.OutputEncoding = new UTF8Encoding(false);
    try {
      if (args.Length != 1) throw new FormatException("Expected one command");
      switch (args[0]) {
        case "default-interface":
          string name = WindowsNetwork.DefaultInterface();
          if (!string.IsNullOrWhiteSpace(name)) Console.WriteLine(name);
          break;
        case "is-admin":
          using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) {
            var principal = new WindowsPrincipal(identity);
            Console.WriteLine(principal.IsInRole(WindowsBuiltInRole.Administrator) ? "true" : "false");
          }
          break;
        case "layout":
          var option = typeof(PrismWinInet.INTERNET_PER_CONN_OPTION);
          var list = typeof(PrismWinInet.INTERNET_PER_CONN_OPTION_LIST);
          Console.WriteLine("{0} {1} {2} {3} {4} {5}", IntPtr.Size,
            Marshal.SizeOf(typeof(PrismWinInet.INTERNET_PER_CONN_OPTION_UNION)),
            Marshal.SizeOf(option), Marshal.OffsetOf(option, "Value"),
            Marshal.SizeOf(list), Marshal.OffsetOf(list, "pOptions"));
          break;
        case "read":
          Console.WriteLine(Read());
          break;
        case "apply":
          using (var reader = new StreamReader(Console.OpenStandardInput(), Utf8, false)) {
            Apply(reader);
          }
          break;
        default: throw new FormatException("Unknown command");
      }
      return 0;
    } catch (Exception ex) {
      Console.Error.WriteLine(ex.Message);
      return 1;
    }
  }

  static string JsonString(string value) {
    if (value == null) return "null";
    var json = new StringBuilder("\"");
    foreach (char c in value) {
      if (c == '"' || c == '\\') json.Append('\\').Append(c);
      else if (c < 32 || char.IsSurrogate(c)) json.Append("\\u").Append(((int)c).ToString("x4"));
      else json.Append(c);
    }
    return json.Append('"').ToString();
  }

  static string Read() {
    var connection = PrismWinInet.Read();
    var json = new StringBuilder("{\"Connection\":{\"Flags\":")
      .Append(connection.Flags.ToString(CultureInfo.InvariantCulture))
      .Append(",\"ProxyServer\":").Append(JsonString(connection.ProxyServer))
      .Append(",\"ProxyOverride\":").Append(JsonString(connection.ProxyOverride))
      .Append(",\"AutoConfigURL\":").Append(JsonString(connection.AutoConfigURL))
      .Append("},\"AutoDetect\":").Append((connection.Flags & 8) != 0 ? "true" : "false");
    using (var key = Registry.CurrentUser.OpenSubKey(Settings, false)) {
      if (key != null) {
        foreach (string name in FlatKeys) {
          object value = key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
          if (value == null) continue;
          if (name == "ProxyEnable" ? !(value is int) : !(value is string))
            throw new FormatException("Invalid registry value type for " + name);
          json.Append(',').Append(JsonString(name)).Append(':')
            .Append(value is int ? ((int)value).ToString(CultureInfo.InvariantCulture) : JsonString((string)value));
        }
      }
    }
    return json.Append('}').ToString();
  }

  static int Integer(string value) {
    int result;
    if (!int.TryParse(value, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out result)
        || result.ToString(CultureInfo.InvariantCulture) != value)
      throw new FormatException("Invalid integer");
    return result;
  }

  static string Decode(string value) {
    byte[] bytes = Convert.FromBase64String(value);
    if (Convert.ToBase64String(bytes) != value) throw new FormatException("Invalid base64");
    string decoded = Utf8.GetString(bytes);
    if (decoded.IndexOf('\0') >= 0) throw new FormatException("Unexpected NUL character");
    return decoded;
  }

  static string Take(Dictionary<string, string> fields, string name) {
    string value;
    if (!fields.TryGetValue(name, out value)) throw new FormatException("Missing " + name);
    fields.Remove(name);
    return value;
  }

  static void Apply(TextReader reader) {
    // Parse the entire payload before making any changes. Only fixed registry names are allowed.
    var fields = new Dictionary<string, string>(StringComparer.Ordinal);
    string line;
    while ((line = reader.ReadLine()) != null) {
      int split = line.IndexOf('=');
      if (split <= 0 || fields.Count >= 9) throw new FormatException("Invalid field");
      string name = line.Substring(0, split);
      if (fields.ContainsKey(name)) throw new FormatException("Duplicate field");
      fields.Add(name, line.Substring(split + 1));
    }
    int flags = Integer(Take(fields, "flags"));
    if (flags < 0) throw new FormatException("Invalid flags");
    bool preserve = fields.ContainsKey("preserveAutoDetect");
    if (preserve && Take(fields, "preserveAutoDetect") != "1")
      throw new FormatException("Invalid preserveAutoDetect");
    string server = Decode(Take(fields, "connServer"));
    string bypass = Decode(Take(fields, "connBypass"));
    string pac = Decode(Take(fields, "connPac"));
    var flat = new Dictionary<string, object>();
    foreach (string name in FlatKeys) {
      string command = Take(fields, "flat." + name);
      if (command == "del") continue;
      if (!command.StartsWith("set:", StringComparison.Ordinal)) throw new FormatException("Invalid flat command");
      string raw = command.Substring(4);
      flat.Add(name, name == "ProxyEnable" ? (object)Integer(raw) : Decode(raw));
    }
    if (fields.Count != 0) throw new FormatException("Unknown field");

    if (preserve) flags |= PrismWinInet.Read().Flags & 8;
    var key = Registry.CurrentUser.OpenSubKey(Settings, true);
    if (key == null) throw new InvalidOperationException("Internet Settings key missing");
    try {
      PrismWinInet.Apply(flags, server, bypass, pac);
      foreach (string name in FlatKeys) {
        object value;
        if (!flat.TryGetValue(name, out value)) key.DeleteValue(name, false);
        else key.SetValue(name, value, name == "ProxyEnable" ? RegistryValueKind.DWord : RegistryValueKind.String);
      }
    } finally { key.Dispose(); }
    foreach (int option in new[] { 39, 37 }) {
      if (!PrismWinInet.InternetSetOptionW(IntPtr.Zero, option, IntPtr.Zero, 0))
        throw new Win32Exception(Marshal.GetLastWin32Error(), "InternetSetOptionW failed for option " + option);
    }
  }
}
