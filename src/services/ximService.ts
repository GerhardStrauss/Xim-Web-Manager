export enum XimInputSource {
  KEYBOARD = 'keyboard',
  MOUSE = 'mouse',
  JOYSTICK = 'joystick'
}

export interface XimInputEvent {
  source: XimInputSource;
  code: string | number;
  value: number;
}

export interface DiscoveredServiceInfo {
  uuid: string;
  characteristics: {
    uuid: string;
    properties: string[];
  }[];
}

export interface NativePairedBluetoothDevice {
  name: string;
  address: string;
  id?: string;
  class?: number;
}

export interface TransportDiagnostics {
  transportType:
    | 'none'
    | 'native-android-spp'
    | 'web-serial-spp'
    | 'web-usb'
    | 'web-usb-passthrough'
    | 'web-hid'
    | 'ble-xim-writable'
    | 'ble-generic-readonly';
  deviceName: string | null;
  canWriteHardware: boolean;
  discoveredServices: DiscoveredServiceInfo[];
  writableCharacteristicUuid: string | null;
  notifyCharacteristicUuid: string | null;
  usbVendorId: number | null;
  usbProductId: number | null;
  rxPacketsReceived: number;
  lastRxHex: string | null;
  txPacketsSent?: number;
  txBytesConfirmed?: number;
  lastTxHex?: string | null;
  diagnosticNote: string;
}

export const XIM_ALL_OPTIONAL_BLE_SERVICES: string[] = [
  'generic_access',
  'generic_attribute',
  'device_information',
  'battery_service',
  'human_interface_device',
  '00001000-0000-1000-8000-00805f9b34fb',
  'bf283861-de8a-4467-8e65-9856f632320b',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '0000ffe5-0000-1000-8000-00805f9b34fb',
  '0000fff0-0000-1000-8000-00805f9b34fb',
  '0000ffb0-0000-1000-8000-00805f9b34fb',
  '0000ffd0-0000-1000-8000-00805f9b34fb',
  '0000fefb-0000-1000-8000-00805f9b34fb',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
  '00005500-d102-11e1-9b23-00025b00a5a5',
  '00001101-0000-1000-8000-00805f9b34fb'
];

class XimService {
  private listeners: ((event: XimInputEvent) => void)[] = [];
  private rxListeners: ((hex: string, raw: Uint8Array) => void)[] = [];
  private txListeners: ((hex: string, bytesConfirmed: number) => void)[] = [];
  private rxHistory: string[] = [];
  private txHistory: string[] = [];
  private isCapturing = false;

  private nativeAndroidConnected = false;
  private nativeAndroidAddress: string | null = null;
  private nativeRxPollTimer: any = null;

  private bluetoothServer: any = null;
  private bluetoothWriteChar: any = null;
  private bluetoothNotifyChar: any = null;

  private serialPort: any = null;
  private serialWriter: any = null;
  private serialReader: any = null;

  private usbDevice: any = null;
  private usbInterfaceNumber: number = 0;
  private usbOutEndpoint: number = 0;
  private usbInEndpoint: number = 0;
  private usbReadActive: boolean = false;

  private activeDevice: any = null;
  private activeReportId: number = 0;
  private heartbeatTimer: any = null;

  private transportDiagnostics: TransportDiagnostics = {
    transportType: 'none',
    deviceName: null,
    canWriteHardware: false,
    discoveredServices: [],
    writableCharacteristicUuid: null,
    notifyCharacteristicUuid: null,
    usbVendorId: null,
    usbProductId: null,
    rxPacketsReceived: 0,
    lastRxHex: null,
    txPacketsSent: 0,
    txBytesConfirmed: 0,
    lastTxHex: null,
    diagnosticNote: 'No hardware connected.'
  };

  /**
   * Detects whether we are currently running inside the compiled Capacitor Android APK
   */
  public isNativeAndroidApp(): boolean {
    if (typeof window === 'undefined') return false;
    const w = window as any;
    return !!(
      w.Capacitor?.isNativePlatform?.() ||
      w.Capacitor?.getPlatform?.() === 'android' ||
      w.bluetoothSerial
    );
  }

  public getDiagnostics(): TransportDiagnostics {
    return this.transportDiagnostics;
  }

  public getRxHistory(): string[] {
    return [...this.rxHistory];
  }

  public getTxHistory(): string[] {
    return [...this.txHistory];
  }

  public clearPacketHistory() {
    this.rxHistory = [];
    this.txHistory = [];
  }

  public addRxListener(callback: (hex: string, raw: Uint8Array) => void) {
    this.rxListeners.push(callback);
  }

  public removeRxListener(callback: (hex: string, raw: Uint8Array) => void) {
    this.rxListeners = this.rxListeners.filter(l => l !== callback);
  }

  public addTxListener(callback: (hex: string, bytesConfirmed: number) => void) {
    this.txListeners.push(callback);
  }

  public removeTxListener(callback: (hex: string, bytesConfirmed: number) => void) {
    this.txListeners = this.txListeners.filter(l => l !== callback);
  }

  /**
   * XIM4 Hardware CRC-32 Algorithm (Reverse-engineered from live XIM4 Bluetooth RFCOMM RX packets):
   * Standard reflected CRC-32 (polynomial 0xEDB88320) over bytes[4..end],
   * initialized with c = 0x000000FF and finalized with (c ^ 0xFFFFFFFF) >>> 0.
   * Stored in Little-Endian format at bytes[0..3] of every XIM4 RFCOMM packet.
   */
  public computeXim4Crc32(payloadAfterCrc: Uint8Array): number {
    let c = 0x000000ff;
    for (let i = 0; i < payloadAfterCrc.length; i++) {
      c ^= payloadAfterCrc[i];
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  /**
   * Prepends the 4-byte Little-Endian XIM4 CRC-32 header to a command payload ([cmd, subcmd, p0, p1, ...]).
   * Ensures total packet length is at least 8 bytes (4-byte CRC32 + minimum 4-byte command body).
   */
  public wrapXim4CrcPacket(payloadAfterCrc: Uint8Array): Uint8Array {
    const bodyLen = Math.max(4, payloadAfterCrc.length);
    const body = new Uint8Array(bodyLen);
    body.set(payloadAfterCrc);

    const packet = new Uint8Array(4 + bodyLen);
    const view = new DataView(packet.buffer);
    const crc = this.computeXim4Crc32(body);
    view.setUint32(0, crc, true);
    packet.set(body, 4);
    return packet;
  }

  /**
   * Decodes an incoming 8+ byte XIM4 RFCOMM packet ([crc0..3, cmd, status, seqLo, seqHi, ...payload])
   */
  public decodeXim4RxPacket(bytes: Uint8Array): {
    crcValid: boolean;
    cmd: number;
    status: number;
    seq: number;
    isAck: boolean;
    payloadHex: string;
    payloadAscii: string;
    summary: string;
  } | null {
    if (!bytes || bytes.length < 8) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const rxCrc = view.getUint32(0, true);
    const calcCrc = this.computeXim4Crc32(bytes.subarray(4));
    const crcValid = rxCrc === calcCrc;
    const cmd = bytes[4];
    const status = bytes[5];
    const seq = view.getUint16(6, true);
    const isAck = crcValid && status !== 0xff;
    const cmdHex = `0x${cmd.toString(16).padStart(2, '0')}`;
    const statusLabel =
      status === 0xff
        ? 'NACK(0xFF)'
        : status === 0x00
        ? 'ACK(0x00)!'
        : `DATA(0x${status.toString(16).padStart(2, '0')})!`;
    const payloadBytes = bytes.length > 8 ? bytes.subarray(8) : new Uint8Array(0);
    const payloadHex = Array.from(payloadBytes)
      .map(b => b.toString(16).padStart(2, '0'))
      .join(' ');
    const payloadAscii = Array.from(payloadBytes)
      .map(b => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.'))
      .join('');
    const extraInfo =
      bytes.length > 8
        ? ` | +${bytes.length - 8}B PAYLOAD (ASCII:"${payloadAscii}")`
        : '';
    return {
      crcValid,
      cmd,
      status,
      seq,
      isAck,
      payloadHex,
      payloadAscii,
      summary: `[${crcValid ? 'CRC:OK' : 'CRC:DIFF'} | CMD:${cmdHex} | ${statusLabel} | #${seq} | ${bytes.length}B${extraInfo}]`
    };
  }

  private recordTxBytes(bytes: Uint8Array, confirmedCount?: number) {
    if (!bytes || bytes.length === 0) return;
    const count = confirmedCount !== undefined ? confirmedCount : bytes.length;
    const hex = Array.from(bytes)
      .map(b => b.toString(16).padStart(2, '0'))
      .join(' ');
    this.transportDiagnostics.txPacketsSent = (this.transportDiagnostics.txPacketsSent || 0) + 1;
    this.transportDiagnostics.txBytesConfirmed = (this.transportDiagnostics.txBytesConfirmed || 0) + count;
    this.transportDiagnostics.lastTxHex = hex;
    this.txHistory = [...this.txHistory.slice(-24), `[TX -> XIM4 (${count}B)] ${hex}`];
    this.txListeners.forEach(cb => cb(hex, count));
  }

  private recordRxBytes(bytes: Uint8Array) {
    if (!bytes || bytes.length === 0) return;
    // Never truncate RX bytes — 0x00 returns 44 bytes (and config dumps can be 300+ bytes)
    const rawHex = Array.from(bytes)
      .map(b => b.toString(16).padStart(2, '0'))
      .join(' ');
    const decoded = this.decodeXim4RxPacket(bytes);
    const annotatedHex = decoded ? `${rawHex} ${decoded.summary}` : rawHex;
    this.transportDiagnostics.rxPacketsReceived += 1;
    this.transportDiagnostics.lastRxHex = annotatedHex;
    this.rxHistory = [...this.rxHistory.slice(-29), `[RX <- XIM4 (${bytes.length}B)] ${annotatedHex}`];
    this.rxListeners.forEach(cb => cb(annotatedHex, bytes));
  }

  private decodeNativeBridgeData(data: any): Uint8Array {
    if (!data) return new Uint8Array(0);
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (Array.isArray(data)) {
      return new Uint8Array(data.map((n: any) => Number(n) & 0xff));
    }
    if (typeof data === 'string') {
      if (data.startsWith('HEX:')) {
        const hex = data.slice(4).trim();
        const out = new Uint8Array(Math.floor(hex.length / 2));
        for (let i = 0; i < out.length; i++) {
          out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16) || 0;
        }
        return out;
      }
      // Try Base64 decoding (Cordova PluginResult encodes byte[] as Base64 over Capacitor bridge)
      try {
        const bin = atob(data.trim());
        if (bin.length > 0) {
          const out = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) {
            out[i] = bin.charCodeAt(i) & 0xff;
          }
          return out;
        }
      } catch {
        // Fallback: raw string char codes
        const out = new Uint8Array(data.length);
        for (let i = 0; i < data.length; i++) {
          out[i] = data.charCodeAt(i) & 0xff;
        }
        return out;
      }
    }
    return new Uint8Array(0);
  }

  addListener(callback: (event: XimInputEvent) => void) {
    this.listeners.push(callback);
  }

  removeListener(callback: (event: XimInputEvent) => void) {
    this.listeners = this.listeners.filter(l => l !== callback);
  }

  startListening() {
    this.isCapturing = true;
    console.log('XIM Service: Started listening for inputs');
  }

  stopListening() {
    this.isCapturing = false;
    console.log('XIM Service: Stopped listening');
  }

  handleHardwareInput(event: XimInputEvent) {
    if (this.isCapturing) {
      this.listeners.forEach(l => l(event));
    }
  }

  public getCustomBleServiceUuids(): string[] {
    try {
      const saved = localStorage.getItem('xim_custom_ble_uuids');
      const parsed = saved ? JSON.parse(saved) : [];
      return Array.from(new Set([...XIM_ALL_OPTIONAL_BLE_SERVICES, ...parsed]));
    } catch {
      return XIM_ALL_OPTIONAL_BLE_SERVICES;
    }
  }

  public addCustomBleServiceUuid(uuid: string) {
    const clean = uuid.trim().toLowerCase();
    if (!clean) return;
    try {
      const saved = localStorage.getItem('xim_custom_ble_uuids');
      const parsed: string[] = saved ? JSON.parse(saved) : [];
      if (!parsed.includes(clean)) {
        parsed.push(clean);
        localStorage.setItem('xim_custom_ble_uuids', JSON.stringify(parsed));
      }
    } catch { /* ignore */ }
  }

  /**
   * 0. NATIVE ANDROID CAPACITOR APK TRANSPORT (cordova-plugin-bluetooth-serial):
   * Connects directly over Android OS BluetoothAdapter RFCOMM Socket (SPP UUID 00001101-0000-1000-8000-00805f9b34fb)
   * without any browser sandbox limitations.
   */
  public hasNativeBluetoothSerialPlugin(): boolean {
    return typeof window !== 'undefined' && Boolean((window as any).bluetoothSerial);
  }

  public async ensureNativeAndroidBluetoothEnabled(): Promise<void> {
    const btSerial = (window as any).bluetoothSerial;
    if (!btSerial) return;
    if (typeof btSerial.isEnabled === 'function') {
      const enabled = await new Promise<boolean>((resolve) => {
        btSerial.isEnabled(
          () => resolve(true),
          () => resolve(false)
        );
      });
      if (!enabled && typeof btSerial.enable === 'function') {
        await new Promise<void>((resolve, reject) => {
          btSerial.enable(
            () => resolve(),
            (err: any) => reject(new Error(typeof err === 'string' ? err : 'Please turn on Bluetooth on your Android phone.'))
          );
        });
      }
    }
  }

  public async listNativeAndroidPairedDevices(): Promise<NativePairedBluetoothDevice[]> {
    const btSerial = (window as any).bluetoothSerial;
    if (!btSerial) {
      throw new Error('Native Android Bluetooth Serial plugin is only available inside the compiled Android APK.');
    }
    await this.ensureNativeAndroidBluetoothEnabled();
    return new Promise((resolve, reject) => {
      btSerial.list(
        (devices: NativePairedBluetoothDevice[]) => resolve(devices || []),
        (err: any) =>
          reject(
            new Error(
              typeof err === 'string'
                ? err
                : 'Failed to list paired Bluetooth devices. Please grant "Nearby Devices" and "Location" permissions in Android App Settings.'
            )
          )
      );
    });
  }

  public async discoverNativeAndroidUnpairedDevices(
    onDeviceFound?: (device: NativePairedBluetoothDevice) => void
  ): Promise<NativePairedBluetoothDevice[]> {
    const btSerial = (window as any).bluetoothSerial;
    if (!btSerial || typeof btSerial.discoverUnpaired !== 'function') {
      return [];
    }
    await this.ensureNativeAndroidBluetoothEnabled();

    if (onDeviceFound && typeof btSerial.setDeviceDiscoveredListener === 'function') {
      btSerial.setDeviceDiscoveredListener((device: NativePairedBluetoothDevice) => {
        if (device && (device.address || device.id)) {
          onDeviceFound(device);
        }
      });
    }

    return new Promise((resolve) => {
      btSerial.discoverUnpaired(
        (devices: NativePairedBluetoothDevice[]) => {
          if (typeof btSerial.clearDeviceDiscoveredListener === 'function') {
            btSerial.clearDeviceDiscoveredListener();
          }
          resolve(devices || []);
        },
        (err: any) => {
          console.warn('Native Android discoverUnpaired warning:', err);
          if (typeof btSerial.clearDeviceDiscoveredListener === 'function') {
            btSerial.clearDeviceDiscoveredListener();
          }
          resolve([]);
        }
      );
    });
  }

  public async connectNativeAndroidSPP(
    targetMacOrAuto?: string,
    targetDeviceName?: string
  ): Promise<TransportDiagnostics> {
    const btSerial = (window as any).bluetoothSerial;
    if (!btSerial) {
      throw new Error(
        'Native Android RFCOMM socket is only available inside the Android APK. Download the Android APK (.zip) from this app, or use USB-OTG / Web Serial in the browser.'
      );
    }

    await this.ensureNativeAndroidBluetoothEnabled();

    let address = targetMacOrAuto || '';
    let resolvedName = targetDeviceName || 'XIM4';

    if (!address) {
      const devices = await this.listNativeAndroidPairedDevices();
      if (devices.length === 0) {
        throw new Error(
          'No paired Bluetooth devices found. Pair your XIM4 in Android Bluetooth Settings first, or tap "Scan Nearby Unpaired Devices" in the popup.'
        );
      }

      const ximDevice =
        devices.find(d => (d.name || '').toUpperCase().includes('XIM')) || devices[0];

      address = ximDevice.address || ximDevice.id || '';
      resolvedName = ximDevice.name || 'XIM4';
    }

    if (!address) {
      throw new Error('Could not resolve Bluetooth MAC address for the selected device.');
    }

    // Disconnect any previous native session cleanly before opening a new RFCOMM socket
    if (this.nativeAndroidConnected && typeof btSerial.disconnect === 'function') {
      await new Promise<void>((resolve) => {
        btSerial.disconnect(() => resolve(), () => resolve());
      });
    }

    await new Promise<void>((resolve, reject) => {
      btSerial.connect(
        address,
        () => resolve(),
        (err: any) => {
          // Fallback to connectInsecure if standard secure RFCOMM bond fails
          if (typeof btSerial.connectInsecure === 'function') {
            btSerial.connectInsecure(
              address,
              () => resolve(),
              (err2: any) =>
                reject(
                  new Error(
                    typeof err2 === 'string'
                      ? err2
                      : `RFCOMM connection to ${resolvedName} (${address}) failed. Make sure your XIM4 is powered on and within range.`
                  )
                )
            );
          } else {
            reject(
              new Error(
                typeof err === 'string'
                  ? err
                  : `RFCOMM connection to ${resolvedName} (${address}) failed.`
              )
            );
          }
        }
      );
    });

    this.nativeAndroidConnected = true;
    this.nativeAndroidAddress = address;

    // Subscribe to raw byte notifications from the native Android RFCOMM socket
    // Supports HEX strings (from patched BluetoothSerial.java), Base64 strings (from Capacitor Cordova bridge), and ArrayBuffers
    if (typeof btSerial.subscribeRawData === 'function') {
      btSerial.subscribeRawData(
        (data: any) => {
          const bytes = this.decodeNativeBridgeData(data);
          if (bytes.length > 0) {
            this.recordRxBytes(bytes);
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            this.debugLogReport(view, 0);
            this.parseReport(view, 0);
          }
        },
        (err: any) => console.warn('Native SPP subscribeRawData error:', err)
      );
    }

    // Also poll btSerial.available / btSerial.read in case incoming bytes are buffered in BluetoothSerial.java's StringBuffer
    if (this.nativeRxPollTimer) clearInterval(this.nativeRxPollTimer);
    this.nativeRxPollTimer = setInterval(() => {
      if (!this.nativeAndroidConnected || !(window as any).bluetoothSerial) return;
      const bs = (window as any).bluetoothSerial;
      if (typeof bs.available === 'function' && typeof bs.read === 'function') {
        bs.available(
          (numBytes: number) => {
            if (numBytes > 0) {
              bs.read(
                (strData: string) => {
                  if (strData && strData.length > 0) {
                    const raw = new Uint8Array(strData.length);
                    for (let i = 0; i < strData.length; i++) {
                      raw[i] = strData.charCodeAt(i) & 0xff;
                    }
                    // Clear buffer so we don't double-count if subscribeRawData wasn't active
                    if (this.transportDiagnostics.rxPacketsReceived === 0) {
                      this.recordRxBytes(raw);
                    }
                  }
                },
                () => {}
              );
            }
          },
          () => {}
        );
      }
    }, 450);

    this.transportDiagnostics = {
      transportType: 'native-android-spp',
      deviceName: `${resolvedName} (${address})`,
      canWriteHardware: true,
      discoveredServices: [
        {
          uuid: '00001101-0000-1000-8000-00805f9b34fb (Native Android RFCOMM)',
          characteristics: [
            { uuid: `MAC: ${address}`, properties: ['rfcomm-read', 'rfcomm-write', 'native-apk-base64-bridge'] }
          ]
        }
      ],
      writableCharacteristicUuid: `Android Native RFCOMM Socket (${address})`,
      notifyCharacteristicUuid: `Android Native RFCOMM RX Stream`,
      usbVendorId: null,
      usbProductId: null,
      rxPacketsReceived: 0,
      lastRxHex: null,
      txPacketsSent: 0,
      txBytesConfirmed: 0,
      lastTxHex: null,
      diagnosticNote: `Connected via Native Android APK Bluetooth Classic RFCOMM Socket (0x1101) to ${resolvedName} (${address}). Passive listen ready (no auto-packets sent on connect so XIM4 stays breathing).`
    };

    return this.transportDiagnostics;
  }

  /**
   * Sends raw binary bytes to the Android BluetoothSocket OutputStream.
   * CRITICAL FIX: Bypasses www/bluetoothSerial.js's ArrayBuffer conversion because Capacitor's
   * cordova.exec serializes arguments with JSON.stringify(), which turns raw ArrayBuffers into "{}" (0 bytes)!
   * Passing a Base64 string directly to cordova.exec("BluetoothSerial", "write", [base64]) works on BOTH
   * unpatched CordovaArgs.getArrayBuffer(0) AND our patched BluetoothSerial.java!
   */
  public async sendNativeAndroidCommand(payload: Uint8Array): Promise<boolean> {
    const btSerial = (window as any).bluetoothSerial;
    if (!btSerial || !this.nativeAndroidConnected) return false;

    // Encode Uint8Array to Base64 string so JSON.stringify in Capacitor's cordova.exec preserves 100% of bytes
    let binaryStr = '';
    for (let i = 0; i < payload.length; i++) {
      binaryStr += String.fromCharCode(payload[i] & 0xff);
    }
    const base64Payload = btoa(binaryStr);

    const cordovaExec = (window as any).cordova?.exec;
    if (typeof cordovaExec === 'function') {
      return new Promise<boolean>((resolve) => {
        cordovaExec(
          (res: any) => {
            let confirmed = payload.length;
            if (typeof res === 'string' && res.startsWith('TX_BYTES:')) {
              confirmed = parseInt(res.slice(9), 10) || payload.length;
            }
            this.recordTxBytes(payload, confirmed);
            resolve(true);
          },
          (err: any) => {
            console.warn('Native Android cordova.exec SPP write error:', err);
            resolve(false);
          },
          'BluetoothSerial',
          'write',
          [base64Payload]
        );
      });
    }

    return new Promise<boolean>((resolve) => {
      btSerial.write(
        payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength),
        () => {
          this.recordTxBytes(payload, payload.length);
          resolve(true);
        },
        (err: any) => {
          console.warn('Native Android SPP write error:', err);
          resolve(false);
        }
      );
    });
  }

  /**
   * 1. WEB SERIAL API (Bluetooth Classic SPP 0x1101 or USB Serial COM):
   * Automatically routes to Native Android SPP if running inside the Capacitor APK!
   */
  async connectSerial(useBluetoothSppFilter: boolean = true): Promise<TransportDiagnostics> {
    if ((window as any).bluetoothSerial) {
      return this.connectNativeAndroidSPP();
    }

    if (!('serial' in navigator)) {
      throw new Error(
        'Web Serial API is not enabled in this browser. Install our Native Android APK (.zip) for direct Bluetooth Classic SPP, or enable chrome://flags/#enable-experimental-web-platform-features in Chrome.'
      );
    }

    const SPP_UUID = '00001101-0000-1000-8000-00805f9b34fb';

    let port: any = null;
    if (useBluetoothSppFilter) {
      try {
        port = await (navigator as any).serial.requestPort({
          allowedBluetoothServiceClassIds: [SPP_UUID]
        });
      } catch (firstErr: any) {
        if (firstErr?.name === 'NotFoundError' || firstErr?.name === 'AbortError') {
          throw firstErr;
        }
        port = await (navigator as any).serial.requestPort();
      }
    } else {
      port = await (navigator as any).serial.requestPort();
    }

    await port.open({
      baudRate: 115200,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      flowControl: 'none'
    });

    this.serialPort = port;
    this.serialWriter = port.writable?.getWriter();

    const info = port.getInfo ? port.getInfo() : {};
    const isBt = !!info.bluetoothServiceClassId;
    const label = isBt
      ? 'XIM4 Bluetooth Classic SPP (0x1101)'
      : info.usbVendorId
        ? `XIM4 USB Serial (VID:0x${info.usbVendorId.toString(16)})`
        : 'XIM4 Serial RFCOMM / COM Port';

    if (port.readable) {
      this.readSerialLoop(port);
    }

    await this.sendSerialCommand(new Uint8Array([0x01, 0x00]));

    this.transportDiagnostics = {
      transportType: 'web-serial-spp',
      deviceName: label,
      canWriteHardware: true,
      discoveredServices: [
        {
          uuid: isBt ? SPP_UUID : 'USB-CDC-Serial',
          characteristics: [
            { uuid: 'RFCOMM-TX-RX', properties: ['read', 'write', 'stream-115200'] }
          ]
        }
      ],
      writableCharacteristicUuid: 'Bluetooth Classic SPP RFCOMM (0x1101) / Serial TX',
      notifyCharacteristicUuid: 'Bluetooth Classic SPP RFCOMM (0x1101) / Serial RX',
      usbVendorId: info.usbVendorId || null,
      usbProductId: info.usbProductId || null,
      rxPacketsReceived: 0,
      lastRxHex: null,
      diagnosticNote:
        'Connected over real Bluetooth Classic SPP / Serial port (115200 baud). Bidirectional byte stream to XIM4 is active and writable.'
    };

    return this.transportDiagnostics;
  }

  private async readSerialLoop(port: any) {
    try {
      this.serialReader = port.readable.getReader();
      while (true) {
        const { value, done } = await this.serialReader.read();
        if (done) break;
        if (value && value.length > 0) {
          this.recordRxBytes(value);
          const view = new DataView(value.buffer, value.byteOffset, value.byteLength);
          this.debugLogReport(view, 1);
          this.parseReport(view, 1);
        }
      }
    } catch (e) {
      console.warn('Serial read loop ended:', e);
    } finally {
      if (this.serialReader) {
        try {
          this.serialReader.releaseLock();
        } catch { /* ignore */ }
        this.serialReader = null;
      }
    }
  }

  async sendSerialCommand(payload: Uint8Array): Promise<boolean> {
    if (!this.serialWriter) return false;
    try {
      await this.serialWriter.write(payload);
      return true;
    } catch (e) {
      console.warn('XIM Serial Write Error:', e);
      return false;
    }
  }

  /**
   * 2. DIRECT WIRED USB TRANSPORT (WebUSB API)
   */
  async connectWebUSB(): Promise<TransportDiagnostics> {
    if (!('usb' in navigator)) {
      throw new Error('WebUSB API is not supported in this browser. Use Google Chrome on Android (via USB-OTG adapter) or Desktop Chrome/Edge.');
    }

    const device = await (navigator as any).usb.requestDevice({
      filters: [
        { vendorId: 0x2387 },
        { vendorId: 0x16d0 },
        { vendorId: 0x045e },
        { vendorId: 0x054c }
      ]
    });

    await device.open();
    if (device.configuration === null) {
      await device.selectConfiguration(1);
    }

    const vid = device.vendorId;
    const pid = device.productId;
    const isControllerSpoof = vid === 0x045e || vid === 0x054c;

    let claimedInterface = -1;
    let outEp = -1;
    let inEp = -1;
    const discoveredUsbInterfaces: DiscoveredServiceInfo[] = [];

    const interfaces = device.configuration?.interfaces || [];
    for (const iface of interfaces) {
      const charList: { uuid: string; properties: string[] }[] = [];
      for (const alt of iface.alternates) {
        const epNames = (alt.endpoints || []).map(
          (ep: any) => `EP${ep.endpointNumber}_${ep.direction.toUpperCase()}_${ep.type}`
        );
        charList.push({
          uuid: `Class:0x${(alt.interfaceClass || 0).toString(16)} Sub:0x${(alt.interfaceSubclass || 0).toString(16)}`,
          properties: epNames.length ? epNames : ['control-only']
        });

        try {
          await device.claimInterface(iface.interfaceNumber);
          if (claimedInterface === -1) claimedInterface = iface.interfaceNumber;

          for (const ep of alt.endpoints || []) {
            if (ep.direction === 'out' && outEp === -1) {
              outEp = ep.endpointNumber;
              claimedInterface = iface.interfaceNumber;
            }
            if (ep.direction === 'in' && inEp === -1) {
              inEp = ep.endpointNumber;
            }
          }
        } catch (claimErr) {
          console.warn(`Could not claim USB interface ${iface.interfaceNumber}:`, claimErr);
        }
      }
      discoveredUsbInterfaces.push({
        uuid: `USB Interface #${iface.interfaceNumber}`,
        characteristics: charList
      });
    }

    this.usbDevice = device;
    this.usbInterfaceNumber = claimedInterface >= 0 ? claimedInterface : 0;
    this.usbOutEndpoint = outEp >= 0 ? outEp : 1;
    this.usbInEndpoint = inEp >= 0 ? inEp : 1;

    if (inEp !== -1) {
      this.startUsbReadLoop();
    }

    if (isControllerSpoof) {
      this.transportDiagnostics = {
        transportType: 'web-usb-passthrough',
        deviceName: `${device.productName || 'Controller'} (Passthrough Spoof Mode — VID:0x${vid.toString(16)})`,
        canWriteHardware: claimedInterface !== -1,
        discoveredServices: discoveredUsbInterfaces,
        writableCharacteristicUuid: claimedInterface !== -1 ? `Passthrough USB Interface #${this.usbInterfaceNumber} (EP OUT #${this.usbOutEndpoint})` : null,
        notifyCharacteristicUuid: inEp !== -1 ? `USB EP IN #${this.usbInEndpoint}` : null,
        usbVendorId: vid,
        usbProductId: pid,
        rxPacketsReceived: 0,
        lastRxHex: null,
        diagnosticNote:
          `WARNING: Your phone detected the Xbox/PlayStation Controller (VID 0x${vid.toString(16)}) instead of the XIM4 Configuration Engine! ` +
          `In normal boot mode, XIM4 disguises its USB port as your controller so the Xbox accepts it. ` +
          `To switch XIM4's USB port into Wired Configuration Mode (VID 0x2387): Unplug the controller from Port 3, plug XIM4 into your phone/PC, and press the 'P' button on the back of the XIM4 during the initial rainbow light sequence (or hold 'P' while plugging in until the light turns SOLID BLUE).`
      };
      return this.transportDiagnostics;
    }

    const writable = claimedInterface !== -1;
    this.transportDiagnostics = {
      transportType: 'web-usb',
      deviceName: device.productName || `XIM4 Config USB (VID:0x${vid.toString(16)} PID:0x${pid.toString(16)})`,
      canWriteHardware: writable,
      discoveredServices: discoveredUsbInterfaces,
      writableCharacteristicUuid: writable ? `WebUSB Interface #${this.usbInterfaceNumber} (EP OUT #${this.usbOutEndpoint})` : null,
      notifyCharacteristicUuid: inEp !== -1 ? `WebUSB EP IN #${this.usbInEndpoint}` : null,
      usbVendorId: vid,
      usbProductId: pid,
      rxPacketsReceived: 0,
      lastRxHex: null,
      diagnosticNote: writable
        ? `True XIM4 USB Configuration Interface active (VID:0x${vid.toString(16)} PID:0x${pid.toString(16)}, Interface #${this.usbInterfaceNumber}, OUT EP #${this.usbOutEndpoint}). Ready to flash!`
        : 'XIM4 USB device detected, but OS kernel driver held the interface.'
    };

    return this.transportDiagnostics;
  }

  private async startUsbReadLoop() {
    if (!this.usbDevice || this.usbReadActive) return;
    this.usbReadActive = true;
    try {
      while (this.usbDevice && this.usbDevice.opened && this.usbReadActive) {
        const res = await this.usbDevice.transferIn(this.usbInEndpoint, 64);
        if (res?.data && res.data.byteLength > 0) {
          const bytes = new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
          this.recordRxBytes(bytes);
          this.debugLogReport(res.data, this.usbInEndpoint);
          this.parseReport(res.data, this.usbInEndpoint);
        }
      }
    } catch (e) {
      console.warn('WebUSB read loop stopped:', e);
    } finally {
      this.usbReadActive = false;
    }
  }

  async sendUsbCommand(payload: Uint8Array): Promise<boolean> {
    if (!this.usbDevice || !this.usbDevice.opened) return false;
    try {
      if (this.usbOutEndpoint > 0) {
        await this.usbDevice.transferOut(this.usbOutEndpoint, payload);
        return true;
      }
    } catch {
      // Fallback to USB vendor control transfer
    }
    try {
      await this.usbDevice.controlTransferOut(
        {
          requestType: 'vendor',
          recipient: 'interface',
          request: 0x09,
          value: 0x0200,
          index: this.usbInterfaceNumber
        },
        payload
      );
      return true;
    } catch (e) {
      console.warn('WebUSB Write Error:', e);
      return false;
    }
  }

  /**
   * 3. WEB BLUETOOTH (BLE GATT)
   */
  async connectBluetooth(device: any): Promise<TransportDiagnostics> {
    const server = await device.gatt?.connect();
    if (!server) throw new Error('Could not connect to GATT server');
    this.bluetoothServer = server;
    this.bluetoothWriteChar = null;
    this.bluetoothNotifyChar = null;

    const discoveredServices: DiscoveredServiceInfo[] = [];

    const STANDARD_READONLY_SERVICES = new Set([
      '00001800-0000-1000-8000-00805f9b34fb',
      '00001801-0000-1000-8000-00805f9b34fb',
      '0000180a-0000-1000-8000-00805f9b34fb',
      '0000180f-0000-1000-8000-00805f9b34fb'
    ]);

    try {
      let services: any[] = [];
      if (typeof server.getPrimaryServices === 'function') {
        try {
          services = await server.getPrimaryServices();
        } catch {
          const candidateServiceUuids = this.getCustomBleServiceUuids();
          for (const uuid of candidateServiceUuids) {
            try {
              const s = await server.getPrimaryService(uuid);
              if (s) services.push(s);
            } catch { /* ignore */ }
          }
        }
      }

      for (const service of services) {
        const sUuid = (service.uuid || '').toLowerCase();
        const charInfos: { uuid: string; properties: string[] }[] = [];

        try {
          const chars = await service.getCharacteristics();
          for (const c of chars) {
            const cUuid = (c.uuid || '').toLowerCase();
            const props: string[] = [];
            if (c.properties?.read) props.push('read');
            if (c.properties?.write) props.push('write');
            if (c.properties?.writeWithoutResponse) props.push('writeWithoutResponse');
            if (c.properties?.notify) props.push('notify');
            if (c.properties?.indicate) props.push('indicate');

            charInfos.push({ uuid: cUuid, properties: props });

            if (!STANDARD_READONLY_SERVICES.has(sUuid)) {
              if (!this.bluetoothWriteChar && (c.properties?.write || c.properties?.writeWithoutResponse)) {
                this.bluetoothWriteChar = c;
              }
              if (!this.bluetoothNotifyChar && (c.properties?.notify || c.properties?.indicate)) {
                this.bluetoothNotifyChar = c;
                try {
                  await c.startNotifications();
                  c.addEventListener('characteristicvaluechanged', (event: any) => {
                    const value = event.target.value;
                    if (value?.buffer) {
                      this.recordRxBytes(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
                    }
                    this.parseReport(value, 0);
                  });
                } catch { /* ignore */ }
              }
            }
          }
        } catch { /* ignore */ }

        discoveredServices.push({
          uuid: sUuid,
          characteristics: charInfos
        });
      }
    } catch (err) {
      console.warn('BLE Service Discovery warning:', err);
    }

    if (this.bluetoothWriteChar) {
      await this.sendBluetoothCommand(new Uint8Array([0x01, 0x00]));
      this.transportDiagnostics = {
        transportType: 'ble-xim-writable',
        deviceName: device.name || 'XIM BLE Device',
        canWriteHardware: true,
        discoveredServices,
        writableCharacteristicUuid: this.bluetoothWriteChar.uuid,
        notifyCharacteristicUuid: this.bluetoothNotifyChar?.uuid || null,
        usbVendorId: null,
        usbProductId: null,
        rxPacketsReceived: 0,
        lastRxHex: null,
        diagnosticNote: `Active BLE write channel found on characteristic ${this.bluetoothWriteChar.uuid}!`
      };
    } else {
      this.transportDiagnostics = {
        transportType: 'ble-generic-readonly',
        deviceName: device.name || 'XIM4 (BLE Read-Only)',
        canWriteHardware: false,
        discoveredServices,
        writableCharacteristicUuid: null,
        notifyCharacteristicUuid: null,
        usbVendorId: null,
        usbProductId: null,
        rxPacketsReceived: 0,
        lastRxHex: null,
        diagnosticNote:
          `Web Bluetooth connected to "${device.name || 'XIM4'}", but only read-only BLE services (${discoveredServices.map(s => s.uuid.slice(4, 8)).join(', ') || 'none'}) were exposed. ` +
          `Download our Native Android APK (.zip) for full Bluetooth Classic SPP (0x1101) support, OR use USB-OTG in XIM4 Wired Configuration Mode (unplug controller from Port 3 & press 'P' during rainbow boot).`
      };
    }

    return this.transportDiagnostics;
  }

  async sendBluetoothCommand(payload: Uint8Array): Promise<boolean> {
    if (!this.bluetoothWriteChar) return false;
    try {
      if (this.bluetoothWriteChar.writeValueWithoutResponse) {
        await this.bluetoothWriteChar.writeValueWithoutResponse(payload);
      } else if (this.bluetoothWriteChar.writeValue) {
        await this.bluetoothWriteChar.writeValue(payload);
      }
      return true;
    } catch (e) {
      console.warn('XIM Bluetooth Write Error:', e);
      return false;
    }
  }

  public async sendRawHardwarePacket(payload: Uint8Array): Promise<{ sent: boolean; transport: string; error?: string }> {
    if (this.nativeAndroidConnected && (window as any).bluetoothSerial) {
      const ok = await this.sendNativeAndroidCommand(payload);
      return {
        sent: ok,
        transport: `Native Android RFCOMM (${this.nativeAndroidAddress})`,
        error: ok ? undefined : 'Native Android RFCOMM write failed'
      };
    }
    if (this.serialWriter) {
      const ok = await this.sendSerialCommand(payload);
      return {
        sent: ok,
        transport: 'Bluetooth Classic SPP / Web Serial',
        error: ok ? undefined : 'Serial SPP write failed'
      };
    }
    if (this.usbDevice && this.usbDevice.opened) {
      const ok = await this.sendUsbCommand(payload);
      return {
        sent: ok,
        transport: `WebUSB Interface #${this.usbInterfaceNumber}`,
        error: ok ? undefined : 'WebUSB transferOut failed'
      };
    }
    if (this.bluetoothWriteChar) {
      const ok = await this.sendBluetoothCommand(payload);
      return {
        sent: ok,
        transport: 'BLE GATT Characteristic',
        error: ok ? undefined : 'BLE GATT write rejected'
      };
    }
    if (this.activeDevice) {
      const padded = new Uint8Array(64);
      padded.set(payload.subarray(0, 64));
      try {
        await this.activeDevice.sendReport(this.activeReportId, padded);
        return { sent: true, transport: `WebHID Report 0x${this.activeReportId.toString(16)}` };
      } catch {
        try {
          await this.activeDevice.sendFeatureReport(this.activeReportId, padded);
          return { sent: true, transport: `WebHID Feature Report 0x${this.activeReportId.toString(16)}` };
        } catch (fe: any) {
          return { sent: false, transport: 'WebHID', error: fe?.message || 'WebHID report rejected' };
        }
      }
    }
    return {
      sent: false,
      transport: 'None (BLE Read-Only)',
      error: 'No writable channel open.'
    };
  }

  /**
   * Sends a single 8-byte XIM4 CRC-32 framed command packet [crc32(4B), cmd, b5, b6, b7]
   * and waits 350ms to capture the exact 8+ byte RX response packet from the XIM4.
   */
  public async sendSingleCrcOpcode(
    cmd: number,
    b5: number = 0x00,
    b6: number = 0x00,
    b7: number = 0x00
  ): Promise<{ sent: boolean; rxReceived: boolean; latestRx: string | null }> {
    const rxBefore = this.transportDiagnostics.rxPacketsReceived;
    const packet = this.wrapXim4CrcPacket(new Uint8Array([cmd & 0xff, b5 & 0xff, b6 & 0xff, b7 & 0xff]));
    const res = await this.sendRawHardwarePacket(packet);
    await new Promise(r => setTimeout(r, 350));
    const rxAfter = this.transportDiagnostics.rxPacketsReceived;
    return {
      sent: res.sent,
      rxReceived: rxAfter > rxBefore,
      latestRx: this.transportDiagnostics.lastRxHex
    };
  }

  async syncProfileToHardware(_profile: any, slotIndex: number = 0): Promise<boolean> {
    const slot = slotIndex & 0x0f;
    // Open session with 0x00 first (returns 44B device info, status 0x00) if not already opened
    if (this.transportDiagnostics.rxPacketsReceived === 0) {
      const helloCmd = this.wrapXim4CrcPacket(new Uint8Array([0x00, 0x00, 0x00, 0x00]));
      await this.sendRawHardwarePacket(helloCmd);
      await new Promise(res => setTimeout(res, 220));
    }

    // Send 8-byte Slot Select with bytes[6..7] = 0x0000
    const slotCmd = this.wrapXim4CrcPacket(new Uint8Array([0x04, slot, 0x00, 0x00]));
    const res1 = await this.sendRawHardwarePacket(slotCmd);
    await new Promise(res => setTimeout(res, 250));
    return res1.sent;
  }

  /**
   * Safe step-by-step XIM4 CRC-32 opcode scanner (Skips 0x01!):
   * - Sends 0x00 first (which returns the 44-byte XIM4 info & config header).
   * - Skips 0x01 (because 0x01 returns an 8-byte ACK and closes/locks the session into Solid White LED mode).
   * - Tests 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0A, 0x0C, 0x10.
   * - If any opcode returns 0 bytes within 300ms, sends a 0x00 liveness ping to verify whether XIM4 is still alive
   *   (so a silent opcode doesn't stop the rest of the scan!).
   */
  public async probeXim4Protocol(): Promise<{
    framesSent: number;
    txBytesConfirmed: number;
    rxPacketsBefore: number;
    rxPacketsAfter: number;
    ackedCommands: string[];
    nackedCommands: string[];
    silentCommands: string[];
    haltedOnCommand?: string;
  }> {
    const rxBefore = this.transportDiagnostics.rxPacketsReceived;
    const txBefore = this.transportDiagnostics.txBytesConfirmed || 0;

    const ackedCommands: string[] = [];
    const nackedCommands: string[] = [];
    const silentCommands: string[] = [];
    let haltedOnCommand: string | undefined;

    let ignorePingAck = false;
    const tempRxHandler = (_hex: string, rawBytes: Uint8Array) => {
      if (ignorePingAck) return;
      const decoded = this.decodeXim4RxPacket(rawBytes);
      if (decoded) {
        const tag = `0x${decoded.cmd.toString(16).padStart(2, '0')}`;
        if (decoded.isAck) {
          ackedCommands.push(
            `${tag}(status:0x${decoded.status.toString(16).padStart(2, '0')},len:${rawBytes.length}B)`
          );
        } else {
          nackedCommands.push(tag);
        }
      }
    };

    this.addRxListener(tempRxHandler);

    try {
      // DO NOT include 0x01 here! In our test, 0x00 returned 44B (status:0x00) and stayed alive,
      // whereas 0x01 returned 8B (status:0x00) and immediately closed/locked the session so 0x02 got no reply!
      const candidateBodies: Uint8Array[] = [
        new Uint8Array([0x00, 0x00, 0x00, 0x00]), // 0x00 Open Session / 44B Device & Config Info
        new Uint8Array([0x03, 0x00, 0x00, 0x00]), // 0x03 Status / Heartbeat
        new Uint8Array([0x04, 0x00, 0x00, 0x00]), // 0x04 Active Slot Query / Select
        new Uint8Array([0x05, 0x00, 0x00, 0x00]), // 0x05 Read Global Settings
        new Uint8Array([0x06, 0x00, 0x00, 0x00]), // 0x06 Read Config Slot
        new Uint8Array([0x07, 0x00, 0x00, 0x00]), // 0x07 Read / Query
        new Uint8Array([0x08, 0x00, 0x00, 0x00]), // 0x08 LED / Config Query
        new Uint8Array([0x09, 0x00, 0x00, 0x00]), // 0x09 Slot Query
        new Uint8Array([0x0A, 0x00, 0x00, 0x00]), // 0x0A Flash / Config Header
        new Uint8Array([0x10, 0x00, 0x00, 0x00]), // 0x10 Extended Info
        new Uint8Array([0x02, 0x00, 0x00, 0x00])  // 0x02 Tested last
      ];

      let sentCount = 0;
      for (const body of candidateBodies) {
        const cmdHex = `0x${body[0].toString(16).padStart(2, '0')}`;
        const rxCountBeforeFrame = this.transportDiagnostics.rxPacketsReceived;
        const crcFramedPacket = this.wrapXim4CrcPacket(body);
        const res = await this.sendRawHardwarePacket(crcFramedPacket);
        if (res.sent) sentCount++;

        await new Promise(r => setTimeout(r, 300));
        const rxCountAfterFrame = this.transportDiagnostics.rxPacketsReceived;

        if (rxCountAfterFrame === rxCountBeforeFrame) {
          if (body[0] === 0x00) {
            haltedOnCommand = cmdHex;
            break;
          }
          // Check if XIM4 is still alive using 0x00 (which always replies with 44B when alive)
          ignorePingAck = true;
          const rxBeforePing = this.transportDiagnostics.rxPacketsReceived;
          const pingPacket = this.wrapXim4CrcPacket(new Uint8Array([0x00, 0x00, 0x00, 0x00]));
          await this.sendRawHardwarePacket(pingPacket);
          sentCount++;
          await new Promise(r => setTimeout(r, 280));
          ignorePingAck = false;

          if (this.transportDiagnostics.rxPacketsReceived > rxBeforePing) {
            // XIM4 is still alive! This opcode simply had no RX reply; continue scanning!
            silentCommands.push(cmdHex);
          } else {
            haltedOnCommand = cmdHex;
            break;
          }
        }
      }

      await new Promise(r => setTimeout(r, 150));
      const txAfter = this.transportDiagnostics.txBytesConfirmed || 0;
      return {
        framesSent: sentCount,
        txBytesConfirmed: txAfter - txBefore,
        rxPacketsBefore: rxBefore,
        rxPacketsAfter: this.transportDiagnostics.rxPacketsReceived,
        ackedCommands,
        nackedCommands,
        silentCommands,
        haltedOnCommand
      };
    } finally {
      this.removeRxListener(tempRxHandler);
    }
  }

  public buildSmartTranslatorBinary(profile: any, slotIndex: number, platform: string = 'Xbox One'): Uint8Array {
    return this.buildXim4SlotPayload(profile, slotIndex, platform);
  }

  public buildXim4SlotPayload(profile: any, slotIndex: number, platform: string = 'Xbox One'): Uint8Array {
    const payload = new Uint8Array(320);
    const view = new DataView(payload.buffer);

    payload[0] = 0x58; // 'X'
    payload[1] = 0x49; // 'I'
    payload[2] = 0x4D; // 'M'
    payload[3] = 0x34; // '4'
    payload[4] = slotIndex & 0x0F;

    const platformMap: Record<string, number> = {
      'Xbox One': 0x03,
      'PS4': 0x04,
      'Xbox 360': 0x01,
      'PS3': 0x02,
      'PC': 0x05
    };
    payload[5] = platformMap[platform] || 0x03;

    let r = 255, g = 0, b = 0;
    if (profile.color && profile.color.startsWith('#') && profile.color.length === 7) {
      r = parseInt(profile.color.slice(1, 3), 16) || 255;
      g = parseInt(profile.color.slice(3, 5), 16) || 0;
      b = parseInt(profile.color.slice(5, 7), 16) || 0;
    }
    payload[6] = r;
    payload[7] = g;
    payload[8] = b;

    const nameStr = (profile.game || 'Custom Game').slice(0, 15);
    for (let i = 0; i < 16; i++) {
      payload[9 + i] = i < nameStr.length ? nameStr.charCodeAt(i) : 0x00;
    }
    payload[25] = 0x01;
    payload[26] = 0x01;

    const hipOffset = 32;
    const hipSens = Math.min(65535, Math.round((profile.hip?.sensitivity ?? 45.0) * 100));
    view.setUint16(hipOffset, hipSens, true);
    payload[hipOffset + 2] = Math.round((profile.hip?.yxRatio ?? 1.0) * 100);
    payload[hipOffset + 3] = profile.hip?.smoothing ?? 4;
    view.setUint16(hipOffset + 4, profile.hip?.boost ?? 0, true);
    payload[hipOffset + 6] = profile.hip?.steadyAim ?? 0;

    const smartCurve = this.getSmartTranslatorCurve(profile.game || '', platform);
    for (let i = 0; i < 21; i++) {
      payload[hipOffset + 7 + i] = profile.hip?.curve?.[i] ?? smartCurve[i] ?? Math.min(100, i * 5);
    }

    const adsOffset = 96;
    const adsSens = Math.min(65535, Math.round((profile.ads?.sensitivity ?? 35.0) * 100));
    view.setUint16(adsOffset, adsSens, true);
    payload[adsOffset + 2] = Math.round((profile.ads?.yxRatio ?? 1.0) * 100);
    payload[adsOffset + 3] = profile.ads?.smoothing ?? 2;
    view.setUint16(adsOffset + 4, profile.ads?.boost ?? 0, true);
    view.setUint16(adsOffset + 6, profile.ads?.activationDelay ?? 0, true);
    payload[adsOffset + 8] = 0xF1;

    for (let i = 0; i < 21; i++) {
      payload[adsOffset + 9 + i] = profile.ads?.curve?.[i] ?? smartCurve[i] ?? Math.min(100, i * 5);
    }

    const mapOffset = 160;
    const bindingsList = profile.bindings?.primary || [];
    let bindIdx = 0;

    const HID_CODES: Record<string, number> = {
      'W': 0x1A, 'S': 0x16, 'A': 0x04, 'D': 0x07,
      'Space': 0x2C, 'R': 0x15, 'F': 0x09, 'C': 0x06, 'E': 0x08, 'Q': 0x14,
      'Tab': 0x2B, 'Shift': 0xE1, 'L Shift': 0xE1, 'Ctrl': 0xE0, 'L Ctrl': 0xE0,
      'Alt': 0xE2, 'L Alt': 0xE2, 'Escape': 0x29, 'Esc': 0x29, 'Enter': 0x28,
      '1': 0x1E, '2': 0x1F, '3': 0x20, '4': 0x21, 'V': 0x19, 'Z': 0x1D, 'X': 0x1B,
      'Left Mouse': 0xF0, 'Right Mouse': 0xF1, 'Middle Mouse': 0xF2,
      'Mouse L': 0xF0, 'Mouse R': 0xF1, 'Mouse M': 0xF2,
      'Mouse 4': 0xF3, 'Mouse 5': 0xF4, 'Wheel Up': 0xF5, 'Wheel Down': 0xF6
    };

    const CONSOLE_CODES: Record<string, number> = {
      'L-Stick Up': 0x20, 'Move Forward': 0x20,
      'L-Stick Down': 0x21, 'Move Back': 0x21,
      'L-Stick Left': 0x22, 'Move Left': 0x22,
      'L-Stick Right': 0x23, 'Move Right': 0x23,
      'A': 0x01, 'Jump/Climb': 0x01, 'Sprint/Pedal': 0x01, 'Cross': 0x01,
      'B': 0x02, 'Reload/Melee': 0x02, 'Dodge': 0x02, 'Circle': 0x02,
      'X': 0x03, 'Enter Vehicle': 0x03, 'Interact': 0x03, 'Square': 0x03,
      'Y': 0x04, 'Swap Weapon': 0x04, 'Triangle': 0x04,
      'LB': 0x05, 'Weapon Wheel': 0x05, 'Parry/Block': 0x05, 'L1': 0x05,
      'RB': 0x06, 'Take Cover': 0x06, 'Light Attack': 0x06, 'R1': 0x06,
      'LT': 0x07, 'Aim': 0x07, 'L2': 0x07,
      'RT': 0x08, 'Shoot': 0x08, 'Attack': 0x08, 'R2': 0x08,
      'LS': 0x09, 'L3': 0x09, 'Stealth Mode': 0x09,
      'RS': 0x0A, 'R3': 0x0A, 'Look Behind': 0x0A, 'Lock On': 0x0A,
      'Menu': 0x0C, 'Start': 0x0C,
      'View': 0x0B, 'Back': 0x0B
    };

    for (const b of bindingsList) {
      if (bindIdx >= 30) break;
      const hid = HID_CODES[b.pcKey] || (b.pcKey.length === 1 ? b.pcKey.toUpperCase().charCodeAt(0) : 0x00);
      const consoleBtn = CONSOLE_CODES[b.consoleButton] || CONSOLE_CODES[b.actionName] || 0x01;

      const recordOffset = mapOffset + (bindIdx * 4);
      payload[recordOffset] = hid;
      payload[recordOffset + 1] = consoleBtn;
      payload[recordOffset + 2] = 0x01;
      payload[recordOffset + 3] = 0x00;
      bindIdx++;
    }

    const stOffset = 288;
    payload[stOffset] = 0x01;
    payload[stOffset + 1] = 22;
    payload[stOffset + 2] = 100;
    payload[stOffset + 3] = 85;
    payload[stOffset + 4] = 0x58;
    payload[stOffset + 5] = 0x54;

    let checksum = 0;
    for (let i = 0; i < 318; i++) {
      checksum = (checksum + payload[i]) & 0xFFFF;
    }
    view.setUint16(318, checksum, true);

    return payload;
  }

  /**
   * Standard IEEE 802.3 CRC-32 (init = 0xFFFFFFFF, xorOut = 0xFFFFFFFF)
   * Used to check whether a PC XIM4Flash backup file uses standard CRC-32 vs XIM4 RFCOMM CRC-32 (init = 0x000000FF).
   */
  public computeStandardCrc32(bytes: Uint8Array): number {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
      c ^= bytes[i];
      for (let k = 0; k < 8; k++) {
        c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      }
    }
    return (c ^ 0xffffffff) >>> 0;
  }

  /**
   * Inspects a backup file exported by the official PC XIM4 Flash Tool ("Backup" button),
   * identifies its exact size, header, CRC-32 format, and profile string/curve offsets,
   * and patches the active game profile into the backup container while preserving 100%
   * of the PC Flash Tool's required container header and checksum!
   */
  public inspectAndPatchPcBackupFile(
    originalBytes: Uint8Array,
    profile: any,
    slotIndex: number = 0,
    platform: string = 'Xbox One'
  ): {
    patchedBytes: Uint8Array;
    fileSize: number;
    headerHex: string;
    headerAscii: string;
    crcSchemeDetected: 'xim4-head-0xff' | 'std-head-0xffffffff' | 'xim4-tail-0xff' | 'std-tail-0xffffffff' | 'unknown';
    detectedStrings: string[];
    patchSummary: string;
  } {
    const patched = new Uint8Array(originalBytes);
    const len = patched.length;
    const view = new DataView(patched.buffer, patched.byteOffset, patched.byteLength);

    const headerSlice = patched.subarray(0, Math.min(32, len));
    const headerHex = Array.from(headerSlice)
      .map(b => b.toString(16).padStart(2, '0'))
      .join(' ');
    const headerAscii = Array.from(headerSlice)
      .map(b => (b >= 32 && b <= 126 ? String.fromCharCode(b) : '.'))
      .join('');

    // Check CRC-32 at head (bytes[0..3]) or tail (bytes[len-4..len])
    let crcSchemeDetected: 'xim4-head-0xff' | 'std-head-0xffffffff' | 'xim4-tail-0xff' | 'std-tail-0xffffffff' | 'unknown' = 'unknown';
    if (len >= 8) {
      const headU32 = view.getUint32(0, true);
      const tailU32 = view.getUint32(len - 4, true);
      const bodyAfterHead = patched.subarray(4);
      const bodyBeforeTail = patched.subarray(0, len - 4);

      if (headU32 === this.computeXim4Crc32(bodyAfterHead)) {
        crcSchemeDetected = 'xim4-head-0xff';
      } else if (headU32 === this.computeStandardCrc32(bodyAfterHead)) {
        crcSchemeDetected = 'std-head-0xffffffff';
      } else if (tailU32 === this.computeXim4Crc32(bodyBeforeTail)) {
        crcSchemeDetected = 'xim4-tail-0xff';
      } else if (tailU32 === this.computeStandardCrc32(bodyBeforeTail)) {
        crcSchemeDetected = 'std-tail-0xffffffff';
      }
    }

    // Scan for printable ASCII runs >= 4 chars inside the backup file (such as existing profile names)
    const detectedStrings: string[] = [];
    let currentStr = '';
    let currentStart = 0;
    const stringOffsets: { offset: number; text: string }[] = [];
    for (let i = 0; i < len; i++) {
      const b = patched[i];
      if (b >= 32 && b <= 126) {
        if (currentStr.length === 0) currentStart = i;
        currentStr += String.fromCharCode(b);
      } else {
        if (currentStr.length >= 4) {
          detectedStrings.push(`@0x${currentStart.toString(16)}: "${currentStr}"`);
          stringOffsets.push({ offset: currentStart, text: currentStr });
        }
        currentStr = '';
      }
    }
    if (currentStr.length >= 4) {
      detectedStrings.push(`@0x${currentStart.toString(16)}: "${currentStr}"`);
      stringOffsets.push({ offset: currentStart, text: currentStr });
    }

    let patchSummary = `Loaded ${len}-byte PC backup file (CRC scheme: ${crcSchemeDetected}). `;

    // If we found an existing profile name slot inside the PC backup file, patch the name in-place
    const targetName = (profile.game || 'Custom').slice(0, 15);
    const nonHeaderStrings = stringOffsets.filter(s => s.offset >= 8 && s.text !== 'XIM4');
    if (nonHeaderStrings.length > 0) {
      const targetSlotStr = nonHeaderStrings[Math.min(slotIndex, nonHeaderStrings.length - 1)];
      const maxWrite = Math.min(16, targetSlotStr.text.length);
      for (let i = 0; i < maxWrite; i++) {
        patched[targetSlotStr.offset + i] = i < targetName.length ? targetName.charCodeAt(i) : 0x00;
      }
      patchSummary += `Patched profile name "${targetName}" at offset 0x${targetSlotStr.offset.toString(16)}. `;
    } else if (len === 320 && headerAscii.startsWith('XIM4')) {
      // Our own 320-byte standalone format
      const fresh = this.buildXim4SlotPayload(profile, slotIndex, platform);
      patched.set(fresh);
      patchSummary += `Rebuilt 320-byte slot payload for ${profile.game}. `;
    } else {
      patchSummary += `Preserved exact ${len}-byte native PC Flash Tool structure so you can inspect its header & offsets below! `;
    }

    // Recompute CRC-32 if the file uses a recognized head/tail CRC-32
    if (crcSchemeDetected === 'xim4-head-0xff') {
      view.setUint32(0, this.computeXim4Crc32(patched.subarray(4)), true);
      patchSummary += 'Recomputed XIM4 CRC-32 (init=0xFF) at bytes[0..3].';
    } else if (crcSchemeDetected === 'std-head-0xffffffff') {
      view.setUint32(0, this.computeStandardCrc32(patched.subarray(4)), true);
      patchSummary += 'Recomputed IEEE CRC-32 at bytes[0..3].';
    } else if (crcSchemeDetected === 'xim4-tail-0xff') {
      view.setUint32(len - 4, this.computeXim4Crc32(patched.subarray(0, len - 4)), true);
      patchSummary += 'Recomputed XIM4 CRC-32 (init=0xFF) at last 4 bytes.';
    } else if (crcSchemeDetected === 'std-tail-0xffffffff') {
      view.setUint32(len - 4, this.computeStandardCrc32(patched.subarray(0, len - 4)), true);
      patchSummary += 'Recomputed IEEE CRC-32 at last 4 bytes.';
    }

    return {
      patchedBytes: patched,
      fileSize: len,
      headerHex,
      headerAscii,
      crcSchemeDetected,
      detectedStrings: detectedStrings.slice(0, 12),
      patchSummary
    };
  }

  public getSmartTranslatorCurve(game: string, _platform: string = 'Xbox One'): number[] {
    const g = (game || '').toLowerCase();
    if (g.includes('gta') || g.includes('grand theft auto')) {
      return [0, 24, 29, 35, 41, 47, 53, 58, 63, 68, 73, 77, 81, 85, 89, 92, 94, 96, 98, 99, 100];
    } else if (g.includes('call of duty') || g.includes('cod') || g.includes('warzone')) {
      return [0, 14, 19, 25, 31, 37, 43, 49, 55, 61, 67, 72, 77, 82, 86, 90, 93, 96, 98, 99, 100];
    } else if (g.includes('assassin') || g.includes('creed')) {
      return [0, 20, 26, 32, 38, 44, 50, 56, 62, 68, 73, 78, 83, 87, 91, 94, 96, 98, 99, 100];
    } else {
      return [0, 18, 24, 30, 36, 42, 48, 54, 60, 66, 72, 77, 82, 87, 91, 94, 96, 98, 99, 100];
    }
  }

  public async flashProfileToHardware(
    profile: any,
    slotIndex: number = 0,
    platform: string = 'Xbox One',
    onProgress?: (percent: number, log: string) => void
  ): Promise<{ success: boolean; bytesWritten: number; error?: string; isReadOnlyBle?: boolean }> {
    const notify = (p: number, msg: string) => {
      console.log(`[XIM Flash ${p}%] ${msg}`);
      if (onProgress) onProgress(p, msg);
    };

    try {
      notify(5, `Compiling ${platform} Smart Translator for ${profile.game}...`);
      const payload = this.buildXim4SlotPayload(profile, slotIndex, platform);

      if (this.transportDiagnostics.transportType === 'web-usb-passthrough') {
        const spoofErr =
          'Your phone is currently talking to the Xbox/PS4 Controller (Passthrough Mode), not the XIM4 Configuration Engine! Unplug your controller from Port 3, plug XIM4 into your phone, and press the P button on the back of XIM4 during the rainbow light sequence so XIM4 enters Wired Configuration Mode.';
        notify(100, spoofErr);
        return {
          success: false,
          bytesWritten: 0,
          error: spoofErr
        };
      }

      const isNativeAndroidWritable = this.nativeAndroidConnected && !!(window as any).bluetoothSerial;
      const isSerialWritable = !!this.serialWriter;
      const isWebUsbWritable = !!(this.usbDevice && this.usbDevice.opened);
      const isBluetoothWritable = !!this.bluetoothWriteChar;
      const isHidWritable = !!this.activeDevice;

      if (!isNativeAndroidWritable && !isSerialWritable && !isWebUsbWritable && !isBluetoothWritable && !isHidWritable) {
        const isBleReadOnly = this.transportDiagnostics.transportType === 'ble-generic-readonly';
        const reason = isBleReadOnly
          ? 'Connected via BLE Read-Only. Download our Native Android APK (.zip) for direct Bluetooth Classic SPP flashing, OR connect via USB-OTG in XIM4 Wired Configuration Mode.'
          : 'No writable XIM4 transport is open yet. Connect using Native Android APK Bluetooth SPP or USB-OTG (in XIM4 Wired Config Mode).';

        notify(100, `Hardware Write Blocked: ${reason}`);
        return {
          success: false,
          bytesWritten: 0,
          isReadOnlyBle: isBleReadOnly,
          error: reason
        };
      }

      const activeTransportName = isNativeAndroidWritable
        ? `Native Android APK RFCOMM (${this.nativeAndroidAddress})`
        : isSerialWritable
          ? 'Bluetooth Classic SPP (Web Serial RFCOMM)'
          : isWebUsbWritable
            ? `WebUSB Direct (VID:0x${(this.transportDiagnostics.usbVendorId || 0).toString(16)} Interface #${this.usbInterfaceNumber})`
            : isBluetoothWritable
              ? `BLE GATT (${this.bluetoothWriteChar.uuid})`
              : `WebHID (Report 0x${this.activeReportId.toString(16)})`;

      notify(15, `Opening ${activeTransportName} for Slot ${slotIndex + 1} write (XIM4 CRC-32 framing)...`);

      const rxBeforeBegin = this.transportDiagnostics.rxPacketsReceived;
      const flashBeginCmd = this.wrapXim4CrcPacket(
        new Uint8Array([0x0A, slotIndex & 0x0F, 0x00, 0x00])
      );
      const beginRes = await this.sendRawHardwarePacket(flashBeginCmd);
      if (!beginRes.sent) {
        throw new Error(beginRes.error || 'Hardware rejected Flash Begin packet (0x0A)');
      }

      await new Promise(r => setTimeout(r, 220));
      const rxAfterBegin = this.transportDiagnostics.rxPacketsReceived;
      if (rxAfterBegin > rxBeforeBegin && this.transportDiagnostics.lastRxHex) {
        notify(20, `XIM4 RX reply to 0x0A: ${this.transportDiagnostics.lastRxHex}`);
      }

      const CHUNK_SIZE = isNativeAndroidWritable || isSerialWritable || isWebUsbWritable ? 32 : 16;
      const totalChunks = Math.ceil(payload.length / CHUNK_SIZE);
      notify(25, `Streaming ${totalChunks} CRC-32 framed chunks (${payload.length} bytes) over ${activeTransportName}...`);

      let bytesSent = 0;
      for (let i = 0; i < totalChunks; i++) {
        const rxBeforeChunk = this.transportDiagnostics.rxPacketsReceived;
        const start = i * CHUNK_SIZE;
        const slice = payload.subarray(start, Math.min(start + CHUNK_SIZE, payload.length));

        // bytes[6..7] (chunkBody[2..3]) is Little-Endian uint16 length of the trailing slice (32 bytes = 0x20, 0x00)
        const chunkBody = new Uint8Array(4 + slice.length);
        chunkBody[0] = 0x0B;
        chunkBody[1] = i;
        chunkBody[2] = slice.length & 0xff;
        chunkBody[3] = (slice.length >> 8) & 0xff;
        chunkBody.set(slice, 4);

        const crcChunkPacket = this.wrapXim4CrcPacket(chunkBody);
        const chunkRes = await this.sendRawHardwarePacket(crcChunkPacket);
        if (!chunkRes.sent) {
          throw new Error(`Write failed at frame ${i + 1}/${totalChunks}: ${chunkRes.error}`);
        }

        bytesSent += slice.length;
        await new Promise(r => setTimeout(r, 150));
        const rxAfterChunk = this.transportDiagnostics.rxPacketsReceived;
        const pct = Math.round(25 + ((i + 1) / totalChunks) * 55);
        const rxNote =
          rxAfterChunk > rxBeforeChunk && this.transportDiagnostics.lastRxHex
            ? ` | RX: ${this.transportDiagnostics.lastRxHex}`
            : '';
        notify(pct, `Transmitted CRC-32 Frame ${i + 1}/${totalChunks} (${bytesSent}/${payload.length}B)${rxNote}`);
      }

      notify(85, 'Committing CRC-32 checksum to XIM4 EEPROM...');
      const commitCmd = this.wrapXim4CrcPacket(
        new Uint8Array([0x0C, slotIndex & 0x0F, 0x00, 0x00])
      );
      const commitRes = await this.sendRawHardwarePacket(commitCmd);
      if (!commitRes.sent) {
        throw new Error(commitRes.error || 'Hardware rejected Flash Commit command (0x0C)');
      }

      await new Promise(r => setTimeout(r, 150));

      notify(95, 'Activating Slot via 8-byte CRC-32 Command (bytes[6..7]=0x0000)...');
      await this.syncProfileToHardware(profile, slotIndex);

      notify(100, `Transmitted ${bytesSent} bytes (XIM4 CRC-32 framed) via ${activeTransportName}.`);
      return { success: true, bytesWritten: bytesSent };
    } catch (err: any) {
      console.error('XIM Flash Error:', err);
      notify(100, `Flash Failed: ${err.message || 'Hardware transmission error'}`);
      return { success: false, bytesWritten: 0, error: err.message };
    }
  }

  async connectHID() {
    if (!('hid' in navigator)) {
      throw new Error('WebHID not supported in this browser.');
    }

    try {
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);

      const filters = [
        { vendorId: 0x16d0 },
        { vendorId: 9095 },
        { vendorId: 0x2387 },
        { vendorId: 0x045e },
        { vendorId: 0x054c },
        { vendorId: 0x057e },
        { vendorId: 0x1209 },
        { vendorId: 0x0eb7 }
      ];

      const devices = await (navigator as any).hid.requestDevice({ filters }).catch(() => []);

      if (devices.length > 0) {
        let mainProductName = '';

        for (const device of devices) {
          try {
            if (!device.opened) {
              await device.open();
            }

            mainProductName = mainProductName || device.productName;
            device.oninputreport = (e: any) => {
              if (e.data?.buffer) {
                this.recordRxBytes(new Uint8Array(e.data.buffer, e.data.byteOffset, e.data.byteLength));
              }
              this.debugLogReport(e.data, e.reportId);
              this.parseReport(e.data, e.reportId);
            };

            await this.sendXimHandshake(device);
          } catch (devErr) {
            console.warn('Failed to open an interface:', devErr);
          }
        }

        const writable = !!this.activeDevice;
        this.transportDiagnostics = {
          transportType: 'web-hid',
          deviceName: mainProductName || 'XIM USB HID',
          canWriteHardware: writable,
          discoveredServices: [],
          writableCharacteristicUuid: writable ? `WebHID Report 0x${this.activeReportId.toString(16)}` : null,
          notifyCharacteristicUuid: 'WebHID Input Report',
          usbVendorId: null,
          usbProductId: null,
          rxPacketsReceived: 0,
          lastRxHex: null,
          diagnosticNote: writable
            ? `WebHID interface opened on Report 0x${this.activeReportId.toString(16)}.`
            : 'USB HID device opened, but no writable report responded.'
        };

        return mainProductName || 'XIM/Controller';
      }
      return null;
    } catch (err) {
      console.error('HID Connection Error:', err);
      throw err;
    }
  }

  disconnect() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.nativeRxPollTimer) {
      clearInterval(this.nativeRxPollTimer);
      this.nativeRxPollTimer = null;
    }
    if (this.nativeAndroidConnected && (window as any).bluetoothSerial) {
      try {
        (window as any).bluetoothSerial.disconnect();
      } catch { /* ignore */ }
    }
    this.nativeAndroidConnected = false;
    this.nativeAndroidAddress = null;
    this.usbReadActive = false;
    if (this.usbDevice) {
      try {
        this.usbDevice.close();
      } catch { /* ignore */ }
      this.usbDevice = null;
    }
    if (this.serialReader) {
      try {
        this.serialReader.cancel();
      } catch { /* ignore */ }
      this.serialReader = null;
    }
    if (this.serialWriter) {
      try {
        this.serialWriter.releaseLock();
      } catch { /* ignore */ }
      this.serialWriter = null;
    }
    if (this.serialPort) {
      try {
        this.serialPort.close();
      } catch { /* ignore */ }
      this.serialPort = null;
    }
    this.bluetoothWriteChar = null;
    this.bluetoothNotifyChar = null;
    this.bluetoothServer = null;
    this.activeDevice = null;
    this.isCapturing = false;
    this.transportDiagnostics = {
      transportType: 'none',
      deviceName: null,
      canWriteHardware: false,
      discoveredServices: [],
      writableCharacteristicUuid: null,
      notifyCharacteristicUuid: null,
      usbVendorId: null,
      usbProductId: null,
      rxPacketsReceived: 0,
      lastRxHex: null,
      diagnosticNote: 'Disconnected.'
    };
  }

  private async sendXimHandshake(device: any) {
    const handshakeCommands = [[0x01, 0x00], [0x10, 0x00], [0x05, 0x00], [0x03, 0x00]];
    const candidates = new Set<number>([0x00, 0x3f]);

    if (device.collections) {
      for (const coll of device.collections) {
        coll.outputReports?.forEach((r: any) => candidates.add(r.reportId));
        coll.featureReports?.forEach((r: any) => candidates.add(r.reportId));
      }
    }

    for (const reportId of candidates) {
      let success = false;
      for (const cmd of handshakeCommands) {
        const payload = new Uint8Array(64);
        payload.set(cmd);
        try {
          await device.sendReport(reportId, payload);
          success = true;
        } catch {
          try {
            await device.sendFeatureReport(reportId, payload);
            success = true;
          } catch { /* ignore */ }
        }
      }
      if (success) {
        this.activeReportId = reportId;
        this.activeDevice = device;

        if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = setInterval(async () => {
          try {
            const hb = new Uint8Array(64);
            hb[0] = 0x03;
            await device.sendReport(reportId, hb);
          } catch { /* ignore */ }
        }, 3000);
        break;
      }
    }
  }

  public async startInputCapture() {
    if (!this.activeDevice) return;
    this.isCapturing = true;
    try {
      const cmd = new Uint8Array(64);
      cmd[0] = 0x02;
      await this.activeDevice.sendReport(this.activeReportId, cmd);
    } catch (e) {
      console.warn('XIM Service: Failed to start input capture:', e);
    }
  }

  private debugLogReport(data: DataView, reportId: number) {
    if ((window as any).ximDebug || localStorage.getItem('xim_debug') === 'true') {
      const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
      if (bytes[0] === 0x83 || (bytes[0] === 0x00 && bytes[1] === 0x00)) return;
      console.log(`XIM RAW REPORT [ID:${reportId}]:`, Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join(' '));
    }
  }

  private lastReports: Map<number, Uint8Array> = new Map();
  private lastMapTime = 0;

  private parseReport(data: DataView, reportId: number) {
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (bytes[0] === 0x81 || bytes[0] === 0x10 || bytes[0] === 0x83 || bytes[0] === 0x03) {
      return;
    }

    const now = Date.now();
    if (now - this.lastMapTime < 200) return;

    if (!this.lastReports.has(reportId)) {
      this.lastReports.set(reportId, new Uint8Array(bytes));
      return;
    }

    const lastReport = this.lastReports.get(reportId)!;
    let changeIdx = -1;
    let changeValue = 0;
    let isButtonPress = false;

    for (let i = 0; i < bytes.length; i++) {
      const current = bytes[i];
      const last = lastReport[i];

      if (current !== last) {
        if (last === 0 && current !== 0) {
          changeIdx = i;
          changeValue = current;
          isButtonPress = true;
          break;
        }

        const isNeutral = (current >= 110 && current <= 145);
        if (!isNeutral && changeIdx === -1) {
          changeIdx = i;
          changeValue = current;
        }
      }
    }

    if (changeIdx !== -1) {
      this.lastMapTime = now;
      this.handleHardwareInput({
        source: XimInputSource.KEYBOARD,
        code: `HW_ID${reportId}_IDX${changeIdx}_${isButtonPress ? 'BTN' : (changeValue > 128 ? 'HI' : 'LO')}`,
        value: 1
      });
    }

    this.lastReports.set(reportId, new Uint8Array(bytes));
  }
}

export const ximService = new XimService();
