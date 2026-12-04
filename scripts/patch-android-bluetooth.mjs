import fs from 'fs';

// 1. Inject Android 12-14+ Bluetooth permissions into AndroidManifest.xml
const manifestPath = 'android/app/src/main/AndroidManifest.xml';
if (fs.existsSync(manifestPath)) {
  let xml = fs.readFileSync(manifestPath, 'utf8');
  const perms = [
    'android.permission.BLUETOOTH',
    'android.permission.BLUETOOTH_ADMIN',
    'android.permission.BLUETOOTH_CONNECT',
    'android.permission.BLUETOOTH_SCAN',
    'android.permission.ACCESS_FINE_LOCATION',
    'android.permission.ACCESS_COARSE_LOCATION'
  ];
  let tagsToAdd = '';
  for (const p of perms) {
    if (!xml.includes(p)) {
      tagsToAdd += `    <uses-permission android:name="${p}" />\n`;
    }
  }
  if (tagsToAdd) {
    xml = xml.replace('<application', tagsToAdd + '    <application');
    fs.writeFileSync(manifestPath, xml, 'utf8');
    console.log('Injected Bluetooth permissions into AndroidManifest.xml');
  } else {
    console.log('All Bluetooth permissions already present in AndroidManifest.xml');
  }
}

// 2. Patch MainActivity.java to request Android 12-14+ BLUETOOTH_CONNECT & BLUETOOTH_SCAN runtime permissions on launch
const mainActPath = 'android/app/src/main/java/com/xim/webmanager/MainActivity.java';
if (fs.existsSync(mainActPath)) {
  const mainActCode = [
    'package com.xim.webmanager;',
    '',
    'import android.Manifest;',
    'import android.content.pm.PackageManager;',
    'import android.os.Build;',
    'import android.os.Bundle;',
    'import androidx.core.app.ActivityCompat;',
    'import androidx.core.content.ContextCompat;',
    'import com.getcapacitor.BridgeActivity;',
    'import java.util.ArrayList;',
    'import java.util.List;',
    '',
    'public class MainActivity extends BridgeActivity {',
    '    @Override',
    '    public void onCreate(Bundle savedInstanceState) {',
    '        super.onCreate(savedInstanceState);',
    '        requestBluetoothPermissionsIfNeeded();',
    '    }',
    '',
    '    private void requestBluetoothPermissionsIfNeeded() {',
    '        List<String> needed = new ArrayList<>();',
    '        if (Build.VERSION.SDK_INT >= 31) {',
    '            if (ContextCompat.checkSelfPermission(this, "android.permission.BLUETOOTH_CONNECT") != PackageManager.PERMISSION_GRANTED) {',
    '                needed.add("android.permission.BLUETOOTH_CONNECT");',
    '            }',
    '            if (ContextCompat.checkSelfPermission(this, "android.permission.BLUETOOTH_SCAN") != PackageManager.PERMISSION_GRANTED) {',
    '                needed.add("android.permission.BLUETOOTH_SCAN");',
    '            }',
    '        }',
    '        if (ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {',
    '            needed.add(Manifest.permission.ACCESS_FINE_LOCATION);',
    '        }',
    '        if (!needed.isEmpty()) {',
    '            ActivityCompat.requestPermissions(this, needed.toArray(new String[0]), 1001);',
    '        }',
    '    }',
    '}',
    ''
  ].join('\n');

  fs.writeFileSync(mainActPath, mainActCode, 'utf8');
  console.log('Patched MainActivity.java with Android 12-14+ BLUETOOTH_CONNECT & BLUETOOTH_SCAN runtime permission prompt');
}

// 3. Patch BluetoothSerial.java in cordova-plugin-bluetooth-serial:
//    a) Bypass ACCESS_COARSE_LOCATION check on Android 12+ (API 31+)
//    b) Fix Capacitor Cordova bridge ArrayBuffer->"{}" bug on WRITE by decoding "HEX:..." strings, JSONArrays, or Base64
//       and returning "TX_BYTES:<count>" from Java after writing to the RFCOMM OutputStream.
//    c) Fix Capacitor Cordova bridge binary PluginResult issue on subscribeRawData by sending "HEX:..." strings to JS.
const btSerialPath = 'android/capacitor-cordova-android-plugins/src/main/java/com/megster/cordova/BluetoothSerial.java';
if (fs.existsSync(btSerialPath)) {
  let btCode = fs.readFileSync(btSerialPath, 'utf8');

  // a) Android 12+ discovery permission fix
  btCode = btCode.replace(
    'if (cordova.hasPermission(ACCESS_COARSE_LOCATION)) {',
    'if (android.os.Build.VERSION.SDK_INT >= 31 || cordova.hasPermission(ACCESS_COARSE_LOCATION)) {'
  );

  // b) Fix WRITE action so raw binary bytes are never lost across Capacitor's JSON bridge
  const writeTargetRegex = /byte\[\]\s+data\s*=\s*args\.getArrayBuffer\(0\);\s*bluetoothSerialService\.write\(data\);\s*callbackContext\.success\(\);/;
  const writeReplacement = [
    'byte[] data = null;',
    '            String rawStr = args.optString(0);',
    '            if (rawStr != null && rawStr.startsWith("HEX:")) {',
    '                String hex = rawStr.substring(4);',
    '                int len = hex.length();',
    '                data = new byte[len / 2];',
    '                for (int i = 0; i < len; i += 2) {',
    '                    data[i / 2] = (byte) ((Character.digit(hex.charAt(i), 16) << 4)',
    '                                         + Character.digit(hex.charAt(i + 1), 16));',
    '                }',
    '            } else {',
    '                org.json.JSONArray arr = args.optJSONArray(0);',
    '                if (arr != null) {',
    '                    data = new byte[arr.length()];',
    '                    for (int i = 0; i < arr.length(); i++) {',
    '                        data[i] = (byte) (arr.optInt(i) & 0xFF);',
    '                    }',
    '                } else {',
    '                    data = args.getArrayBuffer(0);',
    '                }',
    '            }',
    '            if (data != null && data.length > 0) {',
    '                bluetoothSerialService.write(data);',
    '                callbackContext.success("TX_BYTES:" + data.length);',
    '            } else {',
    '                callbackContext.error("JAVA_WRITE_0_BYTES");',
    '            }'
  ].join('\n');

  if (writeTargetRegex.test(btCode)) {
    btCode = btCode.replace(writeTargetRegex, writeReplacement);
    console.log('Patched BluetoothSerial.java WRITE action with HEX/JSONArray/Base64 binary bridge support');
  } else {
    console.warn('Could not match WRITE block in BluetoothSerial.java');
  }

  // c) Fix sendRawDataToSubscriber so incoming bytes from XIM4 are sent as "HEX:..." strings as well
  const rxTargetRegex = /PluginResult\s+result\s*=\s*new\s+PluginResult\(PluginResult\.Status\.OK,\s*data\);/;
  const rxReplacement = [
    'StringBuilder hexSb = new StringBuilder("HEX:");',
    '            for (byte b : data) {',
    '                hexSb.append(String.format("%02x", b & 0xFF));',
    '            }',
    '            PluginResult result = new PluginResult(PluginResult.Status.OK, hexSb.toString());'
  ].join('\n');

  if (rxTargetRegex.test(btCode)) {
    btCode = btCode.replace(rxTargetRegex, rxReplacement);
    console.log('Patched BluetoothSerial.java sendRawDataToSubscriber with HEX string bridge support');
  } else {
    console.warn('Could not match sendRawDataToSubscriber block in BluetoothSerial.java');
  }

  fs.writeFileSync(btSerialPath, btCode, 'utf8');
  console.log('Saved patched BluetoothSerial.java');
}
