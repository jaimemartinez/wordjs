// @ts-nocheck — backend plugin client source; bundled by the plugin loader, not type-checked by the frontend.
/**
 * The Windows print bridge (2.36.40). Windows gives every USB printer to its own print driver (usbprint) and no
 * browser may open such a device from a page — but an ordinary program, without administrator rights and without
 * the printer's driver, may write to it. The bridge is that program: ONE file the admin downloads from the label
 * dialog (wordjs-impresora.cmd, a batch file whose body is PowerShell, both in every Windows 10/11), double-clicked,
 * nothing installed. While its window is open it listens on 127.0.0.1:17631 only and:
 *   GET  /status            → { ok, version, printers: [{ id, name }] } — the USB printers plugged in;
 *   POST /print?printer=id  → the request's bytes (TSPL, built by the page) written to that printer.
 * Only the site that downloaded it (its origin is written into the file) is answered; any other site that calls it
 * is asked about in the bridge's own window first (S/N), and remembered for that window's life. Nothing is sent
 * anywhere else, nothing is stored on the disk, and closing the window ends it.
 */

export const BRIDGE_PORT = 17631;
export const BRIDGE_VERSION = 1;
export const BRIDGE_FILE = 'wordjs-impresora.cmd';
const BASE = `http://127.0.0.1:${BRIDGE_PORT}`;

// ASCII only (cmd.exe reads the file in the console's code page): Spanish without accents.
const TEMPLATE = String.raw`<# : WordJS - puente de impresion de etiquetas (batch + PowerShell)
@echo off
title WordJS - impresora de etiquetas
powershell -NoProfile -ExecutionPolicy Bypass -Command "$src = Get-Content -LiteralPath '%~f0' -Raw; Invoke-Expression $src"
exit /b
#>
$ErrorActionPreference = 'Stop'
$Version = __VERSION__
$Port = __PORT__
$Allowed = @{ '__ORIGIN__' = $true }
$Denied = @{}
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class WjsUsbPrint {
    static readonly Guid UsbPrint = new Guid("28d78fad-5a12-11d1-ae5b-0000f803a8c2");
    [StructLayout(LayoutKind.Sequential)] struct IfData { public int cbSize; public Guid cls; public int flags; public IntPtr res; }
    [DllImport("setupapi.dll", SetLastError=true)] static extern IntPtr SetupDiGetClassDevs(ref Guid g, IntPtr e, IntPtr w, int f);
    [DllImport("setupapi.dll", SetLastError=true)] static extern bool SetupDiEnumDeviceInterfaces(IntPtr s, IntPtr d, ref Guid g, int i, ref IfData data);
    [DllImport("setupapi.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr s, ref IfData data, IntPtr detail, int size, out int need, IntPtr dev);
    [DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr s);
    [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern SafeFileHandle CreateFile(string n, uint a, uint sh, IntPtr sa, uint c, uint f, IntPtr t);
    [DllImport("kernel32.dll", SetLastError=true)] static extern bool WriteFile(SafeFileHandle h, byte[] b, int n, out int w, IntPtr o);
    public static string[] Paths() {
        var list = new List<string>();
        Guid g = UsbPrint;
        IntPtr set = SetupDiGetClassDevs(ref g, IntPtr.Zero, IntPtr.Zero, 0x12);
        if (set == new IntPtr(-1)) return list.ToArray();
        try {
            for (int i = 0; ; i++) {
                var d = new IfData(); d.cbSize = Marshal.SizeOf(typeof(IfData));
                if (!SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref g, i, ref d)) break;
                int need;
                SetupDiGetDeviceInterfaceDetail(set, ref d, IntPtr.Zero, 0, out need, IntPtr.Zero);
                IntPtr buf = Marshal.AllocHGlobal(need);
                try {
                    Marshal.WriteInt32(buf, IntPtr.Size == 8 ? 8 : 6);
                    if (SetupDiGetDeviceInterfaceDetail(set, ref d, buf, need, out need, IntPtr.Zero)) list.Add(Marshal.PtrToStringUni(new IntPtr(buf.ToInt64() + 4)));
                } finally { Marshal.FreeHGlobal(buf); }
            }
        } finally { SetupDiDestroyDeviceInfoList(set); }
        return list.ToArray();
    }
    public static int Write(string path, byte[] data) {
        using (var h = CreateFile(path, 0x40000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
            if (h.IsInvalid) throw new Exception("No se pudo abrir la impresora (error " + Marshal.GetLastWin32Error() + "). Esta ocupada o desconectada?");
            int off = 0;
            while (off < data.Length) {
                int n = Math.Min(65536, data.Length - off), w;
                var chunk = new byte[n]; Buffer.BlockCopy(data, off, chunk, 0, n);
                if (!WriteFile(h, chunk, n, out w, IntPtr.Zero) || w <= 0) throw new Exception("La impresora no recibio los datos (error " + Marshal.GetLastWin32Error() + ").");
                off += w;
            }
            return off;
        }
    }
}
'@

function Get-Printers {
    $out = @()
    foreach ($p in [WjsUsbPrint]::Paths()) {
        $id = ''
        $m = [regex]::Match($p, '\\\\\?\\usb#(vid_[0-9a-f]{4}&pid_[0-9a-f]{4})#([^#]+)#', 'IgnoreCase')
        $name = 'Impresora USB'
        if ($m.Success) {
            $inst = ('USB\' + $m.Groups[1].Value + '\' + $m.Groups[2].Value).ToUpper()
            try {
                $kids = (Get-PnpDeviceProperty -InstanceId $inst -KeyName DEVPKEY_Device_Children -ErrorAction Stop).Data
                foreach ($k in @($kids)) { $f = (Get-PnpDevice -InstanceId $k -ErrorAction SilentlyContinue).FriendlyName; if ($f) { $name = $f; break } }
                if ($name -eq 'Impresora USB') { $b = (Get-PnpDeviceProperty -InstanceId $inst -KeyName DEVPKEY_Device_BusReportedDeviceDesc -ErrorAction Stop).Data; if ($b) { $name = $b } }
            } catch { }
        }
        $sha = [Security.Cryptography.SHA1]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($p.ToLower()))
        $id = -join ($sha[0..5] | ForEach-Object { $_.ToString('x2') })
        $out += [pscustomobject]@{ id = $id; name = $name; path = $p }
    }
    return ,$out
}

function Test-Origin([string]$origin) {
    if (-not $origin) { return $false }
    if ($Allowed.ContainsKey($origin)) { return $true }
    if ($Denied.ContainsKey($origin)) { return $false }
    if ($origin -notmatch '^https?://[A-Za-z0-9.\-]+(:\d+)?$') { $Denied[$origin] = $true; return $false }
    Write-Host ''
    Write-Host ('  El sitio ' + $origin + ' quiere imprimir en tus impresoras de etiquetas.') -ForegroundColor Yellow
    $a = Read-Host '  Permitirlo mientras esta ventana siga abierta? (S/N)'
    if ($a -match '^[sSyY]') { $Allowed[$origin] = $true; return $true }
    $Denied[$origin] = $true; return $false
}

function Send-Reply($stream, [int]$code, [string]$origin, [string]$body) {
    $status = @{ 200 = 'OK'; 204 = 'No Content'; 400 = 'Bad Request'; 403 = 'Forbidden'; 404 = 'Not Found'; 413 = 'Payload Too Large'; 500 = 'Internal Server Error' }[$code]
    $bytes = [Text.Encoding]::UTF8.GetBytes($body)
    $h = "HTTP/1.1 $code $status\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: $($bytes.Length)\r\nCache-Control: no-store\r\nConnection: close\r\n"
    if ($origin) { $h += "Access-Control-Allow-Origin: $origin\r\nVary: Origin\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nAccess-Control-Allow-Private-Network: true\r\nAccess-Control-Max-Age: 600\r\n" }
    $head = [Text.Encoding]::ASCII.GetBytes($h.Replace('\r\n', "` + "`r`n" + String.raw`") + "` + "`r`n" + String.raw`")
    $stream.Write($head, 0, $head.Length)
    if ($bytes.Length) { $stream.Write($bytes, 0, $bytes.Length) }
}

$listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, $Port)
try { $listener.Start() } catch { Write-Host "  Ya hay un puente abierto en el puerto $Port (o el puerto esta ocupado)." -ForegroundColor Red; Read-Host '  Enter para cerrar'; exit 1 }
Write-Host ''
Write-Host '  WordJS - puente de impresion de etiquetas' -ForegroundColor Cyan
Write-Host ('  Sitio autorizado: ' + (@($Allowed.Keys) -join ', '))
$found = Get-Printers
if ($found.Count) { foreach ($p in $found) { Write-Host ('  Impresora: ' + $p.name) -ForegroundColor Green } } else { Write-Host '  Aun no hay impresoras USB conectadas.' -ForegroundColor Yellow }
Write-Host '  Deja esta ventana abierta mientras imprimes. Cierrala para terminar.'
Write-Host ''
$MaxBody = 64MB
while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
        $client.ReceiveTimeout = 15000
        $s = $client.GetStream()
        # Request line and headers, byte by byte up to the blank line.
        $hdr = New-Object Collections.Generic.List[byte]
        while ($true) {
            $b = $s.ReadByte(); if ($b -lt 0) { break }
            $hdr.Add([byte]$b)
            $n = $hdr.Count
            if ($n -ge 4 -and $hdr[$n-4] -eq 13 -and $hdr[$n-3] -eq 10 -and $hdr[$n-2] -eq 13 -and $hdr[$n-1] -eq 10) { break }
            if ($n -gt 16384) { break }
        }
        $lines = [Text.Encoding]::ASCII.GetString($hdr.ToArray()) -split "` + "`r`n" + String.raw`"
        $req = $lines[0] -split ' '
        $method = $req[0]; $target = if ($req.Length -gt 1) { $req[1] } else { '/' }
        $headers = @{}
        foreach ($l in $lines[1..($lines.Length-1)]) { $i = $l.IndexOf(':'); if ($i -gt 0) { $headers[$l.Substring(0, $i).Trim().ToLower()] = $l.Substring($i + 1).Trim() } }
        $origin = $headers['origin']
        $len = 0; [void][int]::TryParse([string]$headers['content-length'], [ref]$len)
        if ($len -gt $MaxBody) { Send-Reply $s 413 $null '{"error":"too large"}'; continue }
        $body = New-Object byte[] $len
        $got = 0
        while ($got -lt $len) { $r = $s.Read($body, $got, $len - $got); if ($r -le 0) { break }; $got += $r }
        # A page of another site may not reach the printers unless it was allowed (only a page sends an Origin).
        $ok = (-not $origin) -or (Test-Origin $origin)
        if (-not $ok) { Send-Reply $s 403 $null '{"error":"origin"}'; continue }
        if ($method -eq 'OPTIONS') { Send-Reply $s 204 $origin ''; continue }
        $path = ($target -split '\?')[0]
        $query = if ($target.Contains('?')) { ($target -split '\?', 2)[1] } else { '' }
        if ($method -eq 'GET' -and $path -eq '/status') {
            $list = @(Get-Printers | ForEach-Object { [pscustomobject]@{ id = $_.id; name = $_.name } })
            Send-Reply $s 200 $origin (ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ ok = $true; version = $Version; printers = $list }))
            continue
        }
        if ($method -eq 'POST' -and $path -eq '/print') {
            $want = ''
            foreach ($kv in $query -split '&') { if ($kv -like 'printer=*') { $want = [Uri]::UnescapeDataString($kv.Substring(8)) } }
            $all = Get-Printers
            $p = @($all | Where-Object { $_.id -eq $want })[0]
            if (-not $p -and -not $want -and $all.Count -eq 1) { $p = $all[0] }
            if (-not $p) { Send-Reply $s 404 $origin '{"error":"printer"}'; continue }
            try {
                $w = [WjsUsbPrint]::Write($p.path, $body)
                Write-Host ('  ' + (Get-Date -Format 'HH:mm:ss') + '  ' + $w + ' bytes -> ' + $p.name)
                Send-Reply $s 200 $origin ('{"ok":true,"bytes":' + $w + '}')
            } catch { Send-Reply $s 500 $origin (ConvertTo-Json -Compress -InputObject @{ error = $_.Exception.Message }) }
            continue
        }
        Send-Reply $s 404 $origin '{"error":"not found"}'
    } catch {
        Write-Host ('  ' + $_.Exception.Message) -ForegroundColor DarkGray
    } finally { $client.Close() }
}
`;

/** The bridge's file for a site: its origin is the one it answers without asking. Null for an origin it cannot hold. */
export function bridgeSource(origin: string): string | null {
    if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(String(origin || ''))) return null;
    return TEMPLATE.replace('__ORIGIN__', origin).replace('__VERSION__', String(BRIDGE_VERSION)).replace('__PORT__', String(BRIDGE_PORT)).replace(/\r?\n/g, '\r\n');
}

/** Download the bridge for this site (a .cmd file; Windows only). */
export function downloadBridge(): void {
    const src = bridgeSource(location.origin);
    if (!src) throw new Error('Origen no válido.');
    const url = URL.createObjectURL(new Blob([src], { type: 'application/octet-stream' }));
    const a = document.createElement('a');
    a.href = url; a.download = BRIDGE_FILE;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export const isWindows = (): boolean => {
    if (typeof navigator === 'undefined') return false;
    const p = (navigator as any).userAgentData?.platform || navigator.platform || navigator.userAgent || '';
    return /win/i.test(String(p));
};

export type BridgePrinter = { id: string; name: string };

/** The bridge's printers, or null when no bridge answers (not running, or this site was refused). */
export async function bridgeStatus(timeoutMs = 2500): Promise<BridgePrinter[] | null> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const r = await fetch(`${BASE}/status`, { cache: 'no-store', signal: ctl.signal, targetAddressSpace: 'loopback' } as any);
        if (!r.ok) return null;
        const d = await r.json();
        return Array.isArray(d.printers) ? d.printers.map((p: any) => ({ id: String(p.id), name: String(p.name || 'Impresora USB') })) : [];
    } catch { return null; } finally { clearTimeout(t); }
}

/** Bytes to a printer through the bridge. */
export async function bridgeSend(printer: string, data: Uint8Array): Promise<void> {
    const r = await fetch(`${BASE}/print?printer=${encodeURIComponent(printer)}`, {
        method: 'POST', body: data, headers: { 'Content-Type': 'application/octet-stream' }, cache: 'no-store', targetAddressSpace: 'loopback',
    } as any);
    if (!r.ok) {
        let msg = `Puente: ${r.status}`;
        try { const d = await r.json(); if (d && d.error) msg = d.error === 'printer' ? 'La impresora ya no está conectada.' : d.error === 'origin' ? 'El puente no autorizó este sitio.' : String(d.error); } catch { /* keep */ }
        throw new Error(msg);
    }
}
