"""
THEIA - Configuration endpoints
WiFi scan/connect, Ethernet status, Tailscale VPN, Backups, Git branches.
"""
import asyncio
import json
import logging
import os
import subprocess
import glob
import shutil
import time
from datetime import datetime
from fastapi import APIRouter, File, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse

from backend.database import close_db, get_db
from backend.security import (
    is_within, valid_backup_filename, valid_git_ref, valid_host, valid_ssid,
    valid_timezone, valid_wpa_passphrase, UPDATE_LOCK,
)

logger = logging.getLogger("theia.config")

router = APIRouter(prefix="/api/config")

DATA_DIR = os.getenv("THEIA_DATA_DIR", "/opt/theia/data")


# ── Helper: Get active WiFi interface ────────────────────────────────
def _get_wifi_interface():
    """Find the first available WiFi interface (wlan0, wlan1, wlp*, etc)."""
    import psutil
    # Check interfaces with iwconfig to find WiFi-capable ones
    for iface in psutil.net_if_addrs().keys():
        if iface.startswith(("wlan", "wlp")):
            try:
                result = subprocess.run(
                    ["iwconfig", iface], capture_output=True, text=True, timeout=3
                )
                if result.returncode == 0 and "IEEE 802.11" in result.stdout:
                    return iface
            except Exception:
                pass
    # Fallback: scan /sys/class/net for wireless devices
    try:
        import os
        for iface in os.listdir("/sys/class/net"):
            wireless_path = f"/sys/class/net/{iface}/wireless"
            if os.path.isdir(wireless_path):
                return iface
    except Exception:
        pass
    return "wlan0"  # Default fallback


def _get_ap_capable_interface():
    """Find a WiFi interface that supports AP mode for hotspot."""
    import os
    
    # Get all WiFi interfaces
    wifi_interfaces = []
    try:
        for iface in os.listdir("/sys/class/net"):
            wireless_path = f"/sys/class/net/{iface}/wireless"
            if os.path.isdir(wireless_path):
                wifi_interfaces.append(iface)
    except Exception:
        wifi_interfaces = ["wlan0", "wlan1"]
    
    # Check each interface for AP mode support using iw
    for iface in wifi_interfaces:
        try:
            # Get the phy for this interface
            phy_result = subprocess.run(
                ["iw", "dev", iface, "info"],
                capture_output=True, text=True, timeout=5
            )
            if phy_result.returncode != 0:
                continue
            
            # Extract phy name (like phy0, phy1)
            phy_name = None
            for line in phy_result.stdout.split('\n'):
                if 'wiphy' in line:
                    try:
                        phy_num = line.split()[-1]
                        phy_name = f"phy{phy_num}"
                    except:
                        pass
            
            if not phy_name:
                # Try alternate method
                phy_path = f"/sys/class/net/{iface}/phy80211/name"
                if os.path.exists(phy_path):
                    with open(phy_path) as f:
                        phy_name = f.read().strip()
            
            if not phy_name:
                continue
                
            # Check if this phy supports AP mode
            iw_list = subprocess.run(
                ["iw", phy_name, "info"],
                capture_output=True, text=True, timeout=5
            )
            if "* AP" in iw_list.stdout:
                print(f"[THEIA] Found AP-capable interface: {iface} on {phy_name}", flush=True)
                return iface
        except Exception as e:
            print(f"[THEIA] Error checking {iface}: {e}", flush=True)
            continue
    
    # Fallback: return first interface and let nmcli fail with clear error
    return wifi_interfaces[0] if wifi_interfaces else "wlan0"


def _get_scan_capable_interface():
    """Find a WiFi interface that can scan (not in AP mode)."""
    import os
    
    # Get all WiFi interfaces
    wifi_interfaces = []
    try:
        for iface in os.listdir("/sys/class/net"):
            wireless_path = f"/sys/class/net/{iface}/wireless"
            if os.path.isdir(wireless_path):
                wifi_interfaces.append(iface)
    except Exception:
        wifi_interfaces = ["wlan0", "wlan1"]
    
    # Find an interface NOT in AP mode
    for iface in wifi_interfaces:
        try:
            iw_check = subprocess.run(
                ["iw", "dev", iface, "info"],
                capture_output=True, text=True, timeout=5
            )
            if iw_check.returncode == 0:
                # Check if this interface is in AP mode
                if "type AP" not in iw_check.stdout:
                    # This interface can scan
                    return iface
        except Exception:
            continue
    
    # Fallback: return first interface even if it's in AP mode
    return wifi_interfaces[0] if wifi_interfaces else "wlan0"


# ── NetworkManager helpers ────────────────────────────────────────
#
# The hub can carry TWO WiFi cards (on the field hub: wlan0 internal, wlan1 USB). Every call
# below names its device explicitly. Letting nmcli choose is what broke on 2026-09-28: asked to
# connect to a network already up on wlan1, nmcli tried wlan0, created a second profile for the
# same SSID there -- with no key -- and failed with "Secrets were required".

def _nmcli_split(line: str) -> list:
    """Split one `nmcli -t` / `-g` line. Values escape ':' and '\' with a backslash.

    Deliberately never strips: an SSID may end in a space. The Freebox on the field hub is
    literally "Freebox-Stl " -- trimming it is why a hand-typed `nmcli ... Freebox-Stl` found
    neither the network nor its profile.
    """
    out, cur, i = [], [], 0
    while i < len(line):
        c = line[i]
        if c == "\\" and i + 1 < len(line):
            cur.append(line[i + 1])
            i += 2
            continue
        if c == ":":
            out.append("".join(cur))
            cur = []
        else:
            cur.append(c)
        i += 1
    out.append("".join(cur))
    return out


def _nm_wifi_devices() -> list:
    """WiFi devices NetworkManager manages, with their state and active profile UUID."""
    r = subprocess.run(
        ["nmcli", "-t", "-f", "DEVICE,TYPE,STATE,CON-UUID", "device", "status"],
        capture_output=True, text=True, timeout=5,
    )
    devices = []
    if r.returncode == 0:
        for line in r.stdout.splitlines():
            f = _nmcli_split(line)
            if len(f) >= 4 and f[1] == "wifi":
                devices.append({"device": f[0], "state": f[2], "uuid": f[3] or None})
    return devices


def _nm_profile_info(uuid: str):
    """SSID, mode and device binding of a WiFi profile. None if it cannot be read."""
    r = subprocess.run(
        ["nmcli", "-g", "802-11-wireless.ssid,802-11-wireless.mode,connection.interface-name",
         "connection", "show", "uuid", uuid],
        capture_output=True, text=True, timeout=5,
    )
    if r.returncode != 0:
        return None
    lines = r.stdout.split("\n")
    while len(lines) < 3:
        lines.append("")
    return {
        "ssid": _nmcli_split(lines[0])[0],
        "mode": _nmcli_split(lines[1])[0],
        "interface": _nmcli_split(lines[2])[0],
    }


def _nm_saved_client_profiles() -> list:
    """Saved WiFi CLIENT profiles -- hotspot (mode ap) profiles are not networks to join."""
    r = subprocess.run(
        ["nmcli", "-t", "-f", "NAME,UUID,TYPE,TIMESTAMP", "connection", "show"],
        capture_output=True, text=True, timeout=5,
    )
    profiles = []
    if r.returncode != 0:
        return profiles
    for line in r.stdout.splitlines():
        f = _nmcli_split(line)
        if len(f) < 4 or f[2] != "802-11-wireless":
            continue
        info = _nm_profile_info(f[1])
        if not info or info["mode"] == "ap":
            continue
        try:
            ts = int(f[3] or 0)
        except ValueError:
            ts = 0
        profiles.append({
            "name": f[0], "uuid": f[1], "timestamp": ts,
            "ssid": info["ssid"], "interface": info["interface"],
        })
    return profiles


def _nm_active_ssids(devices: list) -> dict:
    """{device: ssid} for every connected WiFi device that is a client, not a hotspot."""
    active = {}
    for d in devices:
        if d["state"] != "connected" or not d["uuid"]:
            continue
        info = _nm_profile_info(d["uuid"])
        if info and info["mode"] != "ap":
            active[d["device"]] = info["ssid"]
    return active


def _pick_client_device(devices: list):
    """The card a new client connection should use: (device, stops_hotspot).

    A card running a hotspot is avoided. With more than one usable card, the one the hotspot
    would take (`_get_ap_capable_interface`) is left alone, so joining a network never steals
    it. Among what remains, a free card beats one that is already connected elsewhere.

    With a single card that IS the hotspot, that card is returned anyway, flagged. This is
    the recovery flow the hotspot exists for -- boot offline, the hotspot comes up, the
    operator joins it and picks a network -- and refusing here would strand them. The first
    version of this function did refuse, which was never noticed on a two-card hub.
    """
    usable, hotspot_cards = [], []
    for d in devices:
        if d["state"].startswith(("unavailable", "unmanaged")):
            continue
        if d["uuid"]:
            info = _nm_profile_info(d["uuid"])
            if info and info["mode"] == "ap":
                hotspot_cards.append(d)
                continue
        usable.append(d)
    if not usable:
        if hotspot_cards:
            return hotspot_cards[0]["device"], True
        return None, False
    if len(usable) > 1:
        reserved = _get_ap_capable_interface()
        others = [d for d in usable if d["device"] != reserved]
        if others:
            usable = others
    free = [d for d in usable if d["state"] == "disconnected"]
    return (free or usable)[0]["device"], False


def _explain_nmcli_failure(result, ssid: str, device: str) -> str:
    """Turn an nmcli failure into something an operator can act on, in French."""
    raw = (result.stderr or "").strip() or (result.stdout or "").strip()
    if "Secrets were required" in raw or "802-11-wireless-security.psk" in raw:
        return (f"Mot de passe requis ou refuse pour {ssid}. "
                "Saisissez-le dans le champ mot de passe puis reessayez.")
    if "No network with SSID" in raw:
        return f"{ssid} n'est pas visible depuis {device}. Relancez un scan."
    if "not available on device" in raw:
        return f"Le profil de {ssid} ne peut pas etre active sur {device}."
    if raw:
        return raw
    # nmcli usually explains itself on stderr. When it does not, say WHY there is nothing to
    # report: seen on the hub 2026-09-27, a corrupted nmcli died on SIGILL (returncode -4,
    # no output) and the admin page showed the same generic failure as a wrong passphrase.
    if result.returncode < 0:
        return (f"nmcli s'est arrete sur le signal {-result.returncode}"
                " (binaire corrompu ?). Verifier: nmcli device status")
    return f"nmcli a echoue (code {result.returncode}) sans message"


# ── WiFi ──────────────────────────────────────────────────────────

@router.get("/wifi/status")
async def wifi_status():
    """Get current WiFi connection status."""
    try:
        def _get():
            iface = _get_wifi_interface()
            result = subprocess.run(
                ["iwconfig", iface], capture_output=True, text=True, timeout=5
            )
            connected = False
            ssid = ""
            signal = 0
            tx_rate = ""
            ip_local = ""

            if result.returncode == 0 and 'ESSID:"' in result.stdout:
                essid = result.stdout.split('ESSID:"')[1].split('"')[0]
                if essid:
                    connected = True
                    ssid = essid
                if "Signal level=" in result.stdout:
                    sig = result.stdout.split("Signal level=")[1].split(" ")[0]
                    signal = int(sig)
                if "Bit Rate=" in result.stdout:
                    rate = result.stdout.split("Bit Rate=")[1].split(" ")[0]
                    tx_rate = f"{rate} Mb/s"

            # Get IP
            ip_result = subprocess.run(
                ["hostname", "-I"], capture_output=True, text=True, timeout=3
            )
            if ip_result.returncode == 0:
                ips = ip_result.stdout.strip().split()
                ip_local = ips[0] if ips else ""

            # Internet check
            has_internet = False
            ping_ms = 0
            try:
                ping = subprocess.run(
                    ["ping", "-c", "1", "-W", "2", "8.8.8.8"],
                    capture_output=True, text=True, timeout=4
                )
                if ping.returncode == 0:
                    has_internet = True
                    for line in ping.stdout.split("\n"):
                        if "time=" in line:
                            t = line.split("time=")[1].split(" ")[0]
                            ping_ms = round(float(t), 1)
                            break
            except Exception:
                pass

            # Every card, not just the first: with two, the old single "ssid" field silently
            # described one of them, and the page could not say where a network was up.
            interfaces = []
            try:
                devices = _nm_wifi_devices()
                active = _nm_active_ssids(devices)
                for d in devices:
                    interfaces.append({
                        "device": d["device"],
                        "state": d["state"],
                        "ssid": active.get(d["device"], ""),
                    })
            except Exception:
                pass

            return {
                "connected": connected,
                "ssid": ssid,
                "signal": signal,
                "txRate": tx_rate,
                "ipLocal": ip_local,
                "hasInternet": has_internet,
                "pingMs": ping_ms,
                "interface": iface,
                "interfaces": interfaces,
            }
        data = await asyncio.get_event_loop().run_in_executor(None, _get)
        return data
    except Exception as e:
        return {"connected": False, "ssid": "", "signal": 0, "interface": "", "error": str(e)}


@router.get("/wifi/scan")
async def wifi_scan():
    """Scan available WiFi networks."""
    try:
        def _scan():
            # Use an interface that's not in AP mode for scanning
            iface = _get_scan_capable_interface()
            print(f"[THEIA] WiFi scan using interface: {iface}", flush=True)
            result = subprocess.run(
                ["sudo", "iwlist", iface, "scan"],
                capture_output=True, text=True, timeout=15
            )
            networks = []
            if result.returncode == 0:
                cells = result.stdout.split("Cell ")
                for cell in cells[1:]:
                    ssid = ""
                    signal = 0
                    security = "Open"
                    bssid = ""
                    if "ESSID:" in cell:
                        ssid = cell.split('ESSID:"')[1].split('"')[0] if 'ESSID:"' in cell else ""
                    if "Signal level=" in cell:
                        sig_str = cell.split("Signal level=")[1].split(" ")[0]
                        try:
                            sig = int(sig_str)
                            signal = min(100, max(0, 2 * (sig + 100))) if sig < 0 else sig
                        except ValueError:
                            signal = 0
                    if "Address:" in cell:
                        bssid = cell.split("Address:")[1].split("\n")[0].strip()
                    if "WPA2" in cell:
                        security = "WPA2"
                    elif "WPA" in cell:
                        security = "WPA"
                    elif "WEP" in cell:
                        security = "WEP"
                    if ssid:
                        networks.append({
                            "ssid": ssid,
                            "signal": signal,
                            "security": security,
                            "bssid": bssid,
                        })
            # Deduplicate by SSID, keep strongest
            seen = {}
            for n in networks:
                if n["ssid"] not in seen or n["signal"] > seen[n["ssid"]]["signal"]:
                    seen[n["ssid"]] = n
            return sorted(seen.values(), key=lambda x: x["signal"], reverse=True)

        networks = await asyncio.get_event_loop().run_in_executor(None, _scan)
        return {"status": "success", "networks": networks}
    except Exception as e:
        return {"status": "error", "message": str(e), "networks": []}


@router.post("/wifi/connect")
async def wifi_connect(body: dict):
    """Join a WiFi network on an explicitly chosen card.

    A network already up on any card is left alone. A saved network is re-activated through
    its existing profile -- never `device wifi connect`, which may spawn a duplicate -- and a
    password, when given, replaces the one stored in that profile.
    """
    ssid = body.get("ssid", "")
    password = body.get("password", "") or ""
    if not valid_ssid(ssid):
        return {"status": "error", "message": "SSID invalide"}
    try:
        def _connect():
            devices = _nm_wifi_devices()
            if not devices:
                return {"status": "error", "message": "Aucune carte Wi-Fi geree par NetworkManager"}

            for device, active_ssid in _nm_active_ssids(devices).items():
                if active_ssid == ssid:
                    return {"status": "success", "message": f"Deja connecte a {ssid} sur {device}",
                            "device": device}

            profiles = [p for p in _nm_saved_client_profiles() if p["ssid"] == ssid]
            if profiles:
                # Several profiles for one SSID is the leftover of earlier failures. The one that
                # last connected is the one known to hold a working key; a never-connected
                # duplicate has TIMESTAMP 0.
                profile = max(profiles, key=lambda p: p["timestamp"])
                # A profile pinned to a card (netplan does this) only runs there.
                if profile["interface"]:
                    device, stops_hotspot = profile["interface"], False
                else:
                    device, stops_hotspot = _pick_client_device(devices)
                if not device:
                    return {"status": "error", "message": "Aucune carte Wi-Fi libre pour se connecter"}
                if password:
                    mod = subprocess.run(
                        ["sudo", "nmcli", "connection", "modify", "uuid", profile["uuid"],
                         "802-11-wireless-security.key-mgmt", "wpa-psk",
                         "802-11-wireless-security.psk", password,
                         # 0 = stored in the system profile, so the API can reconnect later
                         # without a secret agent -- the flag the broken duplicate lacked.
                         "802-11-wireless-security.psk-flags", "0"],
                        capture_output=True, text=True, timeout=10,
                    )
                    if mod.returncode != 0:
                        return {"status": "error", "message": _explain_nmcli_failure(mod, ssid, device)}
                cmd = ["sudo", "nmcli", "-w", "30", "connection", "up", "uuid", profile["uuid"],
                       "ifname", device]
            else:
                device, stops_hotspot = _pick_client_device(devices)
                if not device:
                    return {"status": "error", "message": "Aucune carte Wi-Fi libre pour se connecter"}
                cmd = ["sudo", "nmcli", "-w", "30", "device", "wifi", "connect", ssid, "ifname", device]
                if password:
                    cmd += ["password", password]

            result = subprocess.run(cmd, capture_output=True, text=True, timeout=45)
            if result.returncode == 0:
                note = " (le hotspot a ete arrete)" if stops_hotspot else ""
                return {"status": "success", "message": f"Connecte a {ssid} sur {device}{note}",
                        "device": device}
            return {"status": "error", "message": _explain_nmcli_failure(result, ssid, device)}
        return await asyncio.get_event_loop().run_in_executor(None, _connect)
    except subprocess.TimeoutExpired:
        return {"status": "error", "message": f"Delai depasse en se connectant a {ssid}"}
    except Exception as e:
        return {"status": "error", "message": str(e)}


@router.get("/wifi/saved")
async def wifi_saved():
    """SSIDs that have a saved client profile.

    Returns SSIDs rather than profile names: the page compares them with scanned SSIDs, and
    the two differ -- "netplan-wlan0-SMS-3.0" is the profile for SSID "SMS-3.0", which the old
    name-based list never marked as saved.
    """
    try:
        def _saved():
            return sorted({p["ssid"] for p in _nm_saved_client_profiles() if p["ssid"]})
        saved = await asyncio.get_event_loop().run_in_executor(None, _saved)
        return {"saved": saved}
    except Exception:
        return {"saved": []}


@router.get("/ethernet/status")
async def ethernet_status():
    """Get Ethernet connection status."""
    try:
        def _get():
            import psutil
            addrs = psutil.net_if_addrs()
            connected = False
            ip = ""
            for iface_name in ["eth0", "enp0s25", "eno1"]:
                if iface_name in addrs:
                    for a in addrs[iface_name]:
                        if a.family.name == "AF_INET" and not a.address.startswith("127."):
                            connected = True
                            ip = a.address
                            break
                if connected:
                    break
            return {"connected": connected, "ipLocal": ip}
        data = await asyncio.get_event_loop().run_in_executor(None, _get)
        return data
    except Exception:
        return {"connected": False, "ipLocal": ""}


# ── USB Modem ────────────────────────────────────────────────────────

@router.get("/usb-modem/status")
async def usb_modem_status():
    """Get USB modem/cellular connection status."""
    try:
        def _get():
            import psutil
            addrs = psutil.net_if_addrs()
            connected = False
            ip = ""
            interface = ""
            modem_type = "USB Modem"
            
            # Check for common USB modem interfaces
            prefixes = ["usb", "wwan", "ppp", "bnep", "cdc", "enx"]
            for iface_name in addrs.keys():
                if any(iface_name.startswith(p) for p in prefixes):
                    for a in addrs[iface_name]:
                        if a.family.name == "AF_INET" and not a.address.startswith("127."):
                            connected = True
                            ip = a.address
                            interface = iface_name
                            # Detect modem type from interface name
                            if "wwan" in iface_name:
                                modem_type = "4G/LTE Modem"
                            elif "ppp" in iface_name:
                                modem_type = "PPP Modem"
                            break
                    if connected:
                        break
            
            return {
                "connected": connected,
                "ipLocal": ip,
                "interface": interface,
                "type": modem_type,
            }
        data = await asyncio.get_event_loop().run_in_executor(None, _get)
        return data
    except Exception:
        return {"connected": False, "ipLocal": "", "interface": "", "type": "USB Modem"}


# ── WiFi Hotspot (AP Mode) ───────────────────────────────────────────

@router.get("/hotspot/status")
async def hotspot_status():
    """Get WiFi hotspot (AP) status."""
    try:
        def _get():
            active = False
            ssid = ""
            interface = ""
            clients = 0
            
            # Method 1: Check nmcli for active Hotspot connection
            try:
                conn_check = subprocess.run(
                    ["nmcli", "-t", "-f", "NAME,TYPE,DEVICE", "connection", "show", "--active"],
                    capture_output=True, text=True, timeout=5
                )
                for line in conn_check.stdout.strip().split('\n'):
                    if line and "802-11-wireless" in line:
                        parts = line.split(':')
                        if len(parts) >= 3:
                            conn_name = parts[0]
                            # Check if this is a hotspot by checking interface mode
                            iface = parts[2] if len(parts) > 2 else ""
                            if iface:
                                iw_check = subprocess.run(
                                    ["iw", "dev", iface, "info"],
                                    capture_output=True, text=True, timeout=5
                                )
                                if "type AP" in iw_check.stdout:
                                    active = True
                                    interface = iface
                                    # Extract SSID from iw output
                                    for iw_line in iw_check.stdout.split('\n'):
                                        if 'ssid' in iw_line.lower():
                                            ssid = iw_line.split()[-1] if iw_line.split() else ""
                                    break
            except Exception:
                pass
            
            # Method 2: Check hostapd service (fallback)
            if not active:
                result = subprocess.run(
                    ["systemctl", "is-active", "hostapd"],
                    capture_output=True, text=True, timeout=5
                )
                if result.stdout.strip() == "active":
                    active = True
                    # Try to read hostapd.conf for SSID
                    try:
                        with open("/etc/hostapd/hostapd.conf", "r") as f:
                            for line in f:
                                if line.startswith("ssid="):
                                    ssid = line.strip().split("=", 1)[1]
                                elif line.startswith("interface="):
                                    interface = line.strip().split("=", 1)[1]
                    except Exception:
                        pass
            
            # Count connected clients
            if active and interface:
                try:
                    # Try iw station dump for client count
                    result = subprocess.run(
                        ["iw", "dev", interface, "station", "dump"],
                        capture_output=True, text=True, timeout=5
                    )
                    if result.returncode == 0:
                        clients = result.stdout.count("Station")
                except Exception:
                    pass
            
            return {
                "active": active,
                "ssid": ssid,
                "interface": interface,
                "clients": clients,
            }
        data = await asyncio.get_event_loop().run_in_executor(None, _get)
        return data
    except Exception:
        return {"active": False, "ssid": "", "interface": "", "clients": 0}


@router.post("/hotspot/start")
async def hotspot_start(body: dict = None):
    """Start WiFi hotspot using hostapd."""
    ssid = (body or {}).get("ssid") or _auto_hotspot_ssid()
    password = (body or {}).get("password") or ""
    # "theia1234" was this file's old hardcoded default and is published in the public repo,
    # so it is a burned passphrase: ignore it wherever it still comes from (an older cached
    # frontend build, a script) and fall back to the stored one rather than opening an AP
    # anyone who read the repo can join.
    if password == "theia1234":
        print("[THEIA] Hotspot: ignoring the public default passphrase, using the stored one", flush=True)
        password = ""
    if not password:
        password = _get_or_create_hotspot_password()
    if not valid_ssid(ssid):
        return {"status": "error", "message": "SSID invalide (1-32 caracteres, sans retour a la ligne)"}
    if not valid_wpa_passphrase(password):
        return {"status": "error", "message": "Mot de passe WiFi invalide (8 a 63 caracteres ASCII)"}
    try:
        data = await asyncio.get_event_loop().run_in_executor(None, start_hotspot_blocking, ssid, password)
        return data
    except Exception as e:
        print(f"[THEIA] Hotspot: exception during start: {e}", flush=True)
        return {"status": "error", "message": str(e)}


HOTSPOT_PASSWORD_FILE = os.path.join(DATA_DIR, "hotspot_password.txt")


def _get_or_create_hotspot_password() -> str:
    """Random WPA2 passphrase, persisted so it stays stable across restarts.
    Never a hardcoded default: this file's source is public, a fixed password would be too."""
    try:
        if os.path.isfile(HOTSPOT_PASSWORD_FILE):
            pw = open(HOTSPOT_PASSWORD_FILE).read().strip()
            if valid_wpa_passphrase(pw):
                return pw
    except OSError:
        pass
    import secrets
    pw = secrets.token_urlsafe(9)
    try:
        _write_hotspot_password(pw)
    except OSError:
        pass
    return pw


def _write_hotspot_password(pw: str) -> None:
    """Write the passphrase 0600. The mode passed to os.open only applies when the file is
    created, so chmod as well: a file left over from an earlier version (or an earlier umask)
    would otherwise keep its old, possibly world-readable, permissions forever."""
    os.makedirs(os.path.dirname(HOTSPOT_PASSWORD_FILE), exist_ok=True)
    fd = os.open(HOTSPOT_PASSWORD_FILE, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(pw)
    try:
        os.chmod(HOTSPOT_PASSWORD_FILE, 0o600)
    except OSError:
        pass


def _auto_hotspot_ssid() -> str:
    """SSID the boot-time watchdog will use -- same default as the manual start."""
    return os.getenv("THEIA_AUTO_HOTSPOT_SSID", "THEIA")


@router.get("/hotspot/credentials")
async def hotspot_credentials():
    """SSID + passphrase shared by the manual button and the boot-time auto-hotspot.
    The whole point is to read this BEFORE losing connectivity: once the hub is offline the
    hotspot is the way back in, and a passphrase only readable by SSH-ing into that same
    offline hub is useless. Admin-only (the /api/config prefix is)."""
    return {"ssid": _auto_hotspot_ssid(), "password": _get_or_create_hotspot_password()}


@router.post("/hotspot/credentials")
async def set_hotspot_credentials(body: dict):
    """Replace the generated passphrase with one you can actually remember on site.
    Stored in the same file the auto-hotspot reads, so both paths stay in sync."""
    password = (body or {}).get("password", "")
    if not valid_wpa_passphrase(password):
        return {"status": "error", "message": "Mot de passe WiFi invalide (8 a 63 caracteres ASCII)"}
    try:
        _write_hotspot_password(password)
    except OSError as e:
        return {"status": "error", "message": f"Ecriture impossible: {e}"}
    return {"status": "success", "message": "Mot de passe hotspot enregistre"}


def start_hotspot_blocking(ssid: str, password: str) -> dict:
    """Blocking hostapd/nmcli hotspot start. Run this in an executor -- it shells out
    repeatedly and can take several seconds. Shared by the /hotspot/start route and the
    boot-time auto-hotspot watchdog (backend/services/hotspot_watchdog.py)."""
    # Use AP-capable interface instead of just any WiFi interface
    iface = _get_ap_capable_interface()
    print(f"[THEIA] Hotspot: starting on interface {iface}", flush=True)
    if not iface:
        return {"status": "error", "message": "Aucune interface WiFi trouvee"}

    # Check if hostapd is installed
    hostapd_check = subprocess.run(["which", "hostapd"], capture_output=True, timeout=5)
    if hostapd_check.returncode != 0:
        return {"status": "error", "message": "hostapd n'est pas installe. Installez avec: sudo apt install hostapd"}

    # Step 0: Set regulatory domain for proper WiFi transmission
    subprocess.run(["sudo", "iw", "reg", "set", "FR"], capture_output=True, timeout=5)
    time.sleep(0.5)

    # Step 1: Disconnect and clean up
    print(f"[THEIA] Hotspot: disconnecting {iface} and killing existing processes", flush=True)
    subprocess.run(["sudo", "nmcli", "device", "disconnect", iface], capture_output=True, timeout=10)
    time.sleep(0.5)
    subprocess.run(["sudo", "pkill", "-f", "create_ap"], capture_output=True, timeout=5)
    subprocess.run(["sudo", "pkill", "hostapd"], capture_output=True, timeout=5)
    subprocess.run(["sudo", "pkill", "dnsmasq"], capture_output=True, timeout=5)
    time.sleep(1)

    # Step 2: Try nmcli hotspot with explicit band/channel for better compatibility
    print(f"[THEIA] Hotspot: trying nmcli hotspot on {iface}", flush=True)
    # Use band=bg (2.4GHz) and channel 6 for maximum compatibility
    result = subprocess.run(
        ["sudo", "nmcli", "device", "wifi", "hotspot", "ifname", iface, "ssid", ssid, "password", password, "band", "bg", "channel", "6"],
        capture_output=True, text=True, timeout=30
    )
    print(f"[THEIA] Hotspot: nmcli returned {result.returncode}, stdout={result.stdout[:200] if result.stdout else ''}, stderr={result.stderr[:200] if result.stderr else ''}", flush=True)
    if result.returncode == 0:
        time.sleep(3)  # Give more time for AP to initialize
        # Verify hotspot is actually running and visible
        conn_check = subprocess.run(
            ["nmcli", "-t", "-f", "NAME,TYPE", "connection", "show", "--active"],
            capture_output=True, text=True, timeout=5
        )
        print(f"[THEIA] Hotspot: active connections: {conn_check.stdout}", flush=True)

        # Check interface mode with iw
        iw_check = subprocess.run(
            ["iw", "dev", iface, "info"],
            capture_output=True, text=True, timeout=5
        )
        print(f"[THEIA] Hotspot: iw info: {iw_check.stdout}", flush=True)
        is_ap_mode = "type AP" in iw_check.stdout

        # Check if the SSID or "Hotspot" appears in active wireless connections
        if (ssid in conn_check.stdout or "Hotspot" in conn_check.stdout) and "802-11-wireless" in conn_check.stdout:
            if is_ap_mode:
                return {"status": "success", "message": f"Hotspot '{ssid}' demarre sur {iface} (nmcli)"}
            else:
                print(f"[THEIA] Hotspot: WARNING - connection active but interface not in AP mode", flush=True)
                # Try to continue anyway, maybe it will work
                return {"status": "warning", "message": f"Hotspot '{ssid}' cree mais mode AP non confirme sur {iface}"}

        # nmcli said OK but hotspot not actually running, continue to fallback
        print(f"[THEIA] Hotspot: nmcli returned 0 but no Hotspot connection active, trying hostapd", flush=True)

    # Step 3: Configure interface
    print(f"[THEIA] Hotspot: configuring interface {iface} for AP mode", flush=True)
    subprocess.run(["sudo", "ip", "link", "set", iface, "down"], capture_output=True, timeout=5)
    time.sleep(0.5)
    subprocess.run(["sudo", "ip", "addr", "flush", "dev", iface], capture_output=True, timeout=5)
    subprocess.run(["sudo", "ip", "addr", "add", "192.168.4.1/24", "dev", iface], capture_output=True, timeout=5)
    subprocess.run(["sudo", "ip", "link", "set", iface, "up"], capture_output=True, timeout=5)
    time.sleep(1)

    # Step 4: Start dnsmasq first (before hostapd, for DHCP)
    dnsmasq_conf = f"""interface={iface}
dhcp-range=192.168.4.2,192.168.4.254,255.255.255.0,24h
no-resolv
bind-interfaces
"""
    dnsmasq_path = "/tmp/theia_dnsmasq.conf"
    with open(dnsmasq_path, "w") as f:
        f.write(dnsmasq_conf)

    dnsmasq_result = subprocess.run(
        ["sudo", "dnsmasq", "-C", dnsmasq_path],
        capture_output=True, text=True, timeout=5
    )
    print(f"[THEIA] Hotspot: dnsmasq returned {dnsmasq_result.returncode}", flush=True)
    time.sleep(1)

    # Step 5: Try hostapd with multiple drivers
    drivers = ["nl80211", "rtl871xdrv", "wext"]
    hostapd_started = False
    last_error = ""

    for driver in drivers:
        hostapd_conf = f"""interface={iface}
driver={driver}
ssid={ssid}
hw_mode=g
channel=6
wmm_enabled=0
macaddr_acl=0
auth_algs=1
ignore_broadcast_ssid=0
wpa=2
wpa_passphrase={password}
wpa_key_mgmt=WPA-PSK
rsn_pairwise=CCMP
"""
        conf_path = f"/tmp/theia_hostapd_{driver}.conf"
        # Holds the WiFi passphrase: owner-only (hostapd is started through sudo, i.e. root)
        fd = os.open(conf_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(hostapd_conf)

        # Start hostapd in background (-B flag)
        print(f"[THEIA] Hotspot: trying hostapd with driver {driver}", flush=True)
        hostapd_result = subprocess.run(
            ["sudo", "hostapd", "-B", conf_path],
            capture_output=True, text=True, timeout=10
        )
        print(f"[THEIA] Hotspot: hostapd {driver} returned {hostapd_result.returncode}, stderr={hostapd_result.stderr[:300] if hostapd_result.stderr else ''}", flush=True)

        time.sleep(1)

        # Check if hostapd is running (look for any hostapd process, not just the config file)
        ps_check = subprocess.run(
            ["pgrep", "-a", "hostapd"],
            capture_output=True, text=True, timeout=5
        )

        if ps_check.returncode == 0 and "hostapd" in ps_check.stdout:
            hostapd_started = True
            print(f"[THEIA] Hotspot: hostapd started with driver {driver}", flush=True)
            break
        else:
            last_error = hostapd_result.stderr.strip() or hostapd_result.stdout.strip() or f"Driver {driver} failed"
            print(f"[THEIA] Hotspot: driver {driver} failed - {last_error}", flush=True)
            subprocess.run(["sudo", "pkill", "hostapd"], capture_output=True, timeout=5)

    if hostapd_started:
        return {"status": "success", "message": f"Hotspot '{ssid}' demarre sur {iface} (192.168.4.1)"}
    else:
        # Even if hostapd failed, dnsmasq is running and interface is configured
        # Return partial success or error depending on dnsmasq
        if dnsmasq_result.returncode == 0:
            return {"status": "warning", "message": f"DHCP demarre ({iface} @ 192.168.4.1) mais hostapd echoue. Erreur: {last_error}"}
        else:
            return {"status": "error", "message": f"Echec hotspot et DHCP. Hostapd: {last_error}"}


@router.post("/hotspot/stop")
async def hotspot_stop():
    """Stop WiFi hotspot."""
    try:
        def _stop():
            stopped = False
            
            # Try nmcli first
            result = subprocess.run(
                ["nmcli", "-t", "-f", "NAME,TYPE", "connection", "show", "--active"],
                capture_output=True, text=True, timeout=5
            )
            for line in result.stdout.strip().split("\n"):
                if ":802-11-wireless" in line and ("Hotspot" in line or "hotspot" in line.lower()):
                    hotspot_name = line.split(":")[0]
                    subprocess.run(
                        ["sudo", "nmcli", "connection", "down", hotspot_name],
                        capture_output=True, text=True, timeout=10
                    )
                    stopped = True
                    break
            
            # Kill create_ap if running
            result = subprocess.run(["sudo", "pkill", "-f", "create_ap"], timeout=5)
            if result.returncode == 0:
                stopped = True
            
            # Kill hostapd if running
            result = subprocess.run(["sudo", "pkill", "hostapd"], timeout=5)
            if result.returncode == 0:
                stopped = True
            
            # Restore WiFi interface to managed mode
            iface = _get_wifi_interface()
            if iface:
                subprocess.run(["sudo", "ip", "addr", "flush", "dev", iface], timeout=5)
                subprocess.run(["sudo", "ip", "link", "set", iface, "up"], timeout=5)
                # Try to reconnect to previous network
                subprocess.run(["sudo", "wpa_cli", "-i", iface, "reconnect"], timeout=5)
            
            return {"status": "success", "message": "Hotspot arrete" if stopped else "Aucun hotspot actif"}
        data = await asyncio.get_event_loop().run_in_executor(None, _stop)
        return data
    except Exception as e:
        return {"status": "error", "message": str(e)}


# ── Network Interfaces List ───────────────────────────────────��──────

@router.get("/network/interfaces")
async def network_interfaces():
    """List all network interfaces with their status."""
    try:
        def _get():
            import psutil
            addrs = psutil.net_if_addrs()
            stats = psutil.net_if_stats()
            interfaces = []
            
            for iface, addr_list in addrs.items():
                if iface == "lo":
                    continue
                
                iface_info = {
                    "name": iface,
                    "type": "unknown",
                    "up": stats.get(iface, type('', (), {'isup': False})).isup,
                    "ip": "",
                    "mac": "",
                }
                
                # Determine type
                if iface.startswith(("wlan", "wlp")):
                    iface_info["type"] = "wifi"
                elif iface.startswith(("eth", "enp", "eno")):
                    iface_info["type"] = "ethernet"
                elif iface.startswith(("usb", "wwan", "ppp", "cdc", "enx")):
                    iface_info["type"] = "usb_modem"
                elif iface.startswith("tailscale"):
                    iface_info["type"] = "vpn"
                
                for addr in addr_list:
                    if addr.family.name == "AF_INET" and not addr.address.startswith("127."):
                        iface_info["ip"] = addr.address
                    elif addr.family.name == "AF_PACKET":
                        iface_info["mac"] = addr.address
                
                interfaces.append(iface_info)
            
            return {"interfaces": interfaces}
        data = await asyncio.get_event_loop().run_in_executor(None, _get)
        return data
    except Exception:
        return {"interfaces": []}


# ── Tailscale ─────────────────────────────────────────────────────

@router.get("/tailscale/status")
async def tailscale_status():
    """Get Tailscale VPN status."""
    try:
        def _get():
            import json as _json
            # Check if installed
            which = subprocess.run(["which", "tailscale"], capture_output=True, text=True, timeout=3)
            if which.returncode != 0:
                return {"installed": False, "running": False, "online": False}

            result = subprocess.run(
                ["tailscale", "status", "--json"],
                capture_output=True, text=True, timeout=5
            )
            if result.returncode != 0:
                return {"installed": True, "running": False, "online": False}

            data = _json.loads(result.stdout)
            self_node = data.get("Self", {})
            peers = []
            for _, peer in data.get("Peer", {}).items():
                peers.append({
                    "id": peer.get("ID", ""),
                    "hostname": peer.get("HostName", ""),
                    "ip": peer.get("TailscaleIPs", [""])[0] if peer.get("TailscaleIPs") else "",
                    "os": peer.get("OS", ""),
                    "online": peer.get("Online", False),
                    "exitNodeOption": peer.get("ExitNodeOption", False),
                    "isExitNode": peer.get("ExitNode", False),
                    "rxBytes": peer.get("RxBytes", 0),
                    "txBytes": peer.get("TxBytes", 0),
                })

            return {
                "installed": True,
                "running": True,
                "online": self_node.get("Online", False),
                "tailscaleIp": self_node.get("TailscaleIPs", [""])[0] if self_node.get("TailscaleIPs") else "",
                "hostname": self_node.get("HostName", ""),
                "magicDns": self_node.get("DNSName", ""),
                "version": data.get("Version", ""),
                "exitNode": bool(data.get("ExitNodeStatus")),
                "authUrl": data.get("AuthURL", ""),
                "peers": peers,
            }
        data = await asyncio.get_event_loop().run_in_executor(None, _get)
        return data
    except Exception as e:
        return {"installed": False, "running": False, "online": False, "error": str(e)}


@router.post("/tailscale/up")
async def tailscale_up():
    """Start Tailscale."""
    try:
        def _up():
            result = subprocess.run(
                ["sudo", "tailscale", "up"],
                capture_output=True, text=True, timeout=15
            )
            if "https://" in result.stderr:
                url = [w for w in result.stderr.split() if w.startswith("https://")]
                return {"status": "auth_needed", "authUrl": url[0] if url else "", "message": "Authentification requise"}
            if result.returncode == 0:
                return {"status": "success", "message": "Tailscale connecte"}
            return {"status": "error", "message": result.stderr.strip()}
        data = await asyncio.get_event_loop().run_in_executor(None, _up)
        return data
    except Exception as e:
        return {"status": "error", "message": str(e)}


@router.post("/tailscale/down")
async def tailscale_down():
    """Stop Tailscale."""
    try:
        result = await asyncio.get_event_loop().run_in_executor(
            None, lambda: subprocess.run(["sudo", "tailscale", "down"], capture_output=True, text=True, timeout=10)
        )
        return {"status": "success" if result.returncode == 0 else "error",
                "message": "Tailscale deconnecte" if result.returncode == 0 else result.stderr.strip()}
    except Exception as e:
        return {"status": "error", "message": str(e)}


@router.post("/tailscale/logout")
async def tailscale_logout():
    """Logout Tailscale."""
    try:
        result = await asyncio.get_event_loop().run_in_executor(
            None, lambda: subprocess.run(["sudo", "tailscale", "logout"], capture_output=True, text=True, timeout=10)
        )
        return {"status": "success" if result.returncode == 0 else "error",
                "message": "Tailscale deconnecte et deauthentifie" if result.returncode == 0 else result.stderr.strip()}
    except Exception as e:
        return {"status": "error", "message": str(e)}


@router.post("/tailscale/exit-node")
async def tailscale_exit_node(body: dict):
    """Set/unset exit node."""
    ip = body.get("ip", "")
    if ip and not valid_host(ip):
        return {"status": "error", "message": "Adresse d'exit node invalide"}
    try:
        cmd = ["sudo", "tailscale", "set"]
        if ip:
            cmd += ["--exit-node", ip]
        else:
            cmd += ["--exit-node="]
        result = await asyncio.get_event_loop().run_in_executor(
            None, lambda: subprocess.run(cmd, capture_output=True, text=True, timeout=10)
        )
        return {"status": "success" if result.returncode == 0 else "error",
                "message": f"Exit node {'active' if ip else 'desactive'}" if result.returncode == 0 else result.stderr.strip()}
    except Exception as e:
        return {"status": "error", "message": str(e)}


# ── Backups ───────────────────────────────────────────────────────

BACKUP_DIR = os.getenv("THEIA_BACKUP_DIR", "/opt/theia/backups")


@router.get("/backups")
async def list_backups_endpoint():
    """List backup files."""
    try:
        os.makedirs(BACKUP_DIR, exist_ok=True)
        files = sorted(glob.glob(os.path.join(BACKUP_DIR, "*.tar.gz")), reverse=True)
        backups = []
        for f in files:
            stat = os.stat(f)
            backups.append({
                "filename": os.path.basename(f),
                "size": stat.st_size,
                "date": datetime.fromtimestamp(stat.st_mtime).isoformat(),
            })
        return {"backups": backups}
    except Exception:
        return {"backups": []}


@router.post("/backups")
async def create_backup():
    """Create a backup of the data directory."""
    try:
        os.makedirs(BACKUP_DIR, exist_ok=True)
        ts = datetime.now().strftime("%Y%m%d_%H%M%S")
        filename = f"theia_backup_{ts}.tar.gz"
        filepath = os.path.join(BACKUP_DIR, filename)

        # Fold the write-ahead log into the database first. The API keeps the DB open in WAL
        # mode, so tar would otherwise archive theia.db together with a separate -wal that is
        # mid-transaction: recoverable in most cases, but not something to bet a mission
        # history on. After a TRUNCATE checkpoint the main file is self-contained.
        try:
            db = await get_db()
            await db.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        except Exception as e:
            logger.warning("Backup: WAL checkpoint failed (%s), archiving anyway", e)

        def _create():
            subprocess.run(
                ["tar", "-czf", filepath, "-C", os.path.dirname(DATA_DIR), os.path.basename(DATA_DIR)],
                check=True, timeout=120
            )
        await asyncio.get_event_loop().run_in_executor(None, _create)
        size = os.path.getsize(filepath) if os.path.exists(filepath) else 0
        return {
            "status": "success",
            "filename": filename,
            "size": size,
            # A backup that only exists on the card it is meant to protect is not a backup.
            "message": f"Sauvegarde creee: {filename}. Telechargez-la hors du Raspberry.",
        }
    except Exception as e:
        return {"status": "error", "message": str(e)}


@router.get("/backups/download/{filename}")
async def download_backup(filename: str):
    """
    Send a backup file to the browser.

    Without this the archive only ever existed in /opt/theia/backups -- on the very SD card
    it is meant to protect. The only way off the hub was scp, which needs a terminal and SSH
    access the operator may not have in the field.
    """
    if not valid_backup_filename(filename):
        return JSONResponse({"status": "error", "message": "Nom de sauvegarde invalide"}, status_code=400)
    filepath = os.path.join(BACKUP_DIR, filename)
    # valid_backup_filename already refuses separators and traversal; this is the belt to
    # that pair of braces, in case the validator is ever loosened.
    if not is_within(BACKUP_DIR, filepath) or not os.path.isfile(filepath):
        return JSONResponse({"status": "error", "message": "Sauvegarde introuvable"}, status_code=404)
    return FileResponse(filepath, media_type="application/gzip", filename=filename)


MAX_BACKUP_UPLOAD = 500 * 1024 * 1024  # a data dir with plans and firmware, with room to spare


@router.post("/backups/upload")
async def upload_backup(file: UploadFile = File(...)):
    """
    Take a backup archive back in from the operator's machine.

    Restore could only ever read files already sitting in /opt/theia/backups, which is no
    use in the one case that matters: the card died, the hub was rebuilt from scratch, and
    the only copy is the one that was downloaded to a laptop.
    """
    name = os.path.basename(file.filename or "")
    if not valid_backup_filename(name):
        return JSONResponse(
            {"status": "error", "message": "Nom invalide : attendu theia_backup_AAAAMMJJ_HHMMSS.tar.gz"},
            status_code=400,
        )
    dest = os.path.join(BACKUP_DIR, name)
    if not is_within(BACKUP_DIR, dest):
        return JSONResponse({"status": "error", "message": "Chemin invalide"}, status_code=400)
    try:
        os.makedirs(BACKUP_DIR, exist_ok=True)
        written = 0
        # Streamed and capped: an unbounded upload onto the hub's own card is how you fill
        # the disk that holds the database.
        with open(dest, "wb") as out:
            while chunk := await file.read(1024 * 1024):
                written += len(chunk)
                if written > MAX_BACKUP_UPLOAD:
                    out.close()
                    os.remove(dest)
                    return JSONResponse(
                        {"status": "error", "message": "Fichier trop volumineux (500 Mo max)"},
                        status_code=413,
                    )
                out.write(chunk)
        # Refuse anything that is not actually a readable archive, before it can be restored.
        check = subprocess.run(["tar", "-tzf", dest], capture_output=True, timeout=60)
        if check.returncode != 0:
            os.remove(dest)
            return JSONResponse(
                {"status": "error", "message": "Archive illisible ou corrompue"}, status_code=400
            )
        return {"status": "success", "filename": name, "size": written, "message": f"{name} importee"}
    except Exception as e:
        logger.warning("Backup upload failed: %s", e)
        return JSONResponse({"status": "error", "message": str(e)}, status_code=500)


@router.post("/backups/restore")
async def restore_backup(body: dict):
    """Restore a backup."""
    filename = body.get("filename", "")
    if not valid_backup_filename(filename):
        return {"status": "error", "message": "Nom de sauvegarde invalide"}
    filepath = os.path.join(BACKUP_DIR, filename)
    if not os.path.exists(filepath):
        return {"status": "error", "message": "Sauvegarde introuvable"}
    parent = os.path.dirname(DATA_DIR)
    staging = os.path.join(parent, ".restore_tmp")
    previous = f"{DATA_DIR}.before_restore"
    try:
        # 1. Unpack somewhere harmless first. Extracting straight over DATA_DIR rewrote
        #    theia.db underneath the connection the API still had open, with a -wal left
        #    describing the old file -- a reliable way to corrupt the database you are trying
        #    to recover. It also half-applied a truncated archive, with no way back.
        def _extract():
            shutil.rmtree(staging, ignore_errors=True)
            os.makedirs(staging, exist_ok=True)
            subprocess.run(["tar", "-xzf", filepath, "-C", staging], check=True, timeout=180)
        await asyncio.get_event_loop().run_in_executor(None, _extract)

        unpacked = os.path.join(staging, os.path.basename(DATA_DIR))
        if not os.path.isfile(os.path.join(unpacked, "theia.db")):
            shutil.rmtree(staging, ignore_errors=True)
            return {"status": "error", "message": "Archive invalide : theia.db absent"}

        # 2. Let go of the database before its file moves. get_db() reopens on next use.
        await close_db()

        # 3. Swap, keeping the current data one move away in case the archive is bad.
        def _swap():
            shutil.rmtree(previous, ignore_errors=True)
            if os.path.exists(DATA_DIR):
                os.rename(DATA_DIR, previous)
            os.rename(unpacked, DATA_DIR)
            shutil.rmtree(staging, ignore_errors=True)
        await asyncio.get_event_loop().run_in_executor(None, _swap)

        logger.info("Backup %s restored; previous data kept at %s", filename, previous)
        return {
            "status": "success",
            "message": f"Sauvegarde {filename} restauree. Redemarrez les services pour que tout reparte du bon pied.",
            "previous_data": previous,
        }
    except Exception as e:
        shutil.rmtree(staging, ignore_errors=True)
        logger.warning("Restore of %s failed: %s", filename, e)
        return {"status": "error", "message": f"Restauration echouee : {e}"}


@router.delete("/backups/{filename}")
async def delete_backup(filename: str):
    """Delete a backup file."""
    if not valid_backup_filename(filename):
        return {"status": "error", "message": "Nom de sauvegarde invalide"}
    filepath = os.path.join(BACKUP_DIR, filename)
    if os.path.exists(filepath):
        os.remove(filepath)
        return {"status": "success", "message": f"Sauvegarde {filename} supprimee"}
    return {"status": "error", "message": "Fichier introuvable"}


# ── Git Branches ──────────────────────────────────────────────────

@router.get("/git/branches")
async def git_branches():
    """List git branches."""
    try:
        repo_dir = os.getenv("THEIA_REPO", os.path.expanduser("~/theia"))

        def _branches():
            # Fetch
            subprocess.run(["git", "fetch", "--quiet"], capture_output=True, text=True, cwd=repo_dir, timeout=15)
            # Current branch
            current = subprocess.run(
                ["git", "rev-parse", "--abbrev-ref", "HEAD"],
                capture_output=True, text=True, cwd=repo_dir
            ).stdout.strip()
            # All branches (remote)
            result = subprocess.run(
                ["git", "branch", "-r", "--format=%(refname:short)"],
                capture_output=True, text=True, cwd=repo_dir
            )
            branches = []
            for line in result.stdout.strip().split("\n"):
                b = line.strip().replace("origin/", "")
                if b and b != "HEAD" and b not in branches:
                    branches.append(b)
            # Make sure current is in list
            if current and current not in branches:
                branches.insert(0, current)
            return {"current": current, "branches": sorted(branches)}

        data = await asyncio.get_event_loop().run_in_executor(None, _branches)
        return data
    except Exception as e:
        return {"current": "main", "branches": ["main"], "error": str(e)}


@router.post("/git/fetch")
async def git_fetch(body: dict = None):
    """Fetch latest commits from remote for a given branch."""
    branch = (body or {}).get("branch", "")
    if branch and not valid_git_ref(branch):
        return JSONResponse(status_code=400, content={"status": "error", "message": "Nom de branche invalide"})
    try:
        repo_dir = os.getenv("THEIA_REPO", os.path.expanduser("~/theia"))

        def _fetch():
            # git fetch origin
            cmd = ["git", "fetch", "--quiet", "origin"]
            if branch:
                cmd.append(branch)
            subprocess.run(cmd, capture_output=True, text=True, cwd=repo_dir, timeout=30)
            return {"status": "success", "message": f"Fetched origin{(' ' + branch) if branch else ''}"}

        data = await asyncio.get_event_loop().run_in_executor(None, _fetch)
        return data
    except Exception as e:
        return JSONResponse(status_code=500, content={"status": "error", "message": str(e)})


# ── Update from the admin page: install.sh runs in its own systemd unit ──────
#
# install.sh restarts theia-api near its end. Started as a child of this process it sat in
# this service's cgroup, so that restart killed it: verify_install never ran and nothing could
# say how the update ended. In a transient unit it outlives the restart, logs to a file and
# leaves its exit code behind; the page reads both through /git/update/status once the API is
# back.
UPDATE_UNIT = "theia-update"
UPDATE_LOG_DIR = os.getenv("THEIA_LOG_DIR", os.path.join(os.path.dirname(DATA_DIR.rstrip("/")), "logs"))
UPDATE_LOG = os.path.join(UPDATE_LOG_DIR, "update.log")
UPDATE_STATUS = os.path.join(UPDATE_LOG_DIR, "update.status")


def _update_unit_active() -> bool:
    try:
        r = subprocess.run(
            ["systemctl", "is-active", "--quiet", f"{UPDATE_UNIT}.service"],
            capture_output=True, timeout=5,
        )
        return r.returncode == 0
    except Exception:
        return False


def _update_exit_code():
    """Exit code install.sh ended with, or None while it has not ended."""
    try:
        with open(UPDATE_STATUS) as f:
            return int(f.read().strip())
    except (OSError, ValueError):
        return None


def _read_update_log(pos: int = 0):
    """Complete lines of the update log from byte offset pos. Returns (lines, new_pos)."""
    try:
        with open(UPDATE_LOG, "rb") as f:
            f.seek(pos)
            chunk = f.read()
    except OSError:
        return [], pos
    end = chunk.rfind(b"\n")
    if end < 0:
        return [], pos
    text = chunk[:end].decode("utf-8", "replace").replace("\r", "\n")
    return [ln.rstrip() for ln in text.split("\n") if ln.strip()], pos + end + 1


def _start_update_unit(repo_dir: str) -> str:
    """Start install.sh in a transient systemd unit. Returns "" when started, else the error."""
    import getpass
    import shlex

    if _update_unit_active():
        return "Une mise a jour est deja en cours"
    try:
        os.makedirs(UPDATE_LOG_DIR, exist_ok=True)
        for path in (UPDATE_LOG, UPDATE_STATUS):
            if os.path.exists(path):
                os.remove(path)
    except OSError as e:
        return f"Impossible de preparer le journal de mise a jour: {e}"

    script = (
        f"bash install.sh >> {shlex.quote(UPDATE_LOG)} 2>&1; "
        f"echo $? > {shlex.quote(UPDATE_STATUS)}"
    )
    cmd = [
        "sudo", "systemd-run", f"--unit={UPDATE_UNIT}", "--collect", "--quiet",
        # install.sh takes the service user from SUDO_USER, which a systemd unit does not have
        f"--setenv=SUDO_USER={getpass.getuser()}",
        "--setenv=HOME=/root", "--setenv=TERM=dumb", "--setenv=DEBIAN_FRONTEND=noninteractive",
        "-p", f"WorkingDirectory={repo_dir}",
        "/bin/bash", "-c", script,
    ]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
    except Exception as e:
        return f"Impossible de lancer install.sh: {e}"
    if r.returncode != 0:
        return f"Impossible de lancer install.sh: {(r.stderr or r.stdout).strip()[:300]}"
    return ""


@router.get("/git/update/status")
async def git_update_status():
    """How the update started from the page is going, or how it ended.
    state: idle (never run), running, success, error. An update that stopped without leaving
    an exit code (unit killed, power cut) reads as error with exit_code null."""
    def _status():
        code = _update_exit_code()
        lines, _ = _read_update_log(0)
        if code is not None:
            state = "success" if code == 0 else "error"
        elif _update_unit_active():
            state = "running"
        elif os.path.exists(UPDATE_LOG):
            state = "error"
        else:
            state = "idle"
        return {"state": state, "exit_code": code, "log": lines[-40:]}

    return await asyncio.get_event_loop().run_in_executor(None, _status)


@router.post("/git/update")
async def git_update(body: dict = None):
    """Update from git with SSE streaming progress.
    Runs: git stash -> git pull -> install.sh in its own systemd unit (which restarts the
    services itself). The stream is cut by that restart; /git/update/status has the outcome.
    """
    from fastapi.responses import StreamingResponse
    import queue as _queue

    branch = (body or {}).get("branch", "")
    if branch and not valid_git_ref(branch):
        return JSONResponse(status_code=400, content={"status": "error", "message": "Nom de branche invalide"})
    repo_dir = os.getenv("THEIA_REPO", os.path.expanduser("~/theia"))

    msg_queue: _queue.Queue = _queue.Queue()

    def _run_update():
        """Execute the full update in a background thread, pushing SSE messages."""
        def send(step: str, detail: str = "", status: str = "running"):
            msg_queue.put(json.dumps({"step": step, "detail": detail, "status": status}))

        if not UPDATE_LOCK.acquire(blocking=False):
            send("FINISHED", "Une mise a jour est deja en cours", "error")
            msg_queue.put(None)
            return
        try:
            # The lock above does not survive the API restart install.sh performs: ask systemd
            # too, before touching the repo an install may still be copying from.
            if _update_unit_active():
                send("FINISHED", "Une mise a jour est deja en cours", "error")
                return

            # 1. git stash
            send("git stash", "Sauvegarde des modifications locales...")
            r = subprocess.run(
                ["git", "stash"], capture_output=True, text=True, cwd=repo_dir, timeout=10
            )
            send("git stash", r.stdout.strip() or "OK", "done")

            # 2. git fetch
            send("git fetch", "Recuperation des commits distants...")
            cmd_fetch = ["git", "fetch", "--quiet", "origin"]
            if branch:
                cmd_fetch.append(branch)
            subprocess.run(cmd_fetch, capture_output=True, text=True, cwd=repo_dir, timeout=30)
            send("git fetch", "OK", "done")

            # 3. git checkout (if branch specified)
            if branch:
                send("git checkout", f"Passage sur la branche {branch}...")
                r = subprocess.run(
                    ["git", "checkout", branch],
                    capture_output=True, text=True, cwd=repo_dir, timeout=15
                )
                out = r.stdout.strip() or r.stderr.strip() or "OK"
                send("git checkout", out, "done" if r.returncode == 0 else "error")
                if r.returncode != 0:
                    send("FINISHED", out, "error")
                    msg_queue.put(None)
                    return

            # 4. git pull
            send("git pull", "Telechargement des mises a jour...")
            r = subprocess.run(
                ["git", "pull"], capture_output=True, text=True, cwd=repo_dir, timeout=60
            )
            pull_out = r.stdout.strip() or r.stderr.strip() or "OK"
            send("git pull", pull_out, "done" if r.returncode == 0 else "error")
            if r.returncode != 0:
                send("FINISHED", pull_out, "error")
                msg_queue.put(None)
                return

            # 5. install.sh, in its own systemd unit (see _start_update_unit)
            install_sh = os.path.join(repo_dir, "install.sh")
            if os.path.exists(install_sh):
                send("install.sh", "Lancement de install.sh (peut prendre quelques minutes)...")
                err = _start_update_unit(repo_dir)
                if err:
                    send("install.sh", err, "error")
                    send("FINISHED", err, "error")
                    return

                # Follow the log until install.sh ends. A successful run never gets to the end
                # of this loop: install.sh restarts this API first, uvicorn drops this stream
                # after --timeout-graceful-shutdown (services/theia-api.service), and the page
                # asks /git/update/status. What is reported from here is a failure before
                # the restart -- and then the services are left alone, instead of being
                # restarted onto new code with an old frontend build as before.
                pos, code, idle = 0, None, 0
                while code is None:
                    lines, pos = _read_update_log(pos)
                    for line in lines:
                        send("install.sh", line)
                    code = _update_exit_code()
                    if code is None:
                        # no exit code and no unit any more: it was killed
                        idle = 0 if _update_unit_active() else idle + 1
                        if idle >= 5:
                            code = -1
                        else:
                            time.sleep(1)
                lines, pos = _read_update_log(pos)
                for line in lines:
                    send("install.sh", line)

                if code == 0:
                    send("install.sh", "install.sh termine avec succes", "done")
                    send("FINISHED", "Mise a jour terminee.", "success")
                else:
                    why = "interrompu" if code == -1 else f"code {code}"
                    msg = f"install.sh a echoue ({why}). Les services n'ont pas ete redemarres."
                    send("install.sh", msg, "error")
                    send("FINISHED", msg, "error")
                return

            # No install.sh -- do pip install + npm build manually
            venv_pip = "/opt/theia/.venv/bin/pip"
            req_file = os.path.join(repo_dir, "backend", "requirements.txt")
            if os.path.exists(venv_pip) and os.path.exists(req_file):
                send("pip install", "Installation des dependances Python...")
                subprocess.run(
                    ["sudo", venv_pip, "install", "-r", req_file, "-q"],
                    capture_output=True, text=True, cwd=repo_dir, timeout=120
                )
                send("pip install", "OK", "done")

            send("npm build", "Build du frontend Next.js...")
            subprocess.run(
                ["sudo", "-u", "theia", "npm", "run", "build"],
                capture_output=True, text=True,
                cwd=os.path.join(repo_dir, "app") if os.path.isdir(os.path.join(repo_dir, "app")) else repo_dir,
                timeout=300
            )
            send("npm build", "OK", "done")

            # 6. Schedule service restart with nohup (so this API can finish responding)
            send("restart", "Redemarrage des services dans 3 secondes...")
            subprocess.Popen(
                ["bash", "-c", "sleep 3 && sudo systemctl restart theia-api theia-web"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                start_new_session=True
            )
            send("restart", "Redemarrage programme", "done")

            send("FINISHED", "Mise a jour terminee. Les services vont redemarrer.", "success")
        except Exception as e:
            send("FINISHED", str(e), "error")
        finally:
            UPDATE_LOCK.release()
            msg_queue.put(None)  # Signal end of stream

    # Start update in background thread
    import threading
    t = threading.Thread(target=_run_update, daemon=True)
    t.start()

    async def event_generator():
        while True:
            try:
                msg = await asyncio.get_event_loop().run_in_executor(None, msg_queue.get, True, 0.5)
            except _queue.Empty:
                # Send keepalive comment
                yield ": keepalive\n\n"
                continue
            if msg is None:
                break
            yield f"data: {msg}\n\n"

    return StreamingResponse(event_generator(), media_type="text/event-stream")


# ── Git Version Info ──────────────────────────────────���───────────

@router.get("/git/version")
async def git_version():
    """Get current git version info (branch, commit, etc.)."""
    try:
        repo_dir = os.getenv("THEIA_REPO", os.path.expanduser("~/theia"))

        def _version():
            # Current branch
            branch = subprocess.run(
                ["git", "rev-parse", "--abbrev-ref", "HEAD"],
                capture_output=True, text=True, cwd=repo_dir, timeout=5
            ).stdout.strip()

            # Current commit hash (short)
            commit = subprocess.run(
                ["git", "rev-parse", "--short", "HEAD"],
                capture_output=True, text=True, cwd=repo_dir, timeout=5
            ).stdout.strip()

            # Current commit message
            commit_message = subprocess.run(
                ["git", "log", "-1", "--format=%s"],
                capture_output=True, text=True, cwd=repo_dir, timeout=5
            ).stdout.strip()

            # Current commit author
            commit_author = subprocess.run(
                ["git", "log", "-1", "--format=%an"],
                capture_output=True, text=True, cwd=repo_dir, timeout=5
            ).stdout.strip()

            # Current commit date
            commit_date = subprocess.run(
                ["git", "log", "-1", "--format=%ai"],
                capture_output=True, text=True, cwd=repo_dir, timeout=5
            ).stdout.strip()

            # Check if behind remote
            commits_behind = 0
            update_available = False
            try:
                subprocess.run(["git", "fetch", "--quiet"], capture_output=True, text=True, cwd=repo_dir, timeout=15)
                behind = subprocess.run(
                    ["git", "rev-list", "--count", f"{branch}..origin/{branch}"],
                    capture_output=True, text=True, cwd=repo_dir, timeout=5
                )
                if behind.returncode == 0:
                    commits_behind = int(behind.stdout.strip() or "0")
                    update_available = commits_behind > 0
            except Exception:
                pass

            # Latest commits on remote (for display)
            latest_commits = []
            try:
                log_result = subprocess.run(
                    ["git", "log", f"origin/{branch}", "--pretty=format:%h|%s|%ai|%an", "--max-count=10"],
                    capture_output=True, text=True, cwd=repo_dir, timeout=5
                )
                if log_result.returncode == 0 and log_result.stdout.strip():
                    for line in log_result.stdout.strip().split("\n"):
                        parts = line.split("|", 3)
                        if len(parts) >= 4:
                            latest_commits.append({
                                "hash": parts[0],
                                "message": parts[1],
                                "date": parts[2][:16],
                                "author": parts[3],
                            })
            except Exception:
                pass

            return {
                "branch": branch,
                "commit": commit,
                "commitDate": commit_date,
                "commitMessage": commit_message,
                "commitAuthor": commit_author,
                "updateAvailable": update_available,
                "commitsBehind": commits_behind,
                "latestCommits": latest_commits,
            }

        data = await asyncio.get_event_loop().run_in_executor(None, _version)
        return data
    except Exception as e:
        return {
            "branch": "unknown",
            "commit": "unknown",
            "commitDate": None,
            "updateAvailable": False,
            "commitsBehind": 0,
            "error": str(e),
        }


# ── Timezone ��─────────────────────────────────────────────────────

@router.get("/timezone")
async def get_timezone():
    """Get current system timezone."""
    try:
        def _get():
            result = subprocess.run(
                ["timedatectl", "show", "--property=Timezone", "--value"],
                capture_output=True, text=True, timeout=5,
            )
            tz = result.stdout.strip() or "UTC"
            # Also get current local time
            time_result = subprocess.run(
                ["date", "+%Y-%m-%d %H:%M:%S %Z"],
                capture_output=True, text=True, timeout=5,
            )
            return {"timezone": tz, "localTime": time_result.stdout.strip()}
        return await asyncio.get_event_loop().run_in_executor(None, _get)
    except Exception as e:
        return {"timezone": "UTC", "localTime": "", "error": str(e)}


@router.post("/timezone")
async def set_timezone(request: Request):
    """Set system timezone (e.g. Europe/Paris)."""
    try:
        body = await request.json()
        tz = body.get("timezone", "").strip()
        if not tz:
            return {"status": "error", "message": "Timezone manquant"}
        if not valid_timezone(tz):
            return {"status": "error", "message": "Timezone invalide"}

        def _set():
            result = subprocess.run(
                ["sudo", "timedatectl", "set-timezone", tz],
                capture_output=True, text=True, timeout=10,
            )
            if result.returncode != 0:
                return {"status": "error", "message": result.stderr.strip() or "Erreur timedatectl"}
            # Verify
            check = subprocess.run(
                ["timedatectl", "show", "--property=Timezone", "--value"],
                capture_output=True, text=True, timeout=5,
            )
            new_tz = check.stdout.strip()
            now_result = subprocess.run(
                ["date", "+%Y-%m-%d %H:%M:%S %Z"],
                capture_output=True, text=True, timeout=5,
            )
            return {
                "status": "success",
                "message": f"Fuseau horaire mis a jour: {new_tz}",
                "timezone": new_tz,
                "localTime": now_result.stdout.strip(),
            }
        return await asyncio.get_event_loop().run_in_executor(None, _set)
    except Exception as e:
        return {"status": "error", "message": str(e)}


@router.get("/timezone/list")
async def list_timezones():
    """List available timezones."""
    try:
        def _list():
            result = subprocess.run(
                ["timedatectl", "list-timezones"],
                capture_output=True, text=True, timeout=10,
            )
            zones = [z.strip() for z in result.stdout.strip().split("\n") if z.strip()]
            return {"timezones": zones}
        return await asyncio.get_event_loop().run_in_executor(None, _list)
    except Exception as e:
        return {"timezones": ["Europe/Paris", "UTC"], "error": str(e)}


# ── System ────────────────────────────────────────────────────────

@router.post("/apt/update")
async def apt_update():
    """Run apt update."""
    try:
        result = await asyncio.get_event_loop().run_in_executor(
            None, lambda: subprocess.run(
                ["sudo", "apt", "update", "-y"],
                capture_output=True, text=True, timeout=120
            )
        )
        return {"status": "success" if result.returncode == 0 else "error",
                "output": result.stdout + result.stderr}
    except Exception as e:
        return {"status": "error", "output": str(e)}


@router.post("/apt/upgrade")
async def apt_upgrade():
    """Run apt upgrade."""
    try:
        result = await asyncio.get_event_loop().run_in_executor(
            None, lambda: subprocess.run(
                ["sudo", "apt", "upgrade", "-y"],
                capture_output=True, text=True, timeout=600
            )
        )
        return {"status": "success" if result.returncode == 0 else "error",
                "output": result.stdout + result.stderr}
    except Exception as e:
        return {"status": "error", "output": str(e)}
