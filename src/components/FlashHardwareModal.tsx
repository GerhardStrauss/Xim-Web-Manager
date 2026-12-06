import React, { useState, useEffect } from 'react';
import { 
  X, 
  Zap, 
  CheckCircle2, 
  AlertTriangle, 
  Download, 
  RefreshCw, 
  Sliders, 
  Terminal, 
  Radio,
  Usb,
  Bluetooth,
  Info,
  Plus,
  Smartphone
} from 'lucide-react';
import { XimProfile } from '../types';
import { ximService, TransportDiagnostics } from '../services/ximService';

interface Props {
  isOpen: boolean;
  onClose: () => void;
  profile: XimProfile;
  deviceState: 'disconnected' | 'connecting' | 'connected';
  deviceName: string | null;
  onFlashComplete?: (slotIndex: number) => void;
  onConnectSerial?: () => Promise<void>;
  onConnectWebUSB?: () => Promise<void>;
  onConnectBLE?: () => Promise<void>;
  onOpenApkModal?: () => void;
}

export const FlashHardwareModal: React.FC<Props> = ({
  isOpen,
  onClose,
  profile,
  deviceState,
  deviceName,
  onFlashComplete,
  onConnectSerial,
  onConnectWebUSB,
  onConnectBLE,
  onOpenApkModal
}) => {
  const [selectedSlot, setSelectedSlot] = useState<number>(0);
  const [selectedPlatform, setSelectedPlatform] = useState<string>('Xbox One');
  const [status, setStatus] = useState<'idle' | 'flashing' | 'success' | 'error'>('idle');
  const [progress, setProgress] = useState<number>(0);
  const [logs, setLogs] = useState<string[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [showTechnicalDetails, setShowTechnicalDetails] = useState<boolean>(false);
  const [diagnostics, setDiagnostics] = useState<TransportDiagnostics>(() => ximService.getDiagnostics());
  const [testLedFeedback, setTestLedFeedback] = useState<string | null>(null);
  const [rxStream, setRxStream] = useState<string[]>(() => ximService.getRxHistory());
  const [txStream, setTxStream] = useState<string[]>(() => ximService.getTxHistory());
  const [isProbing, setIsProbing] = useState<boolean>(false);
  const [customBleUuid, setCustomBleUuid] = useState<string>('');
  const [customUuidSaved, setCustomUuidSaved] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setDiagnostics(ximService.getDiagnostics());
      setRxStream(ximService.getRxHistory());
      setTxStream(ximService.getTxHistory());
      setStatus('idle');
      setErrorMessage(null);
      setTestLedFeedback(null);
    }
  }, [isOpen, deviceState, deviceName]);

  useEffect(() => {
    if (!isOpen) return;
    const handleRx = () => {
      setRxStream(ximService.getRxHistory());
      setDiagnostics({ ...ximService.getDiagnostics() });
    };
    const handleTx = () => {
      setTxStream(ximService.getTxHistory());
      setDiagnostics({ ...ximService.getDiagnostics() });
    };
    ximService.addRxListener(handleRx);
    ximService.addTxListener(handleTx);
    return () => {
      ximService.removeRxListener(handleRx);
      ximService.removeTxListener(handleTx);
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const isControllerSpoof = diagnostics.transportType === 'web-usb-passthrough';
  const isBleReadOnly = deviceState === 'connected' && !diagnostics.canWriteHardware && !isControllerSpoof;
  const isHardwareWritable = deviceState === 'connected' && diagnostics.canWriteHardware && !isControllerSpoof;

  const handleAddCustomBleUuid = () => {
    if (!customBleUuid.trim()) return;
    ximService.addCustomBleServiceUuid(customBleUuid);
    setCustomUuidSaved(`Saved custom BLE Service UUID "${customBleUuid.trim()}". Now tap "Reconnect BLE with All Services" below!`);
    setCustomBleUuid('');
  };

  const handleTestSingleOpcode = async (cmd: number) => {
    const cmdHex = `0x${cmd.toString(16).padStart(2, '0')}`;
    setTestLedFeedback(`Sending single 8-byte CRC-32 framed command ${cmdHex} ([crc32, ${cmdHex}, 0x00, 0x00, 0x00])...`);
    const res = await ximService.sendSingleCrcOpcode(cmd, 0x00, 0x00, 0x00);
    setDiagnostics({ ...ximService.getDiagnostics() });
    setRxStream(ximService.getRxHistory());
    setTxStream(ximService.getTxHistory());
    if (res.rxReceived) {
      setTestLedFeedback(`Command ${cmdHex} received XIM4 RX response: ${res.latestRx || 'check green RX log below'}`);
    } else {
      setTestLedFeedback(`Command ${cmdHex} sent, but 0 new RX packets arrived within 350ms (check if XIM4 LED changed color).`);
    }
  };

  const handleTestLedPing = async () => {
    setTestLedFeedback('Transmitting 8-byte XIM4 CRC-32 framed RGB LED pulse & slot select commands (init=0xFF)...');
    const ok = await ximService.syncProfileToHardware(profile, selectedSlot);
    const updatedDiag = ximService.getDiagnostics();
    setDiagnostics({ ...updatedDiag });
    setRxStream(ximService.getRxHistory());
    setTxStream(ximService.getTxHistory());
    if (ok && !isControllerSpoof) {
      setTestLedFeedback(
        `Confirmed ${updatedDiag.txBytesConfirmed || 0} total CRC-32 framed bytes written across native RFCOMM bridge! Check the decoded [RX <- XIM4] responses below.`
      );
    } else if (isControllerSpoof) {
      setTestLedFeedback('WARNING: USB port is currently spoofing your Controller (Passthrough Mode). Put XIM4 into Wired Configuration Mode (press P during rainbow boot) first!');
    } else {
      setTestLedFeedback('0 bytes written: Connect via Native Android APK Bluetooth Classic SPP or USB-OTG first!');
    }
  };

  const handleProbeProtocol = async () => {
    setIsProbing(true);
    setTestLedFeedback('Running safe CRC-32 opcode scan (opens with 0x00, skips 0x01 lock command, and uses 0x00 liveness pings)...');
    try {
      const res = await ximService.probeXim4Protocol();
      const updatedDiag = ximService.getDiagnostics();
      setDiagnostics({ ...updatedDiag });
      setRxStream(ximService.getRxHistory());
      setTxStream(ximService.getTxHistory());
      const newRx = res.rxPacketsAfter - res.rxPacketsBefore;
      const ackInfo =
        res.ackedCommands.length > 0
          ? `ACK/DATA: ${res.ackedCommands.join(', ')}`
          : 'No ACKs';
      const nackInfo =
        res.nackedCommands.length > 0
          ? ` | NACK(0xFF): ${res.nackedCommands.join(', ')}`
          : '';
      const silentInfo =
        res.silentCommands && res.silentCommands.length > 0
          ? ` | Silent (Alive): ${res.silentCommands.join(', ')}`
          : '';
      const haltInfo = res.haltedOnCommand
        ? ` | Halted at ${res.haltedOnCommand}`
        : ' | XIM4 stayed alive through entire scan!';
      setTestLedFeedback(
        `Probe sent ${res.framesSent} packets (${res.txBytesConfirmed}B). Received ${newRx} XIM4 responses! ${ackInfo}${nackInfo}${silentInfo}${haltInfo}`
      );
    } catch (e: any) {
      setTestLedFeedback(`Probe error: ${e?.message || 'Failed to probe hardware'}`);
    } finally {
      setIsProbing(false);
    }
  };

  const handleStartFlash = async () => {
    setStatus('flashing');
    setProgress(5);
    setErrorMessage(null);
    setLogs([`[0%] Initializing XIM4 Hardware Flasher...`]);

    const result = await ximService.flashProfileToHardware(
      profile,
      selectedSlot,
      selectedPlatform,
      (pct, logMsg) => {
        setProgress(pct);
        setLogs(prev => [...prev.slice(-12), `[${pct}%] ${logMsg}`]);
      }
    );

    setDiagnostics({ ...ximService.getDiagnostics() });

    if (result.success) {
      setStatus('success');
      if (onFlashComplete) onFlashComplete(selectedSlot);
    } else {
      setErrorMessage(result.error || 'Hardware did not accept write payload.');
      setStatus('error');
    }
  };

  const [pcBackupInfo, setPcBackupInfo] = useState<{
    originalFileName: string;
    originalBytes: Uint8Array;
    patchedBytes: Uint8Array;
    fileSize: number;
    headerHex: string;
    headerAscii: string;
    crcSchemeDetected: string;
    detectedStrings: string[];
    patchSummary: string;
  } | null>(null);

  const handleUploadPcBackupFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    const rawBytes = new Uint8Array(buf);
    const analysis = ximService.inspectAndPatchPcBackupFile(rawBytes, profile, selectedSlot, selectedPlatform);
    setPcBackupInfo({
      originalFileName: file.name,
      originalBytes: rawBytes,
      ...analysis
    });
  };

  const handleDownloadBinaryBackup = () => {
    let bytesToExport: Uint8Array;
    let fileName: string;

    if (pcBackupInfo) {
      // Re-run patch with latest profile/slot selection on the imported PC Flash Manager backup container
      const refreshed = ximService.inspectAndPatchPcBackupFile(
        pcBackupInfo.originalBytes,
        profile,
        selectedSlot,
        selectedPlatform
      );
      bytesToExport = refreshed.patchedBytes;
      const extMatch = pcBackupInfo.originalFileName.match(/\.[0-9a-zA-Z]+$/);
      const ext = extMatch ? extMatch[0] : '.bin';
      fileName = `patched_${profile.game.replace(/\s+/g, '_').toLowerCase()}_${pcBackupInfo.originalFileName.replace(/\.[0-9a-zA-Z]+$/, '')}${ext}`;
    } else {
      // Standalone 324-byte XIM4 CRC-32 (init=0xFF) framed slot binary
      const rawSlotPayload = ximService.buildXim4SlotPayload(profile, selectedSlot, selectedPlatform);
      bytesToExport = ximService.wrapXim4CrcPacket(rawSlotPayload);
      fileName = `xim4_slot${selectedSlot + 1}_${profile.game.replace(/\s+/g, '_').toLowerCase()}.bin`;
    }

    const blob = new Blob([bytesToExport as unknown as BlobPart], { type: 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  };

  const supportsWebUSB = typeof navigator !== 'undefined' && 'usb' in navigator;

  return (
    <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/85 backdrop-blur-md p-3 md:p-6 overflow-hidden">
      <div className="bg-[#0b0c10] border border-cyan-500/40 rounded-2xl max-w-2xl w-full max-h-[92vh] shadow-[0_0_60px_rgba(6,182,212,0.25)] flex flex-col overflow-hidden relative">
        <div className="absolute inset-0 opacity-[0.03] pointer-events-none" style={{ backgroundImage: 'radial-gradient(#06b6d4 1px, transparent 1px)', backgroundSize: '16px 16px' }}></div>

        {/* Header */}
        <div className="px-6 py-5 border-b border-white/10 flex items-center justify-between bg-black/40 relative z-10 shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-cyan-500/10 border border-cyan-500/30 rounded-xl flex items-center justify-center text-cyan-400">
              <Zap size={22} className="text-cyan-400" />
            </div>
            <div>
              <h2 className="text-white font-mono text-base md:text-lg font-bold tracking-tight uppercase flex items-center gap-2">
                Flash to XIM4 Memory Slot
              </h2>
              <p className="text-slate-400 text-[10px] md:text-xs">
                Direct Hardware Flasher &amp; Two-Way Bluetooth SPP Packet Monitor
              </p>
            </div>
          </div>
          <button 
            onClick={onClose}
            disabled={status === 'flashing'}
            className="text-slate-400 hover:text-white p-1.5 rounded-lg hover:bg-white/5 transition-colors disabled:opacity-30"
          >
            <X size={20} />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 overflow-y-auto space-y-5 text-left relative z-10 custom-scrollbar">

          {/* Hardware Transport Status & Direct Switcher */}
          <div className={`p-4 rounded-xl border text-xs font-mono space-y-3 ${
            isHardwareWritable
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
              : isControllerSpoof
                ? 'bg-amber-500/15 border-amber-500/50 text-amber-300'
                : isBleReadOnly
                  ? 'bg-red-500/10 border-red-500/40 text-red-300'
                  : 'bg-amber-500/10 border-amber-500/30 text-amber-300'
          }`}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <Radio size={16} />
                <span className="font-bold tracking-wider uppercase">
                  {isHardwareWritable
                    ? `Writable Channel Active: ${deviceName}`
                    : isControllerSpoof
                      ? `Controller Passthrough Detected (${deviceName}) — Switch XIM4 to Wired Config Mode!`
                      : isBleReadOnly
                        ? `BLE Read-Only Mode (${deviceName || 'XIM4'})`
                        : 'No Writable Hardware Transport Connected'}
                </span>
              </div>
              <div className="text-[10px] uppercase font-bold px-2 py-0.5 rounded bg-black/40 border border-current shrink-0">
                {isHardwareWritable
                  ? 'WRITE ENABLED'
                  : isControllerSpoof
                    ? 'CONTROLLER SPOOF'
                    : isBleReadOnly
                      ? 'BLE READ-ONLY'
                      : 'DISCONNECTED'}
              </div>
            </div>

            <p className="text-[11px] opacity-90 font-sans leading-relaxed">
              {diagnostics.diagnosticNote}
            </p>

            {/* Live TX / RX Counters */}
            <div className="grid grid-cols-2 gap-2 pt-1">
              <div className="bg-black/50 border border-white/10 rounded-lg p-2 text-[10px]">
                <span className="text-slate-400 block uppercase">Java Socket TX Confirmed:</span>
                <span className="text-cyan-300 font-bold">
                  {diagnostics.txBytesConfirmed || 0} bytes ({diagnostics.txPacketsSent || 0} frames)
                </span>
              </div>
              <div className="bg-black/50 border border-white/10 rounded-lg p-2 text-[10px]">
                <span className="text-slate-400 block uppercase">Incoming XIM4 RX Stream:</span>
                <span className="text-emerald-300 font-bold">
                  {diagnostics.rxPacketsReceived} packets received
                </span>
              </div>
            </div>

            {/* Direct Connection & Probe Buttons */}
            <div className="pt-2 flex flex-wrap items-center gap-2">
              {onConnectSerial && (
                <button
                  type="button"
                  onClick={async () => {
                    await onConnectSerial();
                    setDiagnostics({ ...ximService.getDiagnostics() });
                  }}
                  className="px-3 py-2 bg-cyan-500 text-black hover:bg-cyan-400 rounded-lg text-[10px] font-mono uppercase font-bold transition-colors flex items-center gap-1.5 shadow-[0_0_15px_rgba(6,182,212,0.3)]"
                >
                  <Bluetooth size={13} />
                  <span>1. Bluetooth Classic SPP</span>
                </button>
              )}

              <button
                type="button"
                onClick={handleTestLedPing}
                className="px-3 py-2 bg-white/10 hover:bg-white/20 text-white rounded-lg text-[10px] font-mono uppercase font-bold transition-colors"
              >
                2. Test Slot Sync
              </button>

              <button
                type="button"
                onClick={handleProbeProtocol}
                disabled={isProbing}
                className="px-3 py-2 bg-purple-500/20 border border-purple-400/40 text-purple-200 hover:bg-purple-500/30 rounded-lg text-[10px] font-mono uppercase font-bold transition-colors flex items-center gap-1.5"
              >
                <Terminal size={13} />
                <span>{isProbing ? 'Probing...' : '3. Safe Step Probe (No 0x01)'}</span>
              </button>

              <button
                type="button"
                onClick={() => handleTestSingleOpcode(0x00)}
                className="px-2.5 py-2 bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/30 rounded-lg text-[10px] font-mono uppercase font-bold transition-colors"
              >
                Read 0x00 (44B Info)
              </button>

              <button
                type="button"
                onClick={() => handleTestSingleOpcode(0x04)}
                className="px-2.5 py-2 bg-amber-500/15 border border-amber-500/40 text-amber-300 hover:bg-amber-500/25 rounded-lg text-[10px] font-mono uppercase font-bold transition-colors"
              >
                Test 0x04
              </button>

              <button
                type="button"
                onClick={() => handleTestSingleOpcode(0x06)}
                className="px-2.5 py-2 bg-amber-500/15 border border-amber-500/40 text-amber-300 hover:bg-amber-500/25 rounded-lg text-[10px] font-mono uppercase font-bold transition-colors"
              >
                Test 0x06
              </button>

              {supportsWebUSB && onConnectWebUSB && (
                <button
                  type="button"
                  onClick={async () => {
                    await onConnectWebUSB();
                    setDiagnostics({ ...ximService.getDiagnostics() });
                  }}
                  className="px-3 py-2 bg-white/10 hover:bg-white/20 text-cyan-300 rounded-lg text-[10px] font-mono uppercase font-bold transition-colors flex items-center gap-1.5"
                >
                  <Usb size={13} />
                  <span>USB-OTG (Wired Config)</span>
                </button>
              )}

              {onOpenApkModal && !ximService.isNativeAndroidApp() && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenApkModal();
                  }}
                  className="px-3 py-2 bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 hover:bg-emerald-500/30 rounded-lg text-[10px] font-mono uppercase font-bold transition-colors flex items-center gap-1.5"
                >
                  <Smartphone size={13} />
                  <span>Get Updated Android APK</span>
                </button>
              )}
            </div>

            {testLedFeedback && (
              <div className="text-[10px] bg-black/50 p-2.5 rounded border border-cyan-500/30 text-cyan-300 leading-relaxed break-words">
                {testLedFeedback}
              </div>
            )}

            {/* Live Two-Way Hex Stream (TX & RX) — Wrapped so 44B+ responses never get cut off */}
            {(txStream.length > 0 || rxStream.length > 0) && (
              <div className="text-[10px] bg-black/80 p-2.5 rounded-lg border border-white/10 space-y-2 max-h-60 overflow-y-auto custom-scrollbar">
                <div className="font-bold uppercase text-slate-300 flex items-center justify-between">
                  <span>Live Bluetooth SPP / USB Hex Traffic (Full Wrapped Payload):</span>
                  <button
                    type="button"
                    onClick={() => {
                      ximService.clearPacketHistory();
                      setTxStream([]);
                      setRxStream([]);
                    }}
                    className="text-[9px] text-slate-400 hover:text-white underline"
                  >
                    Clear Log
                  </button>
                </div>
                {txStream.map((line, idx) => (
                  <div key={`tx-${idx}`} className="text-cyan-300/90 break-words whitespace-pre-wrap leading-relaxed">{line}</div>
                ))}
                {rxStream.map((line, idx) => (
                  <div key={`rx-${idx}`} className="text-emerald-400 font-bold break-words whitespace-pre-wrap leading-relaxed bg-emerald-950/30 p-1.5 rounded border border-emerald-500/20">{line}</div>
                ))}
              </div>
            )}
          </div>

          {/* Root Cause Diagnostic Guide for LED & Keyboard/Mouse on Console */}
          <div className="bg-cyan-950/30 border border-cyan-500/30 rounded-xl p-4 space-y-3">
            <div className="flex items-center gap-2 text-cyan-400 font-mono text-xs font-bold uppercase tracking-wider">
              <Info size={16} className="shrink-0" />
              <span>What Your Safe Step Probe Screenshot Just Discovered!</span>
            </div>
            <div className="text-[11px] text-slate-300 leading-relaxed font-sans space-y-2.5">
              <div className="p-2.5 bg-black/40 rounded-lg border border-emerald-500/30">
                <span className="text-emerald-400 font-bold block">
                  1. Opcode 0x00 Returned a 44-Byte ACK (`status:0x00, len:44B`) &amp; Opcode 0x01 Closed/Locked the Session!
                </span>
                In your screenshot, <code className="text-cyan-300">0x00</code> (<code className="text-cyan-300">0e f9 fa 21 00 00 00 00</code>) returned a <b>44-byte XIM4 data packet</b> (<code className="text-emerald-300">2a ab 3e a5 00 00 01 00 ...</code>)! Then <code className="text-amber-300">0x01</code> returned an 8-byte ACK (<code className="text-emerald-300">e9 fc 70 ab 01 00 02 00</code>) and immediately closed/locked the session (which is why <code className="text-amber-300">0x02</code> right after <code className="text-amber-300">0x01</code> got no reply!).
              </div>

              <div className="p-2.5 bg-black/40 rounded-lg border border-amber-500/30">
                <span className="text-amber-400 font-bold block">
                  2. What We Just Updated:
                </span>
                <ul className="list-disc pl-4 mt-1.5 space-y-1 text-slate-200">
                  <li>
                    <b>Removed line truncation on <code className="text-emerald-300">[RX &lt;- XIM4]</code>:</b> All <b>44 bytes</b> of the <code className="text-cyan-300">0x00</code> response (plus ASCII text decode) now wrap across multiple lines so nothing is cut off by <code className="text-slate-400">...</code>!
                  </li>
                  <li>
                    <b>Removed <code className="text-amber-300">0x01</code> from the probe &amp; connection flow:</b> Tapping <b>&quot;Read 0x00 (44B Info)&quot;</b> or <b>&quot;3. Safe Step Probe (No 0x01)&quot;</b> now opens the session with <code className="text-cyan-300">0x00</code> and scans <code className="text-cyan-300">0x03..0x10</code> without triggering <code className="text-amber-300">0x01</code>!
                  </li>
                </ul>
              </div>
            </div>
          </div>

          {/* Target Profile Card */}
          <div className="bg-white/5 border border-white/10 rounded-xl p-4 flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div 
                className="w-4 h-12 rounded-md shadow-md"
                style={{ backgroundColor: profile.color || '#06b6d4' }}
              />
              <div>
                <span className="text-[10px] text-cyan-400 font-mono uppercase tracking-widest font-bold">Profile to Flash</span>
                <h3 className="text-white font-bold text-base">{profile.game}</h3>
                <div className="flex items-center gap-2 text-[10px] text-slate-400 font-mono mt-0.5">
                  <span>HIP: {profile.hip?.sensitivity || 45}</span>
                  <span>·</span>
                  <span>ADS: {profile.ads?.sensitivity || 35}</span>
                  <span>·</span>
                  <span>{profile.bindings?.primary?.length || 14} Mappings</span>
                </div>
              </div>
            </div>

            <div className="text-right">
              <span className="text-[9px] text-slate-400 uppercase tracking-widest font-mono block">Payload Size</span>
              <span className="text-xs font-mono font-bold text-slate-200">320 Bytes (Chunked)</span>
            </div>
          </div>

          {status === 'idle' && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-400 mb-1.5 block">
                    Target Console Platform
                  </label>
                  <select 
                    value={selectedPlatform}
                    onChange={(e) => setSelectedPlatform(e.target.value)}
                    className="w-full bg-black/60 border border-white/10 rounded-lg px-3 py-2 text-xs text-white font-mono focus:border-cyan-500 focus:outline-none"
                  >
                    <option value="Xbox One">Xbox One (Standard)</option>
                    <option value="PS4">PlayStation 4</option>
                    <option value="Xbox 360">Xbox 360</option>
                    <option value="PS3">PlayStation 3</option>
                  </select>
                </div>

                <div>
                  <label className="text-[10px] font-mono font-bold uppercase tracking-widest text-slate-400 mb-1.5 block">
                    XIM4 Hardware Memory Slot
                  </label>
                  <select 
                    value={selectedSlot}
                    onChange={(e) => setSelectedSlot(Number(e.target.value))}
                    className="w-full bg-black/60 border border-white/10 rounded-lg px-3 py-2 text-xs text-white font-mono focus:border-cyan-500 focus:outline-none"
                  >
                    <option value={0}>Slot 1 (Primary / Default Boot)</option>
                    <option value={1}>Slot 2</option>
                    <option value={2}>Slot 3</option>
                    <option value={3}>Slot 4</option>
                  </select>
                </div>
              </div>

              {/* PC XIM4 Flash Manager (Backup / Restore) Inspector & Patcher */}
              <div className="p-3.5 bg-purple-950/20 border border-purple-500/30 rounded-xl space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-[11px] font-mono font-bold uppercase text-purple-300 flex items-center gap-1.5">
                    <Download size={13} />
                    <span>PC XIM4 Flash Manager Backup / Restore Patcher</span>
                  </div>
                  <label className="px-2.5 py-1 bg-purple-500/20 hover:bg-purple-500/30 border border-purple-400/40 rounded-lg text-[10px] font-mono font-bold text-purple-200 cursor-pointer transition-colors">
                    <span>{pcBackupInfo ? 'Change PC Backup File' : '1. Upload PC Backup File'}</span>
                    <input
                      type="file"
                      onChange={handleUploadPcBackupFile}
                      className="hidden"
                    />
                  </label>
                </div>
                <p className="text-[11px] text-slate-300 leading-relaxed">
                  The PC XIM4 Flash Manager&apos;s <b>Restore</b> button requires a full device backup container with matching header &amp; CRC-32. Click <b>Backup</b> in your PC XIM4 Flash Manager to save your XIM4&apos;s base backup file, upload it here to inject <b>{profile.game}</b> and inspect its exact byte layout, then click <b>Download Patched Restore File</b> below!
                </p>

                {pcBackupInfo && (
                  <div className="p-2.5 bg-black/70 border border-purple-500/30 rounded-lg font-mono text-[10px] space-y-1 text-slate-200">
                    <div className="text-emerald-400 font-bold">
                      ✓ Loaded &quot;{pcBackupInfo.originalFileName}&quot; ({pcBackupInfo.fileSize} bytes | CRC: {pcBackupInfo.crcSchemeDetected})
                    </div>
                    <div className="text-cyan-300 break-words">
                      Header (32B): {pcBackupInfo.headerHex}
                    </div>
                    <div className="text-slate-400 break-words">
                      ASCII: &quot;{pcBackupInfo.headerAscii}&quot;
                    </div>
                    {pcBackupInfo.detectedStrings.length > 0 && (
                      <div className="text-amber-300 break-words">
                        Found Strings: {pcBackupInfo.detectedStrings.join(' | ')}
                      </div>
                    )}
                    <div className="text-purple-200 pt-1">
                      {pcBackupInfo.patchSummary}
                    </div>
                  </div>
                )}
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => setShowTechnicalDetails(!showTechnicalDetails)}
                  className="text-[10px] text-cyan-400 font-mono uppercase tracking-widest hover:underline flex items-center gap-1.5"
                >
                  <Sliders size={12} />
                  <span>{showTechnicalDetails ? 'Hide Binary Packet Breakdown' : 'View Binary Packet Breakdown'}</span>
                </button>

                {showTechnicalDetails && (
                  <div className="mt-2.5 p-3 bg-black/70 border border-white/10 rounded-lg font-mono text-[10px] text-slate-300 space-y-1.5">
                    <div className="text-cyan-400 font-bold">Generated Memory Map (CRC-32 init=0xFF Framed):</div>
                    <p>• CRC-32 Header (4 bytes): XIM4 Reflected CRC-32 (`init=0x000000FF`)</p>
                    <p>• Slot Header (32 bytes): Magic &quot;XIM4&quot;, Slot #{selectedSlot + 1}, Platform Code 0x03 (Xbox One), RGB Color</p>
                    <p>• HIP Look Engine (64 bytes): Sens {profile.hip?.sensitivity || 45}, Deadzone Linearizer, 21-point Ballistics Curve</p>
                    <p>• ADS Look Engine (64 bytes): Sens {profile.ads?.sensitivity || 35}, Delay {profile.ads?.activationDelay || 0}ms, Right-Click Trigger</p>
                    <p>• Keybind Matrix (128 bytes): Standard USB HID Scancodes to Xbox One Gamepad mappings</p>
                  </div>
                )}
              </div>
            </>
          )}

          {/* Flashing In Progress State */}
          {status === 'flashing' && (
            <div className="py-6 space-y-5 text-center">
              <div className="relative inline-flex items-center justify-center">
                <div className="w-20 h-20 rounded-full border-4 border-cyan-500/20 border-t-cyan-400 animate-spin"></div>
                <div className="absolute text-sm font-mono font-bold text-white">
                  {progress}%
                </div>
              </div>

              <div>
                <h4 className="text-white font-mono text-sm uppercase tracking-wider font-bold">
                  Streaming Smart Translator to XIM4...
                </h4>
                <p className="text-[11px] text-slate-400 mt-1">
                  Writing memory chunks to Slot {selectedSlot + 1}. Do not disconnect your device.
                </p>
              </div>

              <div className="w-full bg-black/60 rounded-full h-2.5 overflow-hidden border border-white/10 p-0.5">
                <div 
                  className="bg-gradient-to-r from-cyan-500 to-emerald-400 h-full rounded-full transition-all duration-300"
                  style={{ width: `${progress}%` }}
                />
              </div>

              <div className="bg-black/80 border border-white/10 rounded-xl p-3 text-left font-mono text-[10px] text-slate-300 max-h-36 overflow-y-auto space-y-1">
                <div className="text-cyan-400 flex items-center gap-1.5 pb-1 border-b border-white/10 font-bold">
                  <Terminal size={12} />
                  <span>XIM4 Hardware Protocol Stream</span>
                </div>
                {logs.map((log, idx) => (
                  <div key={idx} className="opacity-90 leading-tight">
                    {log}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Success State */}
          {status === 'success' && (
            <div className="py-6 text-center space-y-4">
              <div className="w-16 h-16 bg-emerald-500/10 border border-emerald-500/30 rounded-2xl flex items-center justify-center text-emerald-400 mx-auto shadow-[0_0_30px_rgba(16,185,129,0.3)]">
                <CheckCircle2 size={36} />
              </div>

              <div>
                <h4 className="text-white font-mono text-base uppercase tracking-wider font-bold">
                  320 Bytes Transmitted to Slot {selectedSlot + 1}
                </h4>
                <p className="text-xs text-slate-300 mt-1.5 max-w-md mx-auto">
                  The packet stream was transmitted across {diagnostics.writableCharacteristicUuid || 'the active hardware port'}.
                </p>
              </div>
            </div>
          )}

          {/* Error State */}
          {status === 'error' && (
            <div className="py-5 text-center space-y-4">
              <div className="w-14 h-14 bg-red-500/10 border border-red-500/30 rounded-2xl flex items-center justify-center text-red-400 mx-auto">
                <AlertTriangle size={32} />
              </div>

              <div>
                <h4 className="text-white font-mono text-base uppercase tracking-wider font-bold">
                  Writable XIM4 Channel Required (0 Bytes Written)
                </h4>
                <p className="text-xs text-red-300 mt-1.5 max-w-lg mx-auto leading-relaxed">
                  {errorMessage}
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-center gap-3">
                {supportsWebUSB && onConnectWebUSB && (
                  <button
                    onClick={async () => {
                      await onConnectWebUSB();
                      setDiagnostics({ ...ximService.getDiagnostics() });
                      setStatus('idle');
                    }}
                    className="px-4 py-2 bg-cyan-500 hover:bg-cyan-400 text-black font-bold font-mono text-xs uppercase tracking-wider rounded-lg transition-colors inline-flex items-center gap-2"
                  >
                    <Usb size={14} />
                    <span>Connect USB-OTG (Wired Config Mode)</span>
                  </button>
                )}
                {onConnectBLE && (
                  <button
                    onClick={async () => {
                      await onConnectBLE();
                      setDiagnostics({ ...ximService.getDiagnostics() });
                      setStatus('idle');
                    }}
                    className="px-4 py-2 bg-blue-500/20 border border-blue-400/40 text-blue-300 hover:bg-blue-500/30 font-bold font-mono text-xs uppercase tracking-wider rounded-lg transition-colors inline-flex items-center gap-2"
                  >
                    <Bluetooth size={14} />
                    <span>Reconnect BLE (15+ Services)</span>
                  </button>
                )}
                <button
                  onClick={() => setStatus('idle')}
                  className="px-4 py-2 bg-white/10 hover:bg-white/15 text-white font-mono text-xs uppercase tracking-wider rounded-lg transition-colors"
                >
                  Back
                </button>
              </div>
            </div>
          )}

        </div>

        {/* Footer Actions */}
        <div className="px-6 py-4 border-t border-white/10 bg-black/40 flex items-center justify-between shrink-0 relative z-10">
          <button
            onClick={handleDownloadBinaryBackup}
            className="text-[10px] font-mono font-bold text-cyan-300 hover:text-white uppercase tracking-wider flex items-center gap-1.5 bg-cyan-500/10 hover:bg-cyan-500/20 border border-cyan-500/30 px-3 py-1.5 rounded-lg transition-colors"
            title="Download the CRC-32 framed binary or patched PC Restore file"
          >
            <Download size={13} />
            <span>{pcBackupInfo ? 'Download Patched Restore File' : 'Download .BIN File (CRC-32)'}</span>
          </button>

          <div className="flex items-center gap-2">
            {status === 'success' ? (
              <button
                onClick={onClose}
                className="px-6 py-2 bg-emerald-500 hover:bg-emerald-400 text-black font-bold font-mono text-xs uppercase tracking-wider rounded-lg transition-colors shadow-[0_0_20px_rgba(16,185,129,0.3)]"
              >
                Done
              </button>
            ) : status === 'flashing' ? (
              <button
                disabled
                className="px-6 py-2 bg-white/10 text-slate-400 font-bold font-mono text-xs uppercase tracking-wider rounded-lg opacity-60 cursor-not-allowed flex items-center gap-2"
              >
                <RefreshCw size={14} className="animate-spin" />
                <span>Flashing...</span>
              </button>
            ) : (
              <>
                <button
                  onClick={onClose}
                  className="px-4 py-2 bg-white/5 hover:bg-white/10 text-slate-300 font-mono text-xs uppercase tracking-wider rounded-lg transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={handleStartFlash}
                  className="px-6 py-2 bg-cyan-500 hover:bg-cyan-400 text-black font-bold font-mono text-xs uppercase tracking-wider rounded-lg transition-all shadow-[0_0_25px_rgba(6,182,212,0.4)] flex items-center gap-2"
                >
                  <Zap size={14} />
                  <span>Flash to XIM4 (Slot {selectedSlot + 1})</span>
                </button>
              </>
            )}
          </div>
        </div>

      </div>
    </div>
  );
};
