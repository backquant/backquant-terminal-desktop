// electron-builder configuration. Unsigned by default, as every release up to 0.3.6 was. A release build run with
// BQ_SIGN=1 signs, from the environment only (the release workflow's protected secrets; nothing secret is ever in
// this repo):
//
//   macOS    Developer ID Application certificate: CSC_LINK (the .p12, base64) and CSC_KEY_PASSWORD.
//            Notarisation: APPLE_API_KEY (path to the .p8 file), APPLE_API_KEY_ID, APPLE_API_ISSUER;
//            or APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID.
//            A signed build installs its own updates (zip + latest-mac.yml) and says so in its package.json.
//   Windows  Azure Trusted Signing, only when its settings are present: AZURE_TENANT_ID, AZURE_CLIENT_ID,
//            AZURE_CLIENT_SECRET (secrets) and AZURE_SIGN_ENDPOINT, AZURE_SIGN_ACCOUNT, AZURE_SIGN_PROFILE,
//            AZURE_PUBLISHER_NAME. Without them the installer is built unsigned, as before.
//
// See SIGNING.md for how each value is made.

const env = process.env;
const signing = env.BQ_SIGN === '1';
// CSC_NAME + CSC_KEYCHAIN: the release workflow's own keychain holds the certificate (electron-builder 26.0.x unlocks
// the keychain it makes from CSC_LINK with the .p12's password, so its own import always fails; fixed in 26.16.1).
const macSigned = signing && (!!env.CSC_LINK || !!env.CSC_NAME);
const AZURE = ['AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_SIGN_ENDPOINT', 'AZURE_SIGN_ACCOUNT', 'AZURE_SIGN_PROFILE', 'AZURE_PUBLISHER_NAME'];
const azureSet = AZURE.filter((k) => !!env[k]);
const winSigned = signing && azureSet.length === AZURE.length;

if (signing && azureSet.length > 0 && !winSigned) {
  throw new Error(`BQ_SIGN=1 with only part of Azure Trusted Signing set up (missing ${AZURE.filter((k) => !env[k]).join(', ')}): refusing to build an unsigned Windows release silently.`);
}

if (signing && process.platform === 'darwin' && !macSigned) {
  throw new Error('BQ_SIGN=1 but neither CSC_LINK nor CSC_NAME is set: refusing to build an unsigned macOS release as a signed one.');
}

/** @type {import('electron-builder').Configuration} */
module.exports = {
  appId: 'com.backquant.desktop',
  productName: 'BackQuant Terminal',
  copyright: 'BackQuant',
  directories: { output: 'release', buildResources: 'build' },
  files: ['app/**/*', '!app/**/*.test.js'],
  extraResources: [{ from: 'build/Assets.car', to: 'Assets.car' }],
  // Read by the app (main.js installsUpdates): only a signed macOS build updates itself.
  extraMetadata: macSigned ? { bqSelfUpdate: true } : {},
  publish: [{ provider: 'github', owner: 'backquant', repo: 'backquant-terminal-desktop', releaseType: 'release' }],
  mac: {
    category: 'public.app-category.finance',
    icon: 'build/icon.icns',
    target: macSigned ? [{ target: 'dir', arch: ['universal'] }, { target: 'zip', arch: ['universal'] }] : [{ target: 'dir', arch: ['universal'] }],
    // Unsigned: after-pack.js signs it ad hoc (Apple Silicon runs nothing unsigned).
    identity: macSigned ? undefined : null,
    hardenedRuntime: macSigned,
    entitlements: macSigned ? 'build/entitlements.mac.plist' : undefined,
    entitlementsInherit: macSigned ? 'build/entitlements.mac.plist' : undefined,
    notarize: macSigned,
    minimumSystemVersion: '12.0',
    extendInfo: { CFBundleIconName: 'AppIcon' },
    artifactName: 'BackQuant-Terminal.${ext}',
  },
  afterPack: 'build/after-pack.js',
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    icon: 'build/icon-win.ico',
    artifactName: 'BackQuant-Terminal-Setup.${ext}',
    // rcedit and signing run on Windows only; on a Mac after-pack.js stamps the icon and version instead.
    signAndEditExecutable: winSigned,
    azureSignOptions: winSigned
      ? {
          publisherName: env.AZURE_PUBLISHER_NAME,
          endpoint: env.AZURE_SIGN_ENDPOINT,
          codeSigningAccountName: env.AZURE_SIGN_ACCOUNT,
          certificateProfileName: env.AZURE_SIGN_PROFILE,
        }
      : undefined,
  },
  nsis: {
    oneClick: true,
    perMachine: false,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'BackQuant Terminal',
    runAfterFinish: true,
    deleteAppDataOnUninstall: false,
  },
};
