// PowerShell 5.1 compiles this with the .NET Framework C# compiler. The FILETIME
// union member keeps the native size at 8 bytes even on 32-bit Windows.
export const winInetInterop = String.raw`Add-Type -TypeDefinition @'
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
'@`;
