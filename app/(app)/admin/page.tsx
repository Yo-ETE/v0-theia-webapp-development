"use client"

import { backendOrigin } from "@/lib/backend"
import { useState, useEffect, useCallback, useRef } from "react"
import {
  RefreshCw,
  Power,
  PowerOff,
  Loader2,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  Terminal,
  GitBranch,
  GitCommitHorizontal,
  RotateCcw,
  Globe,
  Download,
  Upload,
  Wifi,
  WifiOff,
  Cable,
  Lock,
  Unlock,
  Eye,
  EyeOff,
  Star,
  Signal,
  Shield,
  ShieldCheck,
  ShieldOff,
  ExternalLink,
  Smartphone,
  Router,
  Monitor,
  Laptop,
  Server,
  Copy,
  LogOut,
  Archive,
  HardDrive,
  Trash2,
  BookOpen,
  Scale,
  ChevronDown,
  ChevronRight,
  Clock,
} from "lucide-react"
import { TopHeader } from "@/components/top-header"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { ScrollArea } from "@/components/ui/scroll-area"
import { cn } from "@/lib/utils"
import { UserManagement } from "@/components/admin/user-management"
import { SmsConfig } from "@/components/admin/sms-config"


// ── Types ──

interface WifiInterface {
  device: string
  state: string
  /** Empty when the card is not connected, or is running the hotspot. */
  ssid: string
}

interface WifiStatus {
  connected: boolean
  ssid: string
  signal: number
  txRate: string
  ipLocal: string
  hasInternet: boolean
  pingMs: number
  /** Every WiFi card. The hub can carry two, and the single `ssid` above describes one. */
  interfaces?: WifiInterface[]
}

interface EthernetStatus {
  connected: boolean
  ipLocal: string
}

interface WifiNetwork {
  ssid: string
  signal: number
  security: string
  bssid: string
}

interface TailscalePeer {
  id: string
  hostname: string
  ip: string
  os: string
  online: boolean
  exitNodeOption: boolean
  isExitNode: boolean
  rxBytes: number
  txBytes: number
}

interface TailscaleStatus {
  installed: boolean
  running: boolean
  online: boolean
  tailscaleIp: string
  hostname: string
  magicDns: string
  version: string
  exitNode: boolean
  authUrl: string
  peers: TailscalePeer[]
}

interface GitCommit {
  hash: string
  message: string
  date: string
  author: string
}

interface VersionInfo {
  branch: string
  commit: string
  commitDate: string | null
  commitMessage?: string
  commitAuthor?: string
  updateAvailable: boolean
  commitsBehind: number
  latestCommits?: GitCommit[]
  }

interface GitUpdateStep {
  name: string
  status: "pending" | "running" | "done" | "error"
  output?: string
}

interface GitUpdateResult {
  status: string
  output: string
  commands?: string[]
  steps?: GitUpdateStep[]
  commits?: GitCommit[]
}

interface GitBranches {
  current: string
  branches: string[]
}

interface BackupInfo {
  filename: string
  size: number
  date: string
}

// ── API helpers ──

const api = {
  get: async (path: string) => {
    const res = await fetch(`/api/config/${path}`)
    return res.json()
  },
  post: async (path: string, body?: Record<string, unknown>) => {
    const res = await fetch(`/api/config/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    })
    return res.json()
  },
  del: async (path: string) => {
    const res = await fetch(`/api/config/${path}`, { method: "DELETE" })
    return res.json()
  },
}

// ── Helpers ──

function formatBytes(bytes: number) {
  if (bytes === 0) return "0 B"
  const k = 1024
  const sizes = ["B", "KB", "MB", "GB"]
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${(bytes / Math.pow(k, i)).toFixed(1)} ${sizes[i]}`
}

function getPeerOsIcon(os: string) {
  const osLower = os.toLowerCase()
  if (osLower.includes("android") || osLower.includes("ios")) return Smartphone
  if (osLower.includes("windows") || osLower.includes("macos")) return Laptop
  if (osLower.includes("linux")) return Server
  return Monitor
}

function getSignalIcon(signal: number) {
  if (signal >= 70) return <Signal className="h-4 w-4 text-success" />
  if (signal >= 40) return <Signal className="h-4 w-4 text-warning" />
  return <Signal className="h-4 w-4 text-destructive" />
}

/** Strip ANSI escape codes from terminal output */
function stripAnsi(str: string): string {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, "")
}

// ── Page ──

export default function AdminPage() {
  // WiFi
  const [wifiStatus, setWifiStatus] = useState<WifiStatus | null>(null)
  const [ethernetStatus, setEthernetStatus] = useState<EthernetStatus | null>(null)
  const [networks, setNetworks] = useState<WifiNetwork[]>([])
  const [isScanning, setIsScanning] = useState(false)
  const [selectedNetwork, setSelectedNetwork] = useState<string | null>(null)
  const [wifiPassword, setWifiPassword] = useState("")
  const [showPassword, setShowPassword] = useState(false)
  const [savedNetworks, setSavedNetworks] = useState<string[]>([])
  const [isConnecting, setIsConnecting] = useState(false)
  const [wifiError, setWifiError] = useState<string | null>(null)
  const [wifiSuccess, setWifiSuccess] = useState<string | null>(null)

  // Tailscale
  const [tsStatus, setTsStatus] = useState<TailscaleStatus | null>(null)
  const [tsLoading, setTsLoading] = useState(false)
  const [tsAction, setTsAction] = useState<string | null>(null)
  const [tsMessage, setTsMessage] = useState<{ type: "success" | "error" | "auth"; text: string; url?: string } | null>(null)

  // USB Modem
  const [usbModemStatus, setUsbModemStatus] = useState<{ connected: boolean; ipLocal: string; interface: string; type: string } | null>(null)

  // Hotspot
  const [hotspotStatus, setHotspotStatus] = useState<{ active: boolean; ssid: string; clients: number } | null>(null)
  const [isTogglingHotspot, setIsTogglingHotspot] = useState(false)
  const [hotspotCreds, setHotspotCreds] = useState<{ ssid: string; password: string } | null>(null)
  const [hotspotPwDraft, setHotspotPwDraft] = useState("")
  const [savingHotspotPw, setSavingHotspotPw] = useState(false)

  // Git / Version
  const [versionInfo, setVersionInfo] = useState<VersionInfo | null>(null)
  const [isCheckingVersion, setIsCheckingVersion] = useState(false)
  const [gitBranches, setGitBranches] = useState<GitBranches | null>(null)
  const [selectedBranch, setSelectedBranch] = useState("")
  const [isFetchingBranches, setIsFetchingBranches] = useState(false)
  const [isUpdating, setIsUpdating] = useState(false)
  const [updateOutput, setUpdateOutput] = useState<string | null>(null)
  const [selectedCommit, setSelectedCommit] = useState<string>("") // empty = latest

  // Backup
  const [backups, setBackups] = useState<BackupInfo[]>([])
  const [isUploadingBackup, setIsUploadingBackup] = useState(false)
  const backupFileRef = useRef<HTMLInputElement>(null)
  const [isCreatingBackup, setIsCreatingBackup] = useState(false)
  const [backupMessage, setBackupMessage] = useState<string | null>(null)

  // Power
  const [isRebooting, setIsRebooting] = useState(false)
  const [isShuttingDown, setIsShuttingDown] = useState(false)
  const [isRestarting, setIsRestarting] = useState(false)
  const [systemMessage, setSystemMessage] = useState<string | null>(null)

  // Timezone
  const [currentTz, setCurrentTz] = useState<string>("")
  const [currentLocalTime, setCurrentLocalTime] = useState<string>("")
  const [tzList, setTzList] = useState<string[]>([])
  const [selectedTz, setSelectedTz] = useState<string>("")
  const [tzSearch, setTzSearch] = useState("")
  const [isSavingTz, setIsSavingTz] = useState(false)
  const [tzMessage, setTzMessage] = useState<{ type: "success" | "error"; text: string } | null>(null)

  // Licence / Guide
  const [showLicence, setShowLicence] = useState(false)
  const [showGuide, setShowGuide] = useState(false)
  const [guideSection, setGuideSection] = useState<string | null>(null)

  // ── Fetchers ──

  const fetchConnectionStatus = useCallback(async () => {
    // Recovery credentials first, in their own try: they must load even when the wifi or
    // ethernet probe below throws. A half-broken network stack is exactly the situation where
    // you are about to need the hotspot passphrase, so it must not depend on those succeeding.
    try {
      const creds = await api.get("hotspot/credentials")
      if (creds?.password) setHotspotCreds(creds)
    } catch { /* keep whatever was already loaded */ }

    try {
      const [wifi, eth, modem, hotspot] = await Promise.all([
        api.get("wifi/status"),
        api.get("ethernet/status"),
        api.get("usb-modem/status").catch(() => null),
        api.get("hotspot/status").catch(() => null),
      ])
      setWifiStatus(wifi)
      setEthernetStatus(eth)
      if (modem) setUsbModemStatus(modem)
      if (hotspot) setHotspotStatus(hotspot)
    } catch { /* ignore */ }
  }, [])

  /** True when ANY card is on a network -- the legacy `connected` field describes one card. */
  const wifiUp = !!wifiStatus?.connected || (wifiStatus?.interfaces ?? []).some((i) => i.ssid)

  /** The card a network is currently up on, if any. */
  const activeDeviceFor = (ssid: string): string | null =>
    wifiStatus?.interfaces?.find((i) => i.ssid === ssid)?.device ?? null

  const fetchSavedNetworks = useCallback(async () => {
    try {
      const result = await api.get("wifi/saved")
      setSavedNetworks(result.saved || [])
    } catch { /* ignore */ }
  }, [])

  const handleScan = async () => {
    setIsScanning(true)
    setWifiError(null)
    try {
      const [scanResult] = await Promise.all([api.get("wifi/scan"), fetchSavedNetworks()])
      if (scanResult.status === "success") {
        setNetworks(scanResult.networks)
      } else {
        setWifiError(scanResult.message || "Erreur lors du scan")
      }
    } catch {
      setWifiError("Erreur lors du scan Wi-Fi")
    } finally {
      setIsScanning(false)
    }
  }

  const handleConnect = async () => {
    if (!selectedNetwork) return
    setIsConnecting(true)
    setWifiError(null)
    setWifiSuccess(null)
    try {
      const result = await api.post("wifi/connect", { ssid: selectedNetwork, password: wifiPassword })
      if (result.status === "success") {
        setWifiSuccess(result.message)
        setWifiPassword("")
        setSelectedNetwork(null)
        await fetchConnectionStatus()
      } else {
        setWifiError(result.message)
      }
    } catch {
      setWifiError("Erreur de connexion")
    } finally {
      setIsConnecting(false)
    }
  }

  const fetchTailscale = useCallback(async () => {
    setTsLoading(true)
    try {
      const data = await api.get("tailscale/status")
      setTsStatus(data)
    } catch {
      setTsStatus(null)
    } finally {
      setTsLoading(false)
    }
  }, [])

  const handleTsUp = async () => {
    setTsAction("up"); setTsMessage(null)
    try {
      const result = await api.post("tailscale/up")
      if (result.status === "auth_needed") setTsMessage({ type: "auth", text: "Authentification requise", url: result.authUrl })
      else if (result.status === "success") setTsMessage({ type: "success", text: result.message })
      else setTsMessage({ type: "error", text: result.message })
      await fetchTailscale()
    } catch (e) { setTsMessage({ type: "error", text: e instanceof Error ? e.message : "Erreur" }) }
    finally { setTsAction(null) }
  }

  const handleTsDown = async () => {
    setTsAction("down"); setTsMessage(null)
    try {
      const result = await api.post("tailscale/down")
      setTsMessage({ type: result.status === "success" ? "success" : "error", text: result.message })
      await fetchTailscale()
    } catch (e) { setTsMessage({ type: "error", text: e instanceof Error ? e.message : "Erreur" }) }
    finally { setTsAction(null) }
  }

  const handleTsLogout = async () => {
    setTsAction("logout"); setTsMessage(null)
    try {
      const result = await api.post("tailscale/logout")
      setTsMessage({ type: result.status === "success" ? "success" : "error", text: result.message })
      await fetchTailscale()
    } catch (e) { setTsMessage({ type: "error", text: e instanceof Error ? e.message : "Erreur" }) }
    finally { setTsAction(null) }
  }

  const handleTsExitNode = async (ip: string) => {
    setTsAction("exit"); setTsMessage(null)
    try {
      const result = await api.post("tailscale/exit-node", { ip })
      setTsMessage({ type: result.status === "success" ? "success" : "error", text: result.message })
      await fetchTailscale()
    } catch (e) { setTsMessage({ type: "error", text: e instanceof Error ? e.message : "Erreur" }) }
    finally { setTsAction(null) }
  }

  const fetchVersionInfo = useCallback(async () => {
    setIsCheckingVersion(true)
    try {
      const res = await fetch("/api/admin/version")
      const data = await res.json()
      setVersionInfo(data)
    } catch { setVersionInfo(null) }
    finally { setIsCheckingVersion(false) }
  }, [])

  const fetchBranches = useCallback(async () => {
    setIsFetchingBranches(true)
    try {
      const data = await api.get("git/branches")
      setGitBranches(data)
      if (!selectedBranch && data.current) setSelectedBranch(data.current)
    } catch { setGitBranches(null) }
    finally { setIsFetchingBranches(false) }
  }, [selectedBranch])

  const [updateResult, setUpdateResult] = useState<GitUpdateResult | null>(null)

  const handleRefreshCommits = useCallback(async () => {
    setIsCheckingVersion(true)
    setSelectedCommit("")
    try {
      const branchToUse = selectedBranch || gitBranches?.current || ""
      // 1. Tell backend to git fetch the latest from remote
      if (branchToUse) {
        await api.post("git/fetch", { branch: branchToUse })
      }
      // 2. Re-read version info (backend will now see new remote commits)
      const qs = branchToUse ? `?branch=${encodeURIComponent(branchToUse)}` : ""
      const res = await fetch(`/api/admin/version${qs}`)
      const data = await res.json()
      setVersionInfo(data)
    } catch { /* ignore */ }
    finally { setIsCheckingVersion(false) }
  }, [selectedBranch, gitBranches])

  const handleUpdate = async () => {
    const branchToUse = selectedBranch || gitBranches?.current || ""
    const commitInfo = selectedCommit ? ` au commit ${selectedCommit.slice(0, 7)}` : ""
    if (!confirm(`Mettre a jour THEIA depuis la branche "${branchToUse}"${commitInfo} ? Les services seront redemarres.`)) return
    setIsUpdating(true)
    setUpdateOutput(null)
    setUpdateResult(null)

    // Build a live steps array that we update in real-time
    const liveSteps: Array<{ name: string; status: string; output: string }> = []
    const updateLiveResult = (status?: string) => {
      setUpdateResult({
        status: status || "running",
        output: "",
        commands: [],
        commits: [],
        steps: [...liveSteps],
      } as GitUpdateResult)
    }

    try {
      const body: Record<string, string> = { branch: branchToUse }
      if (selectedCommit) body.commit = selectedCommit
      const backendBase = backendOrigin()
      const token = localStorage.getItem("theia_token")
      const headers: Record<string, string> = { "Content-Type": "application/json" }
      if (token) headers["Authorization"] = `Bearer ${token}`

      // Start SSE streaming update
      const res = await fetch(`${backendBase}/api/config/git/update`, {
        method: "POST",
        credentials: "include",
        headers,
        body: JSON.stringify(body),
      })

      if (!res.ok || !res.body) {
        setSystemMessage("Erreur de connexion au serveur")
        setIsUpdating(false)
        return
      }

      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ""
      let finalStatus = "running"

      while (true) {
        let chunk: ReadableStreamReadResult<Uint8Array>
        try {
          chunk = await reader.read()
        } catch {
          // install.sh restarts the API near its end, which cuts this stream. Not an error by
          // itself: the outcome is read below from git/update/status.
          break
        }
        const { done, value } = chunk
        if (done) break
        buffer += decoder.decode(value, { stream: true })

        // Parse SSE lines
        const lines = buffer.split("\n")
        buffer = lines.pop() || ""

        for (const line of lines) {
          if (!line.startsWith("data: ")) continue
          try {
            const msg = JSON.parse(line.slice(6))
            const { step, detail, status } = msg as { step: string; detail: string; status: string }

            if (step === "FINISHED") {
              finalStatus = status
              continue
            }

            // Find existing step or create new one
            const existing = liveSteps.find(s => s.name === step)
            if (existing) {
              if (status === "done" || status === "error") {
                existing.status = status
                existing.output = detail
              } else {
                // Running status -- append detail lines
                existing.output = detail
              }
            } else {
              liveSteps.push({
                name: step,
                status: status === "done" || status === "error" ? status : "running",
                output: detail,
              })
            }
            updateLiveResult()
          } catch { /* skip malformed lines */ }
        }
      }

      // No FINISHED received: on a successful update the API was restarted by install.sh
      // before it could send it. Ask it how install.sh ended, once it answers again.
      if (finalStatus === "running") {
        const installStep = liveSteps.find(s => s.name === "install.sh")
        if (!installStep) {
          finalStatus = "error"
          liveSteps.push({ name: "Connexion", status: "error", output: "Connexion perdue avant le lancement de install.sh" })
        } else {
          finalStatus = "error"
          installStep.output = "Redemarrage de l'API, attente du resultat..."
          updateLiveResult()
          let outcome: { state: string; exit_code: number | null; log: string[] } | null = null
          // install.sh on a Pi: up to ~15 min (apt + pip + build)
          for (let i = 0; i < 300 && !outcome; i++) {
            await new Promise(r => setTimeout(r, 3000))
            try {
              const sr = await fetch(`${backendBase}/api/config/git/update/status`, {
                credentials: "include", headers, cache: "no-store",
              })
              if (sr.status === 404) {
                // The version just installed predates this endpoint: its outcome cannot be read
                outcome = { state: "unknown", exit_code: null, log: [] }
                break
              }
              if (sr.status === 401 || sr.status === 403) {
                outcome = { state: "denied", exit_code: null, log: [] }
                break
              }
              if (!sr.ok) continue
              const st = await sr.json()
              if (st.state === "running") {
                const last = Array.isArray(st.log) && st.log.length ? st.log[st.log.length - 1] : ""
                if (last) { installStep.output = last; updateLiveResult() }
                continue
              }
              outcome = st
            } catch { /* API still restarting */ }
          }
          if (outcome?.state === "success") {
            finalStatus = "success"
            installStep.status = "done"
            installStep.output = "install.sh termine avec succes"
          } else if (outcome?.state === "unknown") {
            finalStatus = "success"
            installStep.status = "done"
            installStep.output = "Services redemarres. Cette version ne rapporte pas le resultat de install.sh."
          } else if (outcome?.state === "denied") {
            installStep.status = "error"
            installStep.output = "Session expiree pendant la mise a jour. Reconnectez-vous, le resultat est dans /opt/theia/logs/update.log sur le hub."
          } else if (outcome?.state === "idle") {
            installStep.status = "error"
            installStep.output = "install.sh n'a pas ete lance. Relancez la mise a jour."
          } else {
            installStep.status = "error"
            const tail = outcome?.log?.slice(-8).join("\n") || ""
            installStep.output = !outcome
              ? "Pas de reponse de l'API apres 15 minutes. Verifiez /opt/theia/logs/update.log sur le hub."
              : outcome.exit_code === null
                ? `install.sh a ete interrompu avant la fin.\n${tail}`
                : `install.sh a echoue (code ${outcome.exit_code}).\n${tail}`
          }
        }
      }

      // Final update
      updateLiveResult(finalStatus)

      if (finalStatus === "success") {
        // Clear auth token and chunk guard
        localStorage.removeItem("theia_token")
        sessionStorage.removeItem("theia_chunk_reload")

        // Poll until frontend is back (services restart in 3s via nohup)
        const pollStep = { name: "Attente du redemarrage", status: "running" as string, output: "" }
        liveSteps.push(pollStep)
        updateLiveResult("success")

        // Wait for services to stop
        await new Promise(r => setTimeout(r, 5000))

        for (let i = 0; i < 40; i++) {
          pollStep.output = `Tentative ${i + 1}/40...`
          updateLiveResult("success")
          await new Promise(r => setTimeout(r, 3000))
          try {
            const r = await fetch(`/login?_t=${Date.now()}`, {
              method: "HEAD", cache: "no-store",
              headers: { "Cache-Control": "no-cache" },
            })
            if (r.ok) {
              pollStep.status = "done"
              pollStep.output = "THEIA est pret. Redirection..."
              updateLiveResult("success")
              // Clear caches before redirect
              if ("caches" in window) {
                const keys = await caches.keys()
                await Promise.all(keys.map(k => caches.delete(k)))
              }
              await new Promise(r => setTimeout(r, 1000))
              window.location.href = `/login?_t=${Date.now()}`
              return
            }
          } catch { /* not ready */ }
        }
        pollStep.status = "error"
        pollStep.output = "Timeout -- rechargez la page manuellement (Ctrl+Shift+R)"
        updateLiveResult("success")
      }
    } catch (e) {
      setSystemMessage(`Erreur: ${e instanceof Error ? e.message : "connexion perdue"}`)
    }
    finally { setIsUpdating(false) }
  }

  const fetchBackups = useCallback(async () => {
    try {
      const result = await api.get("backups")
      setBackups(result.backups || [])
    } catch { setBackups([]) }
  }, [])

  const handleCreateBackup = async () => {
    setIsCreatingBackup(true)
    setBackupMessage(null)
    try {
      const result = await api.post("backups")
      setBackupMessage(result.status === "success" ? `Sauvegarde creee: ${result.filename}` : result.message)
      fetchBackups()
    } catch { setBackupMessage("Erreur lors de la sauvegarde") }
    finally { setIsCreatingBackup(false) }
  }

  const handleUploadBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = "" // so picking the same file twice still fires
    if (!file) return
    setIsUploadingBackup(true)
    setBackupMessage(null)
    try {
      const form = new FormData()
      form.append("file", file)
      // FormData sets its own multipart boundary; api.post sends JSON, so go direct.
      const res = await fetch(`${backendOrigin()}/api/config/backups/upload`, {
        method: "POST",
        credentials: "include",
        body: form,
      })
      const result = await res.json()
      setBackupMessage(
        result.status === "success"
          ? `${result.filename} importee. Utilisez Restaurer pour l'appliquer.`
          : result.message || "Import echoue",
      )
      fetchBackups()
    } catch { setBackupMessage("Erreur lors de l'import") }
    finally { setIsUploadingBackup(false) }
  }

  const handleRestoreBackup = async (filename: string) => {
    if (!confirm(
      `Restaurer la sauvegarde ${filename} ?\n\n`
      + "Les donnees actuelles seront remplacees. Une copie est conservee dans "
      + "/opt/theia/data.before_restore.\n\n"
      + "Redemarrez les services juste apres (Administration > Redemarrer les services)."
    )) return
    try {
      const result = await api.post("backups/restore", { filename })
      setBackupMessage(result.message)
    } catch { setBackupMessage("Erreur lors de la restauration") }
  }

  const handleDeleteBackup = async (filename: string) => {
    if (!confirm(`Supprimer la sauvegarde ${filename} ?`)) return
    try {
      await api.del(`backups/${filename}`)
      fetchBackups()
    } catch { setBackupMessage("Erreur lors de la suppression") }
  }

  const fetchTimezone = useCallback(async () => {
    try {
      const [tzData, listData] = await Promise.all([
        api.get("timezone"),
        api.get("timezone/list"),
      ])
      setCurrentTz(tzData.timezone || "UTC")
      setCurrentLocalTime(tzData.localTime || "")
      setSelectedTz(tzData.timezone || "UTC")
      setTzList(listData.timezones || [])
    } catch { /* ignore */ }
  }, [])

  const handleSetTimezone = async () => {
    if (!selectedTz || selectedTz === currentTz) return
    setIsSavingTz(true)
    setTzMessage(null)
    try {
      const result = await api.post("timezone", { timezone: selectedTz })
      if (result.status === "success") {
        setCurrentTz(result.timezone)
        setCurrentLocalTime(result.localTime || "")
        setTzMessage({ type: "success", text: result.message })
      } else {
        setTzMessage({ type: "error", text: result.message })
      }
    } catch {
      setTzMessage({ type: "error", text: "Erreur lors du changement de fuseau horaire" })
    } finally {
      setIsSavingTz(false)
    }
  }

  const handleRestartServices = async () => {
    setIsRestarting(true)
    try {
      await fetch("/api/admin/restart-services", { method: "POST" })
      setSystemMessage("Services redemarres. Rechargement...")
      setTimeout(() => window.location.reload(), 2000)
    } catch { setSystemMessage("Erreur lors du redemarrage des services") }
    finally { setIsRestarting(false) }
  }

  const handleReboot = async () => {
    if (!confirm("Voulez-vous vraiment redemarrer le Raspberry Pi ?")) return
    setIsRebooting(true)
    try {
      await fetch("/api/admin/reboot", { method: "POST" })
      setSystemMessage("Redemarrage en cours... La connexion sera perdue.")
    } catch { setSystemMessage("Erreur lors du redemarrage"); setIsRebooting(false) }
  }

  const handleShutdown = async () => {
    if (!confirm(
      "Eteindre le Raspberry Pi ?\n\n"
      + "Attendre ensuite que la LED verte cesse de clignoter avant de couper l'alimentation. "
      + "Couper le courant avant la fin de l'arret corrompt la carte SD."
    )) return
    setIsShuttingDown(true)
    try {
      await fetch("/api/admin/shutdown", { method: "POST" })
      // The point of the clean shutdown is the wait. Cutting power while the card is still
      // being flushed is what corrupts it -- and the old message said the connection would
      // drop without ever saying when it was safe to pull the plug.
      setSystemMessage(
        "Arret en cours. La connexion va etre perdue : c'est normal. "
        + "ATTENDRE que la LED verte du Raspberry cesse de clignoter avant de couper l'alimentation."
      )
    } catch { setSystemMessage("Erreur lors de l'arret"); setIsShuttingDown(false) }
  }

  // Initial load
  useEffect(() => {
    fetchConnectionStatus()
    handleScan()
    fetchVersionInfo()
    fetchBranches()
    fetchBackups()
    fetchTailscale()
    fetchTimezone()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── RENDER ──

  return (
    <>
      <TopHeader title="Configuration" description="Administration reseau et systeme du Raspberry Pi" />
<main className="flex-1 overflow-auto p-4">
{/* [&>*]:min-w-0 is the systemic half of this. A grid item defaults to min-width:auto,
              so one unbreakable string -- an IP, an SSID, a commit hash -- stretches its card
              past the column and drags the page sideways with it. Clamping every child to the
              column turns that into a truncation instead of an overflow. */}
          <div className="grid gap-4 sm:gap-6 lg:grid-cols-2 [&>*]:min-w-0">

          {/* ── Connection Status ── */}
          <Card className="border-border/50 bg-card">
            <CardHeader>
              <div className="flex min-w-0 items-center justify-between gap-2">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                    <Globe className="h-5 w-5 text-primary" />
                  </div>
                  <div className="min-w-0">
                    <CardTitle className="text-base">Etat connexion</CardTitle>
                    <CardDescription className="truncate">Wi-Fi et Ethernet</CardDescription>
                  </div>
                </div>
                <Button variant="outline" size="sm" onClick={fetchConnectionStatus} className="bg-transparent shrink-0">
                  <RefreshCw className="h-4 w-4" />
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {/* WiFi */}
              <div className="flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  {wifiUp ? <Wifi className="h-4 w-4 text-success" /> : <WifiOff className="h-4 w-4 text-muted-foreground" />}
                  <span className="text-sm font-medium text-foreground">Wi-Fi</span>
                  {wifiUp && <span className="ml-auto text-xs text-success">Connecte</span>}
                </div>
                {(wifiStatus?.interfaces?.length ?? 0) > 1 && (
                  <div className="flex flex-col gap-1 pl-6">
                    {wifiStatus!.interfaces!.map((i) => (
                      <div key={i.device} className="flex items-center gap-2 text-xs">
                        <span className="font-mono text-muted-foreground w-14 shrink-0">{i.device}</span>
                        {i.ssid ? (
                          <span className="text-foreground truncate">{i.ssid}</span>
                        ) : (
                          <span className="text-muted-foreground">
                            {i.state === "connected" ? "point d'acces" : "libre"}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
                {wifiStatus?.connected ? (
                  <div className="grid grid-cols-1 gap-3 pl-6 text-sm sm:grid-cols-2">
                    <div>
                      <p className="text-xs text-muted-foreground">SSID</p>
                      <p className="text-xs font-medium text-foreground">{wifiStatus.ssid}</p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Signal</p>
                      <p className="text-xs font-mono text-foreground">{wifiStatus.signal} dBm</p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">IP Locale</p>
                      <p className="text-xs font-mono text-foreground">{wifiStatus.ipLocal}</p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Debit</p>
                      <p className="text-xs font-mono text-foreground">{wifiStatus.txRate || "---"}</p>
                    </div>
                    <div className="sm:col-span-2 border-t border-border/50 pt-2">
                      <p className="text-xs text-muted-foreground mb-1">Connectivite Internet</p>
                      {wifiStatus.hasInternet ? (
                        <div className="flex items-center gap-3">
                          <span className="flex items-center gap-1.5 text-success text-xs font-medium">
                            <CheckCircle2 className="h-3 w-3" />
                            Connecte
                          </span>
                          {wifiStatus.pingMs > 0 && (
                            <span className="text-xs text-muted-foreground">Ping: {wifiStatus.pingMs} ms</span>
                          )}
                        </div>
                      ) : (
                        <span className="flex items-center gap-1.5 text-destructive text-xs font-medium">
                          <AlertCircle className="h-3 w-3" />
                          {"Pas d'acces Internet"}
                        </span>
                      )}
                    </div>
                  </div>
                ) : !wifiUp ? (
                  <p className="pl-6 text-xs text-muted-foreground">Non connecte</p>
                ) : null}
              </div>

              <div className="border-t border-border/50" />

              {/* Ethernet */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Cable className={cn("h-4 w-4", ethernetStatus?.connected ? "text-success" : "text-muted-foreground")} />
                  <span className="text-sm font-medium text-foreground">Ethernet</span>
                  {ethernetStatus?.connected && <span className="ml-auto text-xs text-success">Connecte</span>}
                </div>
                {ethernetStatus?.connected ? (
                  <div className="pl-6">
                    <p className="text-xs text-muted-foreground">IP Locale</p>
                    <p className="text-xs font-mono text-foreground">{ethernetStatus.ipLocal}</p>
                  </div>
                ) : (
                  <p className="pl-6 text-xs text-muted-foreground">Non connecte</p>
                )}
              </div>

              <div className="border-t border-border/50" />

              {/* USB Modem */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Smartphone className={cn("h-4 w-4", usbModemStatus?.connected ? "text-success" : "text-muted-foreground")} />
                  <span className="text-sm font-medium text-foreground">USB Modem</span>
                  {usbModemStatus?.connected && <span className="ml-auto text-xs text-success">Connecte</span>}
                </div>
                {usbModemStatus?.connected ? (
                  <div className="grid grid-cols-2 gap-2 pl-6">
                    <div>
                      <p className="text-xs text-muted-foreground">Type</p>
                      <p className="text-xs font-medium text-foreground">{usbModemStatus.type}</p>
                    </div>
                    <div>
                      <p className="text-xs text-muted-foreground">Interface</p>
                      <p className="text-xs font-mono text-foreground">{usbModemStatus.interface}</p>
                    </div>
                    <div className="col-span-2">
                      <p className="text-xs text-muted-foreground">IP Locale</p>
                      <p className="text-xs font-mono text-foreground">{usbModemStatus.ipLocal}</p>
                    </div>
                  </div>
                ) : (
                  <p className="pl-6 text-xs text-muted-foreground">Non connecte</p>
                )}
              </div>

              <div className="border-t border-border/50" />

              {/* Hotspot */}
              <div className="flex flex-col gap-2">
                <div className="flex items-center gap-2">
                  <Router className={cn("h-4 w-4", hotspotStatus?.active ? "text-success" : "text-muted-foreground")} />
                  <span className="text-sm font-medium text-foreground">Hotspot WiFi</span>
                  {hotspotStatus?.active && (
                    <span className="ml-auto text-xs text-success">
                      Actif ({hotspotStatus.clients} client{hotspotStatus.clients !== 1 ? "s" : ""})
                    </span>
                  )}
                </div>
                {hotspotStatus?.active ? (
                  <div className="pl-6 flex items-center justify-between">
                    <div>
                      <p className="text-xs text-muted-foreground">SSID</p>
                      <p className="text-xs font-medium text-foreground">{hotspotStatus.ssid}</p>
                    </div>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={async () => {
                        setIsTogglingHotspot(true)
                        try {
                          await api.post("hotspot/stop")
                          await fetchConnectionStatus()
                        } finally {
                          setIsTogglingHotspot(false)
                        }
                      }}
                      disabled={isTogglingHotspot}
                      className="text-xs h-7"
                    >
                      {isTogglingHotspot ? "Arret..." : "Arreter"}
                    </Button>
                  </div>
                ) : (
                  <div className="pl-6 flex items-center justify-between">
                    <p className="text-xs text-muted-foreground">Inactif</p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={async () => {
                        setIsTogglingHotspot(true)
                        try {
                          // No credentials in the body: the backend uses the stored passphrase,
                          // the same one the boot-time auto-hotspot uses and the one shown below.
                          const result = await api.post("hotspot/start", {})
                          if (result.status === "error" || result.status === "warning") {
                            alert(`Hotspot: ${result.message}`)
                          }
                          await fetchConnectionStatus()
                        } catch (e) {
                          alert(`Erreur hotspot: ${e instanceof Error ? e.message : "Erreur inconnue"}`)
                        } finally {
                          setIsTogglingHotspot(false)
                        }
                      }}
                      disabled={isTogglingHotspot}
                      className="text-xs h-7"
                    >
                      {isTogglingHotspot ? "Demarrage..." : "Demarrer"}
                    </Button>
                  </div>
                )}

                {/* Recovery credentials. Shown here on purpose: the hotspot is what you fall
                    back to when the hub has no network, so the passphrase has to be known
                    BEFORE that happens -- reading it off the offline hub is not an option. */}
                {hotspotCreds && (
                  <div className="pl-6 flex flex-col gap-2 pt-1">
                    <div className="flex items-center gap-4">
                      <div>
                        <p className="text-xs text-muted-foreground">SSID de secours</p>
                        <p className="text-xs font-mono text-foreground">{hotspotCreds.ssid}</p>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">Mot de passe</p>
                        <p className="text-xs font-mono text-foreground">{hotspotCreds.password}</p>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-7 text-xs gap-1"
                        onClick={() => navigator.clipboard?.writeText(hotspotCreds.password)}
                      >
                        <Copy className="h-3 w-3" />
                        Copier
                      </Button>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Notez-le maintenant : sans reseau, c&apos;est ce mot de passe qui permet de rejoindre le hub.
                      Utilise aussi bien par le demarrage automatique que par le bouton ci-dessus.
                    </p>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <Input
                        type="text"
                        value={hotspotPwDraft}
                        onChange={(e) => setHotspotPwDraft(e.target.value)}
                        placeholder="Definir un mot de passe (8 a 63 caracteres)"
                        className="h-7 text-xs flex-1"
                      />
                      <Button
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs"
                        disabled={savingHotspotPw || hotspotPwDraft.length < 8 || hotspotPwDraft.length > 63}
                        onClick={async () => {
                          setSavingHotspotPw(true)
                          try {
                            const res = await api.post("hotspot/credentials", { password: hotspotPwDraft })
                            if (res.status === "error") {
                              alert(`Hotspot: ${res.message}`)
                            } else {
                              setHotspotCreds({ ...hotspotCreds, password: hotspotPwDraft })
                              setHotspotPwDraft("")
                            }
                          } catch (e) {
                            alert(`Erreur: ${e instanceof Error ? e.message : "inconnue"}`)
                          } finally {
                            setSavingHotspotPw(false)
                          }
                        }}
                      >
                        {savingHotspotPw ? "..." : "Enregistrer"}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>

          {/* ── Tailscale VPN ── */}
          <Card className="border-border/50 bg-card">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3 min-w-0">
                  <div className={cn("flex h-10 w-10 shrink-0 items-center justify-center rounded-lg",
                    tsStatus?.running && tsStatus.online ? "bg-success/10" : "bg-muted"
                  )}>
                    {tsStatus?.running && tsStatus.online
                      ? <ShieldCheck className="h-5 w-5 text-success" />
                      : tsStatus?.installed
                        ? <ShieldOff className="h-5 w-5 text-muted-foreground" />
                        : <Shield className="h-5 w-5 text-muted-foreground" />}
                  </div>
                  <div className="min-w-0">
                    <CardTitle className="text-base truncate">Tailscale VPN</CardTitle>
                    <CardDescription className="truncate">
                      {!tsStatus?.installed ? "Non installe"
                        : tsStatus.running && tsStatus.online ? "Connecte au reseau"
                        : tsStatus.running ? "Connexion..."
                        : "Deconnecte"}
                    </CardDescription>
                  </div>
                </div>
                <Button variant="outline" size="sm" onClick={fetchTailscale} disabled={tsLoading} className="bg-transparent shrink-0">
                  <RefreshCw className={cn("h-4 w-4", tsLoading && "animate-spin")} />
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {!tsStatus?.installed ? (
                <div className="text-sm text-muted-foreground">
                  <p>{"Tailscale n'est pas installe sur ce Pi."}</p>
                  <p className="mt-1 font-mono text-xs bg-secondary rounded px-2 py-1">
                    curl -fsSL https://tailscale.com/install.sh | sh
                  </p>
                </div>
              ) : (
                <>
                  {tsStatus.running && tsStatus.online && (
                    <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
                      <div>
                        <p className="text-xs text-muted-foreground">IP Tailscale</p>
                        <div className="flex items-center gap-1.5">
                          <p className="font-mono text-xs text-foreground break-all">{tsStatus.tailscaleIp}</p>
                          <button onClick={() => navigator.clipboard.writeText(tsStatus.tailscaleIp)}
                            className="text-muted-foreground hover:text-foreground transition-colors" title="Copier">
                            <Copy className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                      <div>
                        <p className="text-xs text-muted-foreground">Hostname</p>
                        <p className="font-mono text-xs text-foreground">{tsStatus.hostname}</p>
                      </div>
                      {tsStatus.magicDns && (
                        <div className="sm:col-span-2">
                          <p className="text-xs text-muted-foreground">Magic DNS</p>
                          <div className="flex items-center gap-1.5">
                            <p className="font-mono text-xs text-foreground truncate">{tsStatus.magicDns}</p>
                            <button onClick={() => navigator.clipboard.writeText(tsStatus.magicDns)}
                              className="text-muted-foreground hover:text-foreground transition-colors shrink-0" title="Copier">
                              <Copy className="h-3 w-3" />
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {tsStatus.authUrl && (
                    <Alert className="border-warning/50 bg-warning/10">
                      <AlertTriangle className="h-4 w-4 text-warning" />
                      <AlertDescription className="text-warning text-xs">
                        <a href={tsStatus.authUrl} target="_blank" rel="noopener noreferrer" className="underline flex items-center gap-1">
                          Authentifier ce device <ExternalLink className="h-3 w-3" />
                        </a>
                      </AlertDescription>
                    </Alert>
                  )}

                  {tsMessage && (
                    <Alert className={cn(
                      tsMessage.type === "success" ? "border-success/50 bg-success/10" :
                      tsMessage.type === "auth" ? "border-warning/50 bg-warning/10" :
                      "border-destructive/50 bg-destructive/10"
                    )}>
                      {tsMessage.type === "success" ? <CheckCircle2 className="h-4 w-4 text-success" /> :
                       tsMessage.type === "auth" ? <AlertTriangle className="h-4 w-4 text-warning" /> :
                       <AlertCircle className="h-4 w-4 text-destructive" />}
                      <AlertDescription className={cn("text-xs",
                        tsMessage.type === "success" ? "text-success" :
                        tsMessage.type === "auth" ? "text-warning" : "text-destructive"
                      )}>
                        {tsMessage.text}
                        {tsMessage.url && (
                          <a href={tsMessage.url} target="_blank" rel="noopener noreferrer" className="ml-2 underline inline-flex items-center gap-1">
                            Ouvrir <ExternalLink className="h-3 w-3" />
                          </a>
                        )}
                      </AlertDescription>
                    </Alert>
                  )}

                  {/* Peers */}
                  {tsStatus.running && tsStatus.online && tsStatus.peers.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <p className="text-xs text-muted-foreground font-medium uppercase tracking-wider">
                        Machines ({tsStatus.peers.filter(p => p.online).length}/{tsStatus.peers.length} en ligne)
                      </p>
                      <ScrollArea className="h-36 rounded-md border border-border/50">
                        <div className="flex flex-col gap-1 p-2">
                          {tsStatus.peers.map((peer) => {
                            const OsIcon = getPeerOsIcon(peer.os)
                            return (
                              <div key={peer.id} className={cn("flex items-center gap-2.5 rounded-md p-2 text-sm",
                                peer.online ? "bg-secondary/50" : "opacity-50")}>
                                <OsIcon className={cn("h-4 w-4 shrink-0", peer.online ? "text-primary" : "text-muted-foreground")} />
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-center gap-2">
                                    <span className="text-xs font-medium text-foreground truncate">{peer.hostname}</span>
                                    {peer.online && <span className="h-1.5 w-1.5 rounded-full bg-success shrink-0" />}
                                    {peer.isExitNode && <Badge variant="outline" className="text-2xs px-1 py-0 border-success/50 text-success">EXIT</Badge>}
                                  </div>
                                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0 text-xs text-muted-foreground">
                                    <span className="font-mono">{peer.ip}</span>
                                    <span>{peer.os}</span>
                                    {peer.online && (peer.rxBytes > 0 || peer.txBytes > 0) && (
                                      <span className="shrink-0">rx:{formatBytes(peer.rxBytes)} tx:{formatBytes(peer.txBytes)}</span>
                                    )}
                                  </div>
                                </div>
                                {peer.exitNodeOption && !peer.isExitNode && peer.online && (
                                  <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0"
                                    onClick={() => handleTsExitNode(peer.ip)} disabled={!!tsAction} title="Utiliser comme exit node">
                                    <Globe className="h-3 w-3" />
                                  </Button>
                                )}
                                {peer.isExitNode && (
                                  <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0 text-success"
                                    onClick={() => handleTsExitNode("")} disabled={!!tsAction} title="Desactiver exit node">
                                    <Globe className="h-3 w-3" />
                                  </Button>
                                )}
                              </div>
                            )
                          })}
                        </div>
                      </ScrollArea>
                    </div>
                  )}

                  <div className="flex gap-2 flex-wrap">
                    {tsStatus.running ? (
                      <Button variant="outline" size="sm" onClick={handleTsDown} disabled={!!tsAction} className="gap-1.5 bg-transparent">
                        {tsAction === "down" ? <Loader2 className="h-3 w-3 animate-spin" /> : <PowerOff className="h-3 w-3" />}
                        Deconnecter
                      </Button>
                    ) : (
                      <Button size="sm" onClick={handleTsUp} disabled={!!tsAction} className="gap-1.5">
                        {tsAction === "up" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Power className="h-3 w-3" />}
                        Connecter
                      </Button>
                    )}
                    {tsStatus.running && (
                      <Button variant="outline" size="sm" onClick={handleTsLogout} disabled={!!tsAction}
                        className="gap-1.5 text-destructive hover:text-destructive bg-transparent">
                        {tsAction === "logout" ? <Loader2 className="h-3 w-3 animate-spin" /> : <LogOut className="h-3 w-3" />}
                        Logout
                      </Button>
                    )}
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {/* ── WiFi Scanner ── */}
          <Card className="border-border/50 bg-card lg:col-span-2">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                    <Wifi className="h-5 w-5 text-primary" />
                  </div>
                  <div className="min-w-0">
                    <CardTitle className="text-base">Reseaux WiFi</CardTitle>
                    <CardDescription className="truncate">Selectionnez un reseau</CardDescription>
                  </div>
                </div>
                <Button variant="outline" size="sm" onClick={handleScan} disabled={isScanning} className="bg-transparent gap-2 shrink-0">
                  <RefreshCw className={cn("h-4 w-4", isScanning && "animate-spin")} />
                  Scanner
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {wifiError && (
                <Alert className="border-destructive/50 bg-destructive/10">
                  <AlertTriangle className="h-4 w-4 text-destructive" />
                  <AlertDescription className="text-destructive text-xs">{wifiError}</AlertDescription>
                </Alert>
              )}
              {wifiSuccess && (
                <Alert className="border-success/50 bg-success/10">
                  <CheckCircle2 className="h-4 w-4 text-success" />
                  <AlertDescription className="text-success text-xs">{wifiSuccess}</AlertDescription>
                </Alert>
              )}

              <ScrollArea className="h-48 rounded-md border border-border/50">
                <div className="flex flex-col gap-1 p-2">
                  {networks.map((network) => (
                    <button
                      key={network.bssid || network.ssid}
                      onClick={() => setSelectedNetwork(network.ssid)}
                      className={cn(
                        "w-full flex items-center justify-between p-2 rounded-md text-left transition-colors",
                        selectedNetwork === network.ssid
                          ? "bg-primary/20 border border-primary"
                          : "hover:bg-secondary"
                      )}
                    >
                      <div className="flex items-center gap-2">
                        {network.security !== "Open" ? <Lock className="h-4 w-4 text-muted-foreground" /> : <Unlock className="h-4 w-4 text-muted-foreground" />}
                        <span className="text-sm font-medium text-foreground">{network.ssid}</span>
                        {savedNetworks.includes(network.ssid) && <Star className="h-3 w-3 text-warning fill-warning" aria-label="Reseau enregistre" />}
                        {activeDeviceFor(network.ssid) && (
                          <span className="flex items-center gap-1 text-2xs text-success">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            {activeDeviceFor(network.ssid)}
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-muted-foreground">{network.signal}%</span>
                        {getSignalIcon(network.signal)}
                      </div>
                    </button>
                  ))}
                  {networks.length === 0 && !isScanning && (
                    <p className="text-center text-muted-foreground text-sm py-4">Aucun reseau trouve</p>
                  )}
                </div>
              </ScrollArea>

              {selectedNetwork && (
                <div className="flex flex-col gap-3 border-t border-border/50 pt-3">
                  <div className="flex items-center gap-2">
                    <p className="text-sm font-medium text-foreground">Connexion a: {selectedNetwork}</p>
                    {savedNetworks.includes(selectedNetwork) && (
                      <span className="text-xs bg-warning/20 text-warning px-2 py-0.5 rounded flex items-center gap-1">
                        <Star className="h-3 w-3 fill-warning" />
                        Enregistre
                      </span>
                    )}
                  </div>
                  {activeDeviceFor(selectedNetwork) ? (
                    <p className="text-xs text-muted-foreground">
                      Deja connecte sur {activeDeviceFor(selectedNetwork)}.
                    </p>
                  ) : savedNetworks.includes(selectedNetwork) ? (
                    <p className="text-xs text-muted-foreground">
                      Reseau enregistre : laissez le mot de passe vide pour utiliser celui en memoire,
                      ou saisissez-le pour le remplacer.
                    </p>
                  ) : null}
                  {!activeDeviceFor(selectedNetwork) && hotspotStatus?.active &&
                    (wifiStatus?.interfaces?.length ?? 1) <= 1 && (
                    <p className="text-xs text-warning">
                      Une seule carte Wi-Fi : se connecter arretera le hotspot. Si vous etes connecte
                      a ce hotspot, cette page ne repondra plus -- rejoignez {selectedNetwork} pour
                      retrouver le hub.
                    </p>
                  )}
                  {!activeDeviceFor(selectedNetwork) && (
                    <div className="flex flex-col gap-2">
                      <Label htmlFor="wifi-password" className="text-xs">
                        {savedNetworks.includes(selectedNetwork) ? "Mot de passe (optionnel)" : "Mot de passe"}
                      </Label>
                      <div className="relative">
                        <Input
                          id="wifi-password"
                          type={showPassword ? "text" : "password"}
                          value={wifiPassword}
                          onChange={(e) => setWifiPassword(e.target.value)}
                          placeholder={savedNetworks.includes(selectedNetwork) ? "Laisser vide pour garder l'actuel" : "Mot de passe Wi-Fi"}
                          className="pr-10"
                        />
                        <Button type="button" variant="ghost" size="icon"
                          className="absolute right-0 top-0 h-full px-3 hover:bg-transparent"
                          onClick={() => setShowPassword(!showPassword)}>
                          {showPassword ? <EyeOff className="h-4 w-4 text-muted-foreground" /> : <Eye className="h-4 w-4 text-muted-foreground" />}
                        </Button>
                      </div>
                    </div>
                  )}
                  <Button
                    onClick={handleConnect}
                    disabled={isConnecting || !!activeDeviceFor(selectedNetwork)}
                    className="w-full gap-2"
                  >
                    {isConnecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wifi className="h-4 w-4" />}
                    {isConnecting ? "Connexion..." : "Se connecter"}
                  </Button>
                </div>
              )}
            </CardContent>
          </Card>

          {/* ── THEIA Update ── */}
          <Card className="border-border/50 bg-card">
            <CardHeader>
              <div className="flex min-w-0 items-center justify-between gap-2">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-success/10">
                    <GitBranch className="h-5 w-5 text-success" />
                  </div>
                  <div className="min-w-0">
                    <CardTitle className="text-base truncate">Mise a jour THEIA</CardTitle>
                    <CardDescription className="truncate">Version et mise a jour depuis Git</CardDescription>
                  </div>
                </div>
                <Button variant="outline" size="sm" onClick={fetchVersionInfo} disabled={isCheckingVersion} className="bg-transparent shrink-0">
                  <RefreshCw className={cn("h-4 w-4", isCheckingVersion && "animate-spin")} />
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {versionInfo ? (
                <>
                  {/* Current version info */}
                  <div className="rounded-lg border border-border/50 bg-secondary/10 p-3 flex flex-col gap-2">
                    <div className="flex items-center gap-2">
                      <div className="h-2 w-2 rounded-full bg-success animate-pulse" />
                      <p className="text-xs text-muted-foreground font-medium uppercase tracking-wider">Version actuelle</p>
                    </div>
                    <div className="flex items-center gap-3 flex-wrap">
                      <div className="flex items-center gap-1.5 rounded-md bg-secondary/40 px-2.5 py-1.5">
                        <GitBranch className="h-3.5 w-3.5 text-primary shrink-0" />
                        <span className="font-mono text-xs text-foreground font-medium">{versionInfo.branch || "---"}</span>
                      </div>
                      <div className="flex items-center gap-1.5 rounded-md bg-secondary/40 px-2.5 py-1.5">
                        <GitCommitHorizontal className="h-3.5 w-3.5 text-primary shrink-0" />
                        <span className="font-mono text-xs text-primary font-bold">{versionInfo.commit || "---"}</span>
                      </div>
                    </div>
                    {(versionInfo.commitMessage || versionInfo.commitDate) && (
                      <div className="flex flex-col gap-0.5 ml-0.5">
                        {versionInfo.commitMessage && (
                          <p className="text-xs text-foreground">{versionInfo.commitMessage}</p>
                        )}
                        {versionInfo.commitDate && (
                          <p className="text-xs text-muted-foreground">
                            {versionInfo.commitAuthor && `${versionInfo.commitAuthor} - `}{versionInfo.commitDate}
                          </p>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Branch selector */}
                  <div className="flex flex-col gap-2 rounded-lg border border-border/50 bg-secondary/20 p-3">
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <GitBranch className="h-3.5 w-3.5 text-primary" />
                        <p className="text-xs font-medium text-foreground">Branche cible</p>
                      </div>
                      <Button variant="ghost" size="sm" onClick={fetchBranches} disabled={isFetchingBranches} className="h-6 px-2 text-xs">
                        <RefreshCw className={cn("h-3 w-3 mr-1", isFetchingBranches && "animate-spin")} />
                        Actualiser
                      </Button>
                    </div>
                    <div className="relative">
                      <select
                        id="git-branch"
                        name="git-branch"
                        value={selectedBranch}
                        onChange={(e) => setSelectedBranch(e.target.value)}
                        disabled={isUpdating || isFetchingBranches}
                        className="w-full appearance-none rounded-md border border-border bg-background px-3 py-2 pr-8 text-sm font-mono text-foreground focus:outline-none focus:ring-2 focus:ring-primary/50 disabled:opacity-50"
                      >
                        {!gitBranches && <option value="">Chargement des branches...</option>}
                        {gitBranches?.branches.map((branch) => (
                          <option key={branch} value={branch}>
                            {branch}{branch === versionInfo.branch ? " (actuelle)" : ""}
                          </option>
                        ))}
                      </select>
                      <ChevronDown className="absolute right-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground pointer-events-none" />
                    </div>
                    {selectedBranch && selectedBranch !== versionInfo.branch && (
                      <p className="text-xs text-warning flex items-center gap-1">
                        <AlertTriangle className="h-3 w-3" />
                        {"Changement de branche"}: {versionInfo.branch} {"→"} {selectedBranch}
                      </p>
                    )}
                  </div>

                  {/* Refresh button to check for new commits */}
                  <Button
                    variant="outline" size="sm"
                    onClick={handleRefreshCommits}
                    disabled={isCheckingVersion}
                    className="w-full gap-2 bg-transparent"
                  >
                    <RefreshCw className={cn("h-3.5 w-3.5", isCheckingVersion && "animate-spin")} />
                    {isCheckingVersion ? "Verification..." : "Verifier les mises a jour"}
                  </Button>

                  {versionInfo.updateAvailable && (
                    <div className="flex flex-col gap-2">
                      <Alert className="border-success/50 bg-success/10">
                        <Download className="h-4 w-4 text-success" />
                        <AlertDescription className="text-success text-xs">
                          {versionInfo.commitsBehind} commit(s) disponible(s)
                        </AlertDescription>
                      </Alert>
                      {versionInfo.latestCommits && versionInfo.latestCommits.length > 0 && (
                        <div className="rounded-md border border-border/50 bg-secondary/20 overflow-hidden">
                          <div className="flex items-center justify-between px-3 pt-2 pb-1">
                            <p className="text-xs text-muted-foreground font-medium uppercase tracking-wider">
                              Commits disponibles (cliquer pour selectionner)
                            </p>
                            {selectedCommit && (
                              <button
                                onClick={() => setSelectedCommit("")}
                                className="text-xs text-primary hover:underline"
                              >
                                Dernier commit
                              </button>
                            )}
                          </div>
                          <div className="flex flex-col">
                            {versionInfo.latestCommits.map((c) => (
                              <button
                                key={c.hash}
                                onClick={() => setSelectedCommit(selectedCommit === c.hash ? "" : c.hash)}
                                className={cn(
                                  "flex items-start gap-2 px-3 py-1.5 border-t border-border/30 text-left transition-all hover:bg-primary/5",
                                  selectedCommit === c.hash && "bg-primary/10 border-primary/30"
                                )}
                              >
                                <span className={cn(
                                  "font-mono text-xs shrink-0 mt-0.5",
                                  selectedCommit === c.hash ? "text-primary font-bold" : "text-primary"
                                )}>
                                  {c.hash.slice(0, 7)}
                                </span>
                                <div className="flex-1 min-w-0">
                                  <p className="text-xs text-foreground truncate">{c.message}</p>
                                  <p className="text-xs text-muted-foreground">{c.author} - {c.date}</p>
                                </div>
                                {selectedCommit === c.hash && (
                                  <CheckCircle2 className="h-3.5 w-3.5 text-primary shrink-0 mt-0.5" />
                                )}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Button onClick={handleUpdate} disabled={isUpdating} className="flex-1 gap-2 text-xs">
                      {isUpdating ? <Loader2 className="h-4 w-4 animate-spin shrink-0" /> : <Download className="h-4 w-4 shrink-0" />}
                      <span className="truncate">{isUpdating ? "Mise a jour..." : selectedCommit ? `Deployer ${selectedCommit.slice(0, 7)}` : "Mettre a jour"}</span>
                    </Button>
                    <Button variant="outline" onClick={handleRestartServices} disabled={isRestarting} className="gap-2 bg-transparent text-xs shrink-0">
                      {isRestarting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RotateCcw className="h-4 w-4" />}
                      Redemarrer
                    </Button>
                  </div>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">Chargement...</p>
              )}

              {(updateOutput || updateResult || isUpdating) && (
                <div className="flex flex-col rounded-lg border border-border/50 bg-[hsl(var(--card))] overflow-hidden">
                  {/* Terminal header */}
                  <div className="flex items-center gap-2 px-3 py-2 bg-secondary/30 border-b border-border/30">
                    <div className="flex gap-1.5">
                      <div className="h-2.5 w-2.5 rounded-full bg-destructive/60" />
                      <div className="h-2.5 w-2.5 rounded-full bg-warning/60" />
                      <div className="h-2.5 w-2.5 rounded-full bg-success/60" />
                    </div>
                    <Terminal className="h-3.5 w-3.5 text-muted-foreground ml-1" />
                    <span className="text-xs font-medium font-mono text-muted-foreground">theia@pi ~ update</span>
                    {updateResult?.status === "success" && (
                      <Badge variant="outline" className="ml-auto h-4 text-2xs border-success/50 text-success">EXIT 0</Badge>
                    )}
                    {updateResult?.status === "error" && (
                      <Badge variant="outline" className="ml-auto h-4 text-2xs border-destructive/50 text-destructive">EXIT 1</Badge>
                    )}
                    {isUpdating && !updateResult && (
                      <div className="ml-auto flex items-center gap-1.5">
                        <Loader2 className="h-3 w-3 animate-spin text-primary" />
                        <span className="text-2xs text-primary font-mono">RUNNING</span>
                      </div>
                    )}
                  </div>

                  {/* Steps + output */}
                  <ScrollArea className="h-56">
                    <div className="p-3 flex flex-col gap-2">
                      {/* Step-by-step process view */}
                      {updateResult?.steps && updateResult.steps.length > 0 ? (
                        updateResult.steps.map((step, i) => (
                          <div key={i} className="flex flex-col">
                            <div className="flex items-center gap-2">
                              {step.status === "done" && <CheckCircle2 className="h-3 w-3 text-success shrink-0" />}
                              {step.status === "error" && <AlertTriangle className="h-3 w-3 text-destructive shrink-0" />}
                              {step.status === "running" && <Loader2 className="h-3 w-3 animate-spin text-primary shrink-0" />}
                              {step.status === "pending" && <div className="h-3 w-3 rounded-full border border-border/50 shrink-0" />}
                              <span className="text-xs text-success font-mono font-bold select-none">$</span>
                              <code className="text-xs font-mono text-foreground">{step.name}</code>
                            </div>
                            {step.output && (
                              <pre className="ml-5 mt-0.5 text-xs font-mono text-muted-foreground whitespace-pre-wrap leading-relaxed pl-2 border-l border-border/30">{stripAnsi(step.output)}</pre>
                            )}
                          </div>
                        ))
                      ) : updateResult?.commands && updateResult.commands.length > 0 ? (
                        /* Fallback: simple commands list if no steps */
                        <div className="flex flex-col gap-0.5">
                          {updateResult.commands.map((cmd, i) => (
                            <div key={i} className="flex items-center gap-2">
                              <CheckCircle2 className="h-3 w-3 text-success shrink-0" />
                              <span className="text-xs text-success font-mono font-bold select-none">$</span>
                              <code className="text-xs font-mono text-foreground">{cmd}</code>
                            </div>
                          ))}
                        </div>
                      ) : isUpdating ? (
                        <div className="flex items-center gap-2">
                          <Loader2 className="h-3 w-3 animate-spin text-primary" />
                          <span className="text-xs font-mono text-muted-foreground">Connexion au serveur...</span>
                        </div>
                      ) : null}

                      {/* Raw output */}
                      {updateOutput && !updateResult?.steps && (
                        <pre className="text-xs font-mono text-muted-foreground whitespace-pre-wrap leading-relaxed mt-1 pt-1 border-t border-border/20">{stripAnsi(updateOutput)}</pre>
                      )}
                    </div>
                  </ScrollArea>

                  {/* New commits pulled */}
                  {updateResult?.commits && updateResult.commits.length > 0 && (
                    <div className="border-t border-success/20 bg-success/5">
                      <p className="text-xs text-success font-medium uppercase tracking-wider px-3 pt-2 pb-1">
                        Commits integres ({updateResult.commits.length})
                      </p>
                      <div className="flex flex-col">
                        {updateResult.commits.map((c) => (
                          <div key={c.hash} className="flex items-start gap-2 px-3 py-1.5 border-t border-success/20">
                            <span className="font-mono text-xs text-success shrink-0 mt-0.5">{c.hash.slice(0, 7)}</span>
                            <div className="flex-1 min-w-0">
                              <p className="text-xs text-foreground truncate">{c.message}</p>
                              <p className="text-xs text-muted-foreground">{c.author} - {c.date}</p>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </CardContent>
          </Card>

          {/* ── Timezone ── */}
          <Card className="border-border/50 bg-card">
            <CardHeader>
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                  <Clock className="h-5 w-5 text-primary" />
                </div>
                <div className="flex-1 min-w-0">
                  <CardTitle className="text-base">Fuseau horaire</CardTitle>
                  <CardDescription className="truncate">{currentTz || "---"}</CardDescription>
                  {currentLocalTime && (
                    <CardDescription className="truncate font-mono text-xs">{currentLocalTime}</CardDescription>
                  )}
                </div>
                <Button variant="outline" size="sm" onClick={fetchTimezone} className="bg-transparent shrink-0">
                  <RefreshCw className="h-4 w-4" />
                </Button>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <div>
                <Label htmlFor="tz-search" className="text-xs text-muted-foreground mb-1 block">Rechercher un fuseau</Label>
                <Input
                  id="tz-search"
                  name="tz-search"
                  value={tzSearch}
                  onChange={(e) => setTzSearch(e.target.value)}
                  placeholder="Ex: Paris, Tokyo, New_York..."
                  className="h-8 text-xs bg-transparent"
                />
              </div>
              {tzList.length > 0 && (
                <div>
                  <span id="tz-list-label" className="text-xs text-muted-foreground mb-1 block font-medium">Fuseau horaire</span>
                  <ScrollArea className="h-32 rounded-md border border-border/50" role="listbox" aria-labelledby="tz-list-label">
                    <div className="p-1">
                      {tzList
                        .filter(tz => !tzSearch || tz.toLowerCase().includes(tzSearch.toLowerCase()))
                        .slice(0, 50)
                        .map(tz => (
                          <button
                            key={tz}
                            onClick={() => setSelectedTz(tz)}
                            className={cn(
                              "w-full text-left px-2 py-1 rounded text-xs transition-colors",
                              selectedTz === tz ? "bg-primary text-primary-foreground" : "hover:bg-secondary/50 text-foreground"
                            )}
                          >
                            {tz}
                          </button>
                        ))}
                    </div>
                  </ScrollArea>
                </div>
              )}
              <div className="flex items-center gap-2">
                <Badge variant="outline" className="text-xs font-mono">{selectedTz || currentTz}</Badge>
                <Button
                  onClick={handleSetTimezone}
                  disabled={isSavingTz || !selectedTz || selectedTz === currentTz}
                  size="sm"
                  className="ml-auto gap-1"
                >
                  {isSavingTz ? <Loader2 className="h-3 w-3 animate-spin" /> : <CheckCircle2 className="h-3 w-3" />}
                  Appliquer
                </Button>
              </div>
              {tzMessage && (
                <Alert variant={tzMessage.type === "error" ? "destructive" : "default"} className="py-2">
                  <AlertDescription className="text-xs">{tzMessage.text}</AlertDescription>
                </Alert>
              )}
            </CardContent>
          </Card>

          {/* ── Backups ── */}
          <Card className="border-border/50 bg-card">
            <CardHeader>
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                  <Archive className="h-5 w-5 text-primary" />
                </div>
                <div>
                  <CardTitle className="text-base">Sauvegardes</CardTitle>
                  <CardDescription>Sauvegarde des donnees missions</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <p className="text-xs text-muted-foreground">
                {"Archive le dossier"} <code className="bg-secondary px-1 rounded text-foreground">/opt/theia/data/</code> {"contenant toutes les missions, captures, logs et configurations. Utilisez la restauration pour recuperer vos donnees apres un crash ou reinstallation."}
              </p>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Button onClick={handleCreateBackup} disabled={isCreatingBackup} className="flex-1 gap-2">
                  {isCreatingBackup ? <Loader2 className="h-4 w-4 animate-spin" /> : <HardDrive className="h-4 w-4" />}
                  {isCreatingBackup ? "Sauvegarde..." : "Creer une sauvegarde"}
                </Button>
                {/* The case that matters: the card died, the hub was rebuilt, and the only
                    copy is the one sitting on a laptop. Restore could not reach it. */}
                <Button
                  variant="outline"
                  onClick={() => backupFileRef.current?.click()}
                  disabled={isUploadingBackup}
                  className="flex-1 gap-2"
                >
                  {isUploadingBackup ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
                  {isUploadingBackup ? "Import..." : "Importer une sauvegarde"}
                </Button>
                <input
                  ref={backupFileRef}
                  type="file"
                  accept=".tar.gz,application/gzip"
                  className="hidden"
                  onChange={handleUploadBackup}
                />
              </div>

              {backupMessage && (
                <Alert className="border-muted">
                  <CheckCircle2 className="h-4 w-4" />
                  <AlertDescription className="text-xs">{backupMessage}</AlertDescription>
                </Alert>
              )}

              {backups.length > 0 && (
                <div className="flex flex-col gap-2">
                  <p className="text-xs text-muted-foreground font-medium uppercase tracking-wider">Sauvegardes existantes</p>
                  <ScrollArea className="h-40">
                    <div className="flex flex-col gap-2">
                      {backups.map((backup) => (
                        <div key={backup.filename} className="flex items-center justify-between rounded-md bg-secondary/50 p-2">
                          <div className="flex-1 min-w-0">
                            <p className="text-xs font-mono text-foreground truncate">{backup.filename}</p>
                            <p className="text-xs text-muted-foreground">
                              {backup.size > 0 ? `${(backup.size / 1024 / 1024).toFixed(2)} Mo` : "Vide"}
                            </p>
                          </div>
                          <div className="flex gap-1 shrink-0">
                            {/* A backup that never leaves the SD card does not protect against
                                the SD card. Until now the only way off the hub was scp. */}
                            <Button asChild size="icon" variant="ghost" className="min-h-[36px] min-w-[36px] text-primary">
                              <a
                                href={`${backendOrigin()}/api/config/backups/download/${encodeURIComponent(backup.filename)}`}
                                download={backup.filename}
                                title="Telecharger hors du Raspberry"
                                aria-label={`Telecharger ${backup.filename}`}
                              >
                                <Download className="h-3 w-3" />
                              </a>
                            </Button>
                            <Button size="icon" variant="ghost" className="min-h-[36px] min-w-[36px] text-primary"
                              onClick={() => handleRestoreBackup(backup.filename)} title="Restaurer">
                              <RotateCcw className="h-3 w-3" />
                            </Button>
                            <Button size="icon" variant="ghost" className="min-h-[40px] min-w-[40px] text-destructive"
                              onClick={() => handleDeleteBackup(backup.filename)} title="Supprimer">
                              <Trash2 className="h-3 w-3" />
                            </Button>
                          </div>
                        </div>
                      ))}
                    </div>
                  </ScrollArea>
                </div>
              )}
            </CardContent>
          </Card>

          {/* ── Power Controls ── */}
          <Card className="border-border/50 bg-card lg:col-span-2">
            <CardHeader>
              <div className="flex min-w-0 items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-destructive/10">
                  <Power className="h-5 w-5 text-destructive" />
                </div>
                <div>
                  <CardTitle className="text-base">Alimentation</CardTitle>
                  <CardDescription>Demarrage et arret du systeme</CardDescription>
                </div>
              </div>
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              {systemMessage && (
                <Alert className="border-warning/50 bg-warning/10">
                  <AlertTriangle className="h-4 w-4 text-warning" />
                  <AlertDescription className="text-warning text-xs">{systemMessage}</AlertDescription>
                </Alert>
              )}
              <div className="flex flex-col gap-3 sm:flex-row">
                <Button onClick={handleReboot} disabled={isRebooting || isShuttingDown} variant="outline" className="gap-2 bg-transparent flex-1">
                  {isRebooting ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                  Redemarrer
                </Button>
                <Button onClick={handleShutdown} disabled={isRebooting || isShuttingDown} variant="destructive" className="gap-2 flex-1">
                  {isShuttingDown ? <Loader2 className="h-4 w-4 animate-spin" /> : <PowerOff className="h-4 w-4" />}
                  Eteindre
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* ── Comptes utilisateurs ── */}
          <UserManagement />

          {/* ── Configuration SMS ── */}
          <SmsConfig />

  {/* ── Licence ── */}
          <Card className="border-border/50 bg-card lg:col-span-2">
            <CardHeader>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                    <Scale className="h-5 w-5 text-primary" />
                  </div>
                  <div className="min-w-0">
                    <CardTitle className="text-base">Licence</CardTitle>
                    <CardDescription className="truncate">{"Propriete intellectuelle"}</CardDescription>
                  </div>
                </div>
                <Button variant="outline" size="sm" onClick={() => setShowLicence(!showLicence)} className="bg-transparent gap-2 shrink-0">
                  <ChevronRight className={cn("h-4 w-4 transition-transform", showLicence && "rotate-90")} />
                  {showLicence ? "Masquer" : "Voir"}
                </Button>
              </div>
            </CardHeader>
            {showLicence && (
              <CardContent>
                <ScrollArea className="h-[300px]">
                  <pre className="whitespace-pre-wrap text-xs font-mono text-muted-foreground leading-relaxed p-4 rounded-lg bg-muted/30 border border-border/30">
{`THEIA - Surveillance IoT Hub
Licence proprietaire - Tous droits reserves

Copyright (c) 2026 Yoann ETE.

AVIS DE PROPRIETE INTELLECTUELLE

Ce logiciel, incluant sans limitation son code source, son architecture,
ses algorithmes, ses interfaces utilisateur, sa documentation et tous les
materiaux associes (ci-apres "le Logiciel"), est la propriete exclusive
de Yoann ETE.

RESTRICTIONS

Sauf accord ecrit prealable du titulaire des droits, il est STRICTEMENT
INTERDIT de :

1. Reproduire, copier ou dupliquer tout ou partie du Logiciel
2. Distribuer, publier ou rendre accessible le Logiciel a des tiers
3. Modifier, adapter, traduire ou creer des oeuvres derivees du Logiciel
4. Decompiler, desassembler ou tenter d'extraire le code source
5. Utiliser le Logiciel a des fins commerciales
6. Sous-licencier, louer ou preter le Logiciel
7. Retirer ou modifier les mentions de propriete intellectuelle

LIMITATION DE RESPONSABILITE

LE LOGICIEL EST FOURNI "EN L'ETAT", SANS GARANTIE D'AUCUNE SORTE.

CONTACT : theiahub.contact@gmail.com`}
                  </pre>
                </ScrollArea>
              </CardContent>
            )}
          </Card>

          {/* ── Guide d'utilisation ── */}
          <Card className="border-border/50 bg-card lg:col-span-2">
            <CardHeader>
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
                    <BookOpen className="h-5 w-5 text-primary" />
                  </div>
                  <div className="min-w-0">
                    <CardTitle className="text-base">{"Guide d'utilisation"}</CardTitle>
                    <CardDescription>Notice complete de chaque page et fonctionnalite</CardDescription>
                  </div>
                </div>
                <Button variant="outline" size="sm" onClick={() => setShowGuide(!showGuide)} className="bg-transparent gap-2 shrink-0">
                  <ChevronRight className={cn("h-4 w-4 transition-transform", showGuide && "rotate-90")} />
                  {showGuide ? "Masquer" : "Ouvrir le guide"}
                </Button>
              </div>
            </CardHeader>
            {showGuide && (
              <CardContent>
                <div className="flex flex-col gap-2">
                  {[
                    {
                      id: "dashboard", icon: Globe, title: "Dashboard",
                      content: `Vue d'ensemble du systeme en temps reel :
- Etat Raspberry Pi : CPU, RAM, disque, temperature (seuils vert/orange/rouge)
- Connexion internet : debit, ping, IP locale
- Etat GPS : satellites, precision, position
- Etat LoRa RX : port serie, RSSI lisse (moyenne glissante), paquets recus/erreurs
- Section alertes actives : batterie faible, signal faible, device offline
- Notifications systeme via la cloche dans le sidebar (pas les detections)`
                    },
                    {
                      id: "missions", icon: Terminal, title: "Missions",
                      content: `Gestion complete des missions de surveillance terrain :
- Creation : nom, description, coordonnees GPS du centre, zoom
- Zones de detection : dessin de polygones sur la carte, labellisation
- Assignation des capteurs TX aux zones (cote A/B)
- Placement capteurs sur la carte avec orientation (azimuth)
- Mode FOV : affiche le champ de vision de chaque capteur
- Mode Position : estimation de position par triangulation multi-capteurs
- Mode visualisateur plein ecran : carte grand format + barre TX compacte
- Mode timelapse : replay des detections sur une plage horaire
- Heatmap des evenements accumules
- Sourdine : masquer un capteur du feed sans le retirer de la mission
- Son de detection : bouton volume (on/off) pour jouer un ping radar a chaque detection
  Le son est genere via Web Audio API, throttle 1x/2s. Etat persiste en localStorage.
- Export CSV de tous les evenements de la mission
- Detection temps reel : distance, direction, vitesse par capteur`
                    },
                    {
                      id: "sensors", icon: Signal, title: "Capteurs (Devices)",
                      content: `Gestion et provisioning des capteurs LoRa TX :

Types de capteurs supportes :
- LD2450 : radar mmWave HLK, 3 cibles, x/y/vitesse, FOV 120deg, portee 6m
- C4001 : radar Gravity, profondeur uniquement, FOV 60deg, portee 8m
- Gravity MW V2 : radar micro-ondes presence, FOV configurable 15-120deg, portee 2-16m
- XAVER 400 : radar through-wall via BNC (script Python), FOV 120deg, portee 8m
- RX : recepteur multi-TX avec ecran OLED

Nouveau capteur (flash firmware) :
  1. Brancher l'ESP32 en USB sur le Pi
  2. Cliquer "Nouveau capteur" et configurer TX_ID + type
  3. Selectionner le port USB (identifie par fabricant, VID/PID)
  4. Les ports deja utilises par un device sont indiques
  5. Compiler & Flash : console temps reel du processus
  6. Le device est automatiquement enregistre en base

Configuration Gravity MW V2 :
- Apres placement sur la carte, un dialog permet de configurer :
- Presets de surface : Libre, PVC, Porte bois, Mur platre, Beton leger, Beton arme
- Ajustement manuel : portee effective (2-16m) et FOV (15-120deg)
- Le cone de detection s'adapte visuellement aux parametres

Monitoring en temps reel : statut en ligne/hors ligne, RSSI, batterie (voltage)
Attribution a une mission et zone de surveillance
Suppression de devices obsoletes`
                    },
                    {
                      id: "logs", icon: Terminal, title: "Logs",
                      content: `Deux onglets de visualisation :
- Applicatif : logs de l'application THEIA (bridges, detections, firmware, erreurs)
  - Filtres par source (bridge, device, firmware, system) et niveau (info, warning, error)
  - Recherche textuelle
  - Export CSV
- Systeme (Pi) : logs journalctl du service theia-api en temps reel
  - Rafraichissement automatique
  - Utile pour diagnostiquer les problemes de demarrage ou de crash`
                    },
                    {
                      id: "notifications", icon: AlertTriangle, title: "Notifications et Alertes",
                      content: `Systeme d'alertes multi-canal :

Cloche (sidebar) -- systeme uniquement :
- Badge avec nombre de notifications non lues
- Batterie critique (< 3.3V), batterie faible (< 3.5V)
- Signal RSSI faible (< -90dBm), device hors ligne (> 120s)
- Anti-spam : max 1 notification du meme type par device par heure
- Les alertes de detection n'apparaissent PAS dans la cloche

Son de detection (missions) :
- Bouton volume dans chaque mission (a cote de la cloche push)
- Ping radar synthetique a chaque detection en temps reel
- Throttle 1x/2s, etat on/off persiste

Notifications Push (par mission) :
- Activer dans chaque mission via le bouton cloche (icone)
- Configurer : canaux (Web Push, SMS), cooldown anti-spam, zones filtrees
- Web Push : le panneau affiche le statut de souscription et un bouton "Test push"
- Sur iPhone, ajoutez THEIA a l'ecran d'accueil pour les notifications en arriere-plan
- Le service worker gere l'affichage et le clic pour ouvrir la mission

SMS / ntfy :
- Configurer dans Administration > Configuration SMS/Notifications
- 3 providers : Free Mobile (gratuit), Twilio, ntfy.sh
- Bouton "Test" pour verifier que les SMS arrivent

Retention des donnees :
- Purge automatique toutes les 6h (events 90j, logs 30j, batterie 60j, notifications 30j)
- Configurable via variables d'environnement RETENTION_*_DAYS
- Protege la carte SD du Pi contre la saturation sur le terrain`
                    },
                    {
                      id: "auth", icon: Shield, title: "Authentification et Comptes",
                      content: `Systeme d'authentification integre :

Comptes utilisateurs :
- Compte admin par defaut : admin / admin (changez le mot de passe !)
- Deux roles : admin (acces complet) et viewer (lecture seule)
- Les viewers n'ont pas acces a l'administration, au firmware, ni au reboot
- Gestion des comptes dans Administration > Gestion des comptes

Acces reseau :
- THEIA est accessible sur le reseau local (WiFi/Ethernet du Pi)
- Pour un acces distant, utilisez Tailscale (VPN) :
  1. Invitez l'utilisateur sur votre tailnet (login.tailscale.com/admin/users)
  2. Il installe Tailscale sur son appareil
  3. Creez-lui un compte THEIA (admin ou viewer)
  4. Il accede au dashboard via l'IP Tailscale du Pi (100.x.x.x:3000)

Securite :
- Tokens JWT stockes en cookie HTTP-only + header Authorization
- Mots de passe hashes en PBKDF2-SHA256 avec salt
- Session expire apres 7 jours`
                    },
                    {
                      id: "config", icon: Terminal, title: "Administration",
                      content: `Configuration du Raspberry Pi depuis la webapp :
- Wi-Fi : scan des reseaux, connexion avec mot de passe, reseaux sauvegardes
- Ethernet : statut et IP
- Tailscale VPN : activation/desactivation, exit node, peers connectes
- Gestion Git : branches, historique des commits, mise a jour
- Mise a jour SSE : git stash + pull + install.sh + restart (progression temps reel)
- Sauvegardes : creation, restauration, suppression des backups de la base
- Retention des donnees : purge automatique configurable (env vars RETENTION_*_DAYS)
- Gestion des comptes : creer/supprimer des utilisateurs, changer roles et mots de passe
- Configuration SMS/Notifications : choisir le provider et tester
- Systeme : redemarrage des services, reboot, arret du Pi
- Guide d'utilisation (cette section)
- Licence logicielle
- Page A propos (accessible a tous les utilisateurs)`
                    },
                  ].map((section) => (
                    <button
                      key={section.id}
                      onClick={() => setGuideSection(guideSection === section.id ? null : section.id)}
                      className="w-full text-left"
                    >
                      <div className={cn(
                        "flex items-center gap-3 rounded-md border border-border/50 p-3 transition-colors",
                        guideSection === section.id ? "bg-secondary/50" : "hover:bg-secondary/30"
                      )}>
                        <section.icon className="h-4 w-4 text-primary shrink-0" />
                        <span className="text-sm font-medium text-foreground flex-1">{section.title}</span>
                        <ChevronRight className={cn("h-4 w-4 text-muted-foreground transition-transform", guideSection === section.id && "rotate-90")} />
                      </div>
                      {guideSection === section.id && (
                        <div className="mt-1 rounded-md border border-border/30 bg-muted/20 p-4">
                          <p className="text-xs text-muted-foreground leading-relaxed whitespace-pre-line">{section.content}</p>
                        </div>
                      )}
                    </button>
                  ))}
                </div>
              </CardContent>
            )}
          </Card>


        </div>
      </main>
    </>
  )
}



